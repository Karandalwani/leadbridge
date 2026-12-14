//! Yamux multiplexer session runner dispatching `OpenFrame` inbound streams.

use crate::proc::{self, ProcContext};
use crate::tunnel::proxy::handle_connect_stream;
use futures::future::poll_fn;
use leadbridge_tunnel_proto::{read_frame, OpenFrame};
use std::sync::Arc;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::sync::mpsc;
use tokio_util::compat::{FuturesAsyncReadCompatExt, TokioAsyncReadCompatExt};
use tokio_util::sync::CancellationToken;

#[derive(Debug, Clone)]
pub enum MuxSignal {
    RefreshConfig(String),
    ReauthRequired { acct: String, reason: String },
}

pub async fn run_yamux_client<S>(
    io_stream: S,
    allow_hosts: Vec<String>,
    vpn_allowed: bool,
    allow_loopback_target: bool,
    proc_ctx: Arc<ProcContext>,
    signal_tx: mpsc::UnboundedSender<MuxSignal>,
    shutdown: CancellationToken,
) -> Result<(), String>
where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let mut cfg = yamux::Config::default();
    cfg.set_max_num_streams(256);
    let mut conn = yamux::Connection::new(io_stream.compat(), cfg, yamux::Mode::Client);

    loop {
        let next_stream = tokio::select! {
            _ = shutdown.cancelled() => {
                let _ = poll_fn(|cx| conn.poll_close(cx)).await;
                return Ok(());
            }
            res = poll_fn(|cx| conn.poll_next_inbound(cx)) => res,
        };

        let Some(stream_res) = next_stream else {
            return Ok(());
        };
        let stream = stream_res.map_err(|e| format!("yamux connection error: {e}"))?;

        let hosts = allow_hosts.clone();
        let ctx = proc_ctx.clone();
        let sig_tx = signal_tx.clone();
        let stream_shutdown = shutdown.clone();

        tokio::spawn(async move {
            let mut compat_stream = stream.compat();
            let frame: OpenFrame = match read_frame(&mut compat_stream).await {
                Ok(f) => f,
                Err(err) => {
                    tracing::warn!(error = %err, "Failed reading OpenFrame on Yamux stream");
                    return;
                }
            };

            match frame {
                OpenFrame::Connect { host, port } => {
                    handle_connect_stream(
                        compat_stream,
                        host,
                        port,
                        false,
                        vpn_allowed,
                        hosts,
                        allow_loopback_target,
                    )
                    .await;
                }
                OpenFrame::Vpn { host, port } => {
                    handle_connect_stream(
                        compat_stream,
                        host,
                        port,
                        true,
                        vpn_allowed,
                        hosts,
                        allow_loopback_target,
                    )
                    .await;
                }
                OpenFrame::Proc { acct, epoch } => {
                    proc::handle_proc_stream(compat_stream, acct, epoch, ctx, stream_shutdown).await;
                }
                OpenFrame::Update { reason } => {
                    let _ = sig_tx.send(MuxSignal::RefreshConfig(reason));
                }
                OpenFrame::Reauth { acct, reason } => {
                    let _ = sig_tx.send(MuxSignal::ReauthRequired { acct, reason });
                }
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use leadbridge_tunnel_proto::{
        write_frame, FilterSettings, FromDevice, IndiaMartLead, OpenAck, ToDevice,
    };

    #[tokio::test]
    async fn yamux_e2e_proc_dry_run_and_allowlist_rejection() {
        let (client_io, server_io) = tokio::io::duplex(64 * 1024);
        let shutdown = CancellationToken::new();
        let (sig_tx, _sig_rx) = mpsc::unbounded_channel();
        let proc_ctx = Arc::new(ProcContext::new(true, 15_000));

        let client_task = tokio::spawn({
            let shutdown = shutdown.clone();
            let proc_ctx = proc_ctx.clone();
            async move {
                run_yamux_client(
                    client_io,
                    vec!["seller.indiamart.com".into()],
                    false,
                    false,
                    proc_ctx,
                    sig_tx,
                    shutdown,
                )
                .await
            }
        });

        let mut server_conn = yamux::Connection::new(
            server_io.compat(),
            yamux::Config::default(),
            yamux::Mode::Server,
        );

        // Drive server inbound polling & open the 2 test streams inside a single poll_fn
        let (out_tx, mut out_rx) = mpsc::unbounded_channel::<yamux::Stream>();
        let server_driver = tokio::spawn(async move {
            let mut opened = 0usize;
            poll_fn(|cx| {
                loop {
                    match server_conn.poll_next_inbound(cx) {
                        std::task::Poll::Ready(Some(Ok(_))) => continue,
                        std::task::Poll::Ready(Some(Err(_))) | std::task::Poll::Ready(None) => {
                            return std::task::Poll::Ready(());
                        }
                        std::task::Poll::Pending => break,
                    }
                }
                while opened < 2 {
                    match server_conn.poll_new_outbound(cx) {
                        std::task::Poll::Ready(Ok(s)) => {
                            opened += 1;
                            let _ = out_tx.send(s);
                        }
                        std::task::Poll::Ready(Err(_)) => return std::task::Poll::Ready(()),
                        std::task::Poll::Pending => break,
                    }
                }
                std::task::Poll::Pending
            })
            .await;
        });

        // 1. Test Connect allowlist rejection for non-allowed host
        let mut bad_stream = out_rx.recv().await.unwrap().compat();
        write_frame(
            &mut bad_stream,
            &OpenFrame::Connect {
                host: "blocked-domain.example".into(),
                port: 443,
            },
        )
        .await
        .unwrap();
        let ack: OpenAck = read_frame(&mut bad_stream).await.unwrap();
        assert!(!ack.ok);
        assert!(ack.error.unwrap_or_default().contains("target not allowed"));

        // 2. Test OpenFrame::Proc -> Assign -> Settings -> Buy (dry_run) -> FromDevice::Ev
        let mut proc_stream = out_rx.recv().await.unwrap().compat();
        write_frame(
            &mut proc_stream,
            &OpenFrame::Proc {
                acct: "998877".into(),
                epoch: 7,
            },
        )
        .await
        .unwrap();

        let hello: FromDevice = read_frame(&mut proc_stream).await.unwrap();
        assert!(matches!(hello, FromDevice::Hello { .. }));

        let acct_msg: FromDevice = read_frame(&mut proc_stream).await.unwrap();
        assert!(matches!(acct_msg, FromDevice::Acct { epoch: 7, active: true, .. }));

        write_frame(
            &mut proc_stream,
            &ToDevice::Settings {
                acct: "998877".into(),
                epoch: 7,
                rules: FilterSettings {
                    keywords: vec!["hydraulic".into()],
                    ..Default::default()
                },
            },
        )
        .await
        .unwrap();

        let lead = IndiaMartLead {
            ETO_OFR_ID: "OFR-9001".into(),
            ETO_OFR_TITLE: "Industrial Hydraulic Pump".into(),
            ETO_OFR_DESC: "Need 10 units".into(),
            ETO_OFR_GLCAT_MCAT_NAME: "Hydraulic Pumps".into(),
            FK_GLCAT_MCAT_ID: "123".into(),
            ETO_OFR_ADDITIONAL_DETAILS: serde_json::json!({}),
            ETO_OFR_BUYER_IS_MOB_VERF: serde_json::json!(1),
            ETO_OFR_EMAIL_VERIFIED: serde_json::json!(1),
            BY_LEAD_TYPE: "B".into(),
            is_whatsapp_active: serde_json::json!(1),
            GLUSR_COUNTRY: "India".into(),
            BLDATETIME: chrono::Utc::now().to_rfc3339(),
            BUYER_AGE_MONTHS: Some(18),
            PAYMENT_METHOD: None,
            IS_CATALOG_VIEW: Some(false),
            ORDER_VALUE_FLAG: None,
            IS_BULK_ORDER: None,
            GRID_PARAMETERS: None,
            GRID_LEAD_POS: None,
            PREF: None,
            extra: Default::default(),
        };

        write_frame(
            &mut proc_stream,
            &ToDevice::Buy {
                acct: "998877".into(),
                epoch: 7,
                lead,
                kw: Some("hydraulic".into()),
                kwid: None,
                country: Some("India".into()),
                dry_run: true,
            },
        )
        .await
        .unwrap();

        let ev = loop {
            let msg: FromDevice = read_frame(&mut proc_stream).await.unwrap();
            if matches!(msg, FromDevice::Ev { .. }) {
                break msg;
            }
        };
        match ev {
            FromDevice::Ev { ofr_id, d, .. } => {
                assert_eq!(ofr_id, "OFR-9001");
                assert_eq!(d, "dry_run");
            }
            _ => unreachable!(),
        }

        shutdown.cancel();
        server_driver.abort();
        let _ = client_task.await;
    }
}
