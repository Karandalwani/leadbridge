//! `OpenFrame::Proc` stream worker running on-device rule evaluation and lead execution.

pub mod buy;
pub mod lead;

use chrono::Utc;
use leadbridge_tunnel_proto::{
    read_frame, write_frame, EventOutcome, FilterSettings, FromDevice, PortalCookie, ToDevice,
    PROTOCOL_VERSION,
};
use std::collections::HashSet;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::sync::{RwLock, Semaphore};
use tokio_util::sync::CancellationToken;

pub struct ProcContext {
    pub safe_dry_run_env: bool,
    pub ping_interval_ms: u64,
    pub buy_url: String,
    pub warmup_url: Option<String>,
    pub http_client: reqwest::Client,
    pub buy_semaphore: Arc<Semaphore>,
    frames_processed: AtomicU64,
    started_at: Instant,
}

impl ProcContext {
    pub fn new(safe_dry_run_env: bool, ping_interval_ms: u64) -> Self {
        let http_client = reqwest::Client::builder()
            .connect_timeout(Duration::from_millis(2500))
            .timeout(Duration::from_millis(4500))
            .tcp_nodelay(true)
            .pool_idle_timeout(Duration::from_secs(90))
            .pool_max_idle_per_host(8)
            .http2_keep_alive_interval(Some(Duration::from_secs(15)))
            .http2_keep_alive_timeout(Duration::from_secs(5))
            .http2_keep_alive_while_idle(true)
            .build()
            .expect("proc reqwest client");
        Self {
            safe_dry_run_env,
            ping_interval_ms: ping_interval_ms.max(1000),
            buy_url: buy::INDIAMART_BUY_URL.to_string(),
            warmup_url: Some(buy::INDIAMART_WARMUP_URL.to_string()),
            http_client,
            buy_semaphore: Arc::new(Semaphore::new(12)),
            frames_processed: AtomicU64::new(0),
            started_at: Instant::now(),
        }
    }

    pub fn frames_processed(&self) -> u64 {
        self.frames_processed.load(Ordering::Relaxed)
    }

    pub fn inc_frames(&self) {
        self.frames_processed.fetch_add(1, Ordering::Relaxed);
    }
}

struct ProcSessionState {
    acct: String,
    epoch: u64,
    rules: FilterSettings,
    cookies: Vec<PortalCookie>,
    clicks_done: u32,
    click_limit: u32,
    seen: HashSet<(u64, String)>,
}

pub async fn handle_proc_stream<S>(
    stream: S,
    acct: String,
    epoch: u64,
    ctx: Arc<ProcContext>,
    shutdown: CancellationToken,
) where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let (mut reader, mut writer) = tokio::io::split(stream);

    if write_frame(
        &mut writer,
        &FromDevice::Hello {
            ver: env!("CARGO_PKG_VERSION").to_string(),
            pv: PROTOCOL_VERSION,
        },
    )
    .await
    .is_err()
    {
        return;
    }

    if write_frame(
        &mut writer,
        &FromDevice::Acct {
            acct: acct.clone(),
            epoch,
            active: true,
        },
    )
    .await
    .is_err()
    {
        return;
    }

    let state = Arc::new(RwLock::new(ProcSessionState {
        acct,
        epoch,
        rules: FilterSettings::default(),
        cookies: Vec::new(),
        clicks_done: 0,
        click_limit: 0,
        seen: HashSet::new(),
    }));

    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<FromDevice>();
    let proc_cancel = shutdown.child_token();

    let writer_cancel = proc_cancel.clone();
    let writer_task = tokio::spawn(async move {
        while let Some(msg) = rx.recv().await {
            if let Err(err) = write_frame(&mut writer, &msg).await {
                tracing::warn!(error = %err, "Proc stream writer failed; resetting proc stream");
                writer_cancel.cancel();
                break;
            }
        }
    });

    let tick_tx = tx.clone();
    let tick_ctx = ctx.clone();
    let tick_state = state.clone();
    let tick_shutdown = proc_cancel.clone();
    let tick_task = tokio::spawn(async move {
        let mut interval = tokio::time::interval(std::time::Duration::from_millis(
            tick_ctx.ping_interval_ms,
        ));
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let mut tick_count: u64 = 0;
        loop {
            tokio::select! {
                _ = tick_shutdown.cancelled() => break,
                _ = interval.tick() => {
                    tick_count += 1;
                    if tick_tx.send(FromDevice::Tick {
                        proc: true,
                        net: true,
                        queue_depth: 0,
                        uptime_s: tick_ctx.started_at.elapsed().as_secs(),
                    }).is_err() {
                        break;
                    }
                    // Periodically keep the bridge/HTTP2 connection to seller.indiamart.com warm without adding Cloud Armor traffic
                    if !tick_ctx.safe_dry_run_env && tick_count % 40 == 1 {
                        if let Some(warm_url) = tick_ctx.warmup_url.clone() {
                            let (live_enabled, cookies) = {
                                let st = tick_state.read().await;
                                (st.rules.live_buy_enabled, st.cookies.clone())
                            };
                            if live_enabled && !cookies.is_empty() {
                                let warm_client = tick_ctx.http_client.clone();
                                tokio::spawn(async move {
                                    buy::warm_indiamart_connection_at(&warm_client, &warm_url, &cookies).await;
                                });
                            }
                        }
                    }
                }
            }
        }
    });

    loop {
        let frame_res: Result<ToDevice, _> = tokio::select! {
            _ = proc_cancel.cancelled() => break,
            res = read_frame(&mut reader) => res,
        };
        let msg = match frame_res {
            Ok(m) => m,
            Err(err) => {
                tracing::debug!(error = %err, "Proc stream reader ended");
                break;
            }
        };
        ctx.inc_frames();

        match msg {
            ToDevice::Assign { acct, epoch } => {
                let mut st = state.write().await;
                if st.acct != acct {
                    st.cookies.clear();
                    st.seen.clear();
                    st.clicks_done = 0;
                    st.click_limit = 0;
                }
                st.acct = acct.clone();
                st.epoch = epoch;
                let _ = tx.send(FromDevice::Acct {
                    acct,
                    epoch,
                    active: true,
                });
            }
            ToDevice::Settings { acct, epoch, rules } => {
                let warm_cookies = {
                    let mut st = state.write().await;
                    if st.acct == acct && st.epoch == epoch {
                        let live = rules.live_buy_enabled;
                        st.rules = rules;
                        if live && !st.cookies.is_empty() {
                            Some(st.cookies.clone())
                        } else {
                            None
                        }
                    } else {
                        None
                    }
                };
                if let Some(cookies) = warm_cookies {
                    if !ctx.safe_dry_run_env {
                        if let Some(warm_url) = ctx.warmup_url.clone() {
                            let warm_client = ctx.http_client.clone();
                            tokio::spawn(async move {
                                buy::warm_indiamart_connection_at(&warm_client, &warm_url, &cookies).await;
                            });
                        }
                    }
                }
            }
            ToDevice::Cookies {
                acct,
                epoch,
                cookies,
            } => {
                let live_enabled = {
                    let mut st = state.write().await;
                    if st.acct == acct && st.epoch == epoch {
                        st.cookies = cookies.clone();
                        st.rules.live_buy_enabled
                    } else {
                        false
                    }
                };
                if live_enabled && !ctx.safe_dry_run_env && !cookies.is_empty() {
                    if let Some(warm_url) = ctx.warmup_url.clone() {
                        let warm_client = ctx.http_client.clone();
                        tokio::spawn(async move {
                            buy::warm_indiamart_connection_at(&warm_client, &warm_url, &cookies).await;
                        });
                    }
                }
            }
            ToDevice::Counts {
                acct,
                epoch,
                clicks_done,
                click_limit,
            } => {
                let mut st = state.write().await;
                if st.acct == acct && st.epoch == epoch {
                    st.clicks_done = clicks_done;
                    st.click_limit = click_limit;
                }
            }
            ToDevice::Buy {
                acct,
                epoch,
                lead,
                kw,
                dry_run,
                ..
            } => {
                let t0 = Instant::now();
                let eval_res = {
                    let mut st = state.write().await;
                    if st.acct != acct || st.epoch != epoch {
                        drop(st);
                        let _ = tx.send(FromDevice::Ev {
                            s: uuid::Uuid::new_v4().to_string(),
                            d: "rejected".into(),
                            acct,
                            epoch,
                            ofr_id: lead.ETO_OFR_ID,
                            outcome: EventOutcome::Rejected,
                            reason: Some("Gateway account or epoch switched; skipped stale lead".into()),
                            proc_ms: t0.elapsed().as_millis() as u64,
                            net_ms: 0,
                            buyer: None,
                        });
                        continue;
                    }
                    let rules = st.rules.clone();
                    let clicks_done = st.clicks_done;
                    let click_limit = st.click_limit;
                    let seen = &mut st.seen;
                    (
                        lead::evaluate_lead(
                            &lead,
                            epoch,
                            &rules,
                            seen,
                            clicks_done,
                            click_limit,
                            Utc::now(),
                        ),
                        st.cookies.clone(),
                        rules.live_buy_enabled,
                        clicks_done + 1,
                    )
                };

                let (match_res, cookies, live_buy_enabled, next_count) = eval_res;
                let proc_ms = t0.elapsed().as_millis() as u64;

                match match_res {
                    lead::MatchResult::Rejected { reason } => {
                        let _ = tx.send(FromDevice::Ev {
                            s: uuid::Uuid::new_v4().to_string(),
                            d: "rejected".into(),
                            acct,
                            epoch,
                            ofr_id: lead.ETO_OFR_ID,
                            outcome: EventOutcome::Rejected,
                            reason: Some(reason),
                            proc_ms,
                            net_ms: 0,
                            buyer: None,
                        });
                    }
                    lead::MatchResult::Approved { matched_keyword } => {
                        let task_ctx = ctx.clone();
                        let task_state = state.clone();
                        let task_tx = tx.clone();
                        let task_kw = kw.or(matched_keyword);
                        tokio::spawn(async move {
                            let _permit = match task_ctx.buy_semaphore.acquire().await {
                                Ok(p) => p,
                                Err(_) => return,
                            };
                            let exec = buy::execute_contact_buy_now_at(
                                &task_ctx.http_client,
                                &task_ctx.buy_url,
                                &acct,
                                &lead,
                                &cookies,
                                task_kw.as_deref(),
                                next_count,
                                task_ctx.safe_dry_run_env,
                                live_buy_enabled,
                                dry_run,
                            )
                            .await;
                            if exec.outcome == EventOutcome::Bought {
                                task_state.write().await.clicks_done += 1;
                            }
                            let _ = task_tx.send(FromDevice::Ev {
                                s: uuid::Uuid::new_v4().to_string(),
                                d: exec.status_label,
                                acct,
                                epoch,
                                ofr_id: lead.ETO_OFR_ID,
                                outcome: exec.outcome,
                                reason: exec.reason,
                                proc_ms,
                                net_ms: exec.net_ms,
                                buyer: exec.buyer,
                            });
                        });
                    }
                }
            }
            ToDevice::Ack { id } => {
                let _ = tx.send(FromDevice::Ack { id });
            }
            ToDevice::Release { acct, epoch, .. } => {
                let _ = tx.send(FromDevice::Released { acct, epoch });
                break;
            }
        }
    }

    drop(tx);
    tick_task.abort();
    let _ = writer_task.await;
}

#[cfg(test)]
mod tests {
    use super::*;
    use leadbridge_tunnel_proto::IndiaMartLead;
    use serde_json::json;
    use std::collections::HashMap;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    fn test_lead(ofr_id: &str, title: &str) -> IndiaMartLead {
        IndiaMartLead {
            ETO_OFR_ID: ofr_id.into(),
            ETO_OFR_TITLE: title.into(),
            ETO_OFR_DESC: "".into(),
            ETO_OFR_GLCAT_MCAT_NAME: "Pharma".into(),
            FK_GLCAT_MCAT_ID: "123".into(),
            ETO_OFR_ADDITIONAL_DETAILS: serde_json::Value::Null,
            ETO_OFR_BUYER_IS_MOB_VERF: json!(1),
            ETO_OFR_EMAIL_VERIFIED: json!(0),
            BY_LEAD_TYPE: "1".into(),
            is_whatsapp_active: json!(1),
            GLUSR_COUNTRY: "USA".into(),
            BLDATETIME: "0 sec".into(),
            BUYER_AGE_MONTHS: None,
            PAYMENT_METHOD: None,
            IS_CATALOG_VIEW: None,
            ORDER_VALUE_FLAG: None,
            IS_BULK_ORDER: None,
            GRID_PARAMETERS: Some("3#1 1#5#A#3".into()),
            GRID_LEAD_POS: None,
            PREF: Some("foreign".into()),
            extra: HashMap::new(),
        }
    }

    #[tokio::test]
    async fn proc_stream_executes_approved_buys_concurrently_without_blocking() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let srv = tokio::spawn(async move {
            for _ in 0..2 {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                tokio::spawn(async move {
                    let mut buf = vec![0u8; 8192];
                    let n = sock.read(&mut buf).await.unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]).to_string();
                    let is_slow = req.contains("L-SLOW");
                    if is_slow {
                        tokio::time::sleep(Duration::from_millis(280)).await;
                    }
                    let name = if is_slow { "Slow Buyer" } else { "Fast Buyer" };
                    let body = format!(
                        r#"{{"Flag":1,"Status":"Success","Data":{{"GLUSR_NAME":"{name}"}}}}"#
                    );
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        body.len(),
                        body
                    );
                    let _ = sock.write_all(resp.as_bytes()).await;
                    let _ = sock.shutdown().await;
                });
            }
        });

        let (mut server_side, client_side) = tokio::io::duplex(65536);
        let mut ctx = ProcContext::new(false, 60_000);
        ctx.buy_url = format!("http://{}/blreact/contactBuyNow", addr);
        ctx.warmup_url = None;
        let ctx = Arc::new(ctx);
        let shutdown = CancellationToken::new();

        let proc_task = tokio::spawn(handle_proc_stream(
            client_side,
            "12877582".into(),
            1,
            ctx,
            shutdown.clone(),
        ));

        // Drain initial Hello + Acct frames
        let _: FromDevice = read_frame(&mut server_side).await.unwrap();
        let _: FromDevice = read_frame(&mut server_side).await.unwrap();

        let mut rules = FilterSettings::default();
        rules.keywords = vec!["tablets".into()];
        rules.live_buy_enabled = true;
        write_frame(
            &mut server_side,
            &ToDevice::Settings {
                acct: "12877582".into(),
                epoch: 1,
                rules,
            },
        )
        .await
        .unwrap();
        write_frame(
            &mut server_side,
            &ToDevice::Cookies {
                acct: "12877582".into(),
                epoch: 1,
                cookies: vec![PortalCookie {
                    name: "im_iss".into(),
                    value: "t=jwt".into(),
                    domain: ".indiamart.com".into(),
                    path: "/".into(),
                    http_only: true,
                    secure: true,
                }],
            },
        )
        .await
        .unwrap();

        // Push slow lead first, fast lead immediately after
        write_frame(
            &mut server_side,
            &ToDevice::Buy {
                acct: "12877582".into(),
                epoch: 1,
                lead: test_lead("L-SLOW", "Tadalafil Tablets"),
                kw: Some("tablets".into()),
                kwid: None,
                country: Some("USA".into()),
                dry_run: false,
            },
        )
        .await
        .unwrap();
        write_frame(
            &mut server_side,
            &ToDevice::Buy {
                acct: "12877582".into(),
                epoch: 1,
                lead: test_lead("L-FAST", "Ivermectin Tablets"),
                kw: Some("tablets".into()),
                kwid: None,
                country: Some("USA".into()),
                dry_run: false,
            },
        )
        .await
        .unwrap();

        let mut evs = Vec::new();
        while evs.len() < 2 {
            let frame: FromDevice = read_frame(&mut server_side).await.unwrap();
            if let FromDevice::Ev { ofr_id, outcome, .. } = frame {
                evs.push((ofr_id, outcome));
            }
        }

        // Fast lead MUST complete before slow lead if ToDevice::Buy is non-blocking
        assert_eq!(evs[0], ("L-FAST".to_string(), EventOutcome::Bought));
        assert_eq!(evs[1], ("L-SLOW".to_string(), EventOutcome::Bought));

        write_frame(
            &mut server_side,
            &ToDevice::Release {
                acct: "12877582".into(),
                epoch: 1,
                reason: "done".into(),
            },
        )
        .await
        .unwrap();
        shutdown.cancel();
        let _ = proc_task.await;
        srv.abort();
    }

    #[tokio::test]
    async fn assign_new_account_clears_prior_cookies_and_rejects_stale_account_buy() {
        let (mut server_side, client_side) = tokio::io::duplex(65536);
        let mut ctx = ProcContext::new(true, 60_000);
        ctx.warmup_url = None;
        let ctx = Arc::new(ctx);
        let shutdown = CancellationToken::new();

        let proc_task = tokio::spawn(handle_proc_stream(
            client_side,
            "268085021".into(),
            1,
            ctx,
            shutdown.clone(),
        ));

        let _: FromDevice = read_frame(&mut server_side).await.unwrap();
        let _: FromDevice = read_frame(&mut server_side).await.unwrap();

        let mut rules = FilterSettings::default();
        rules.keywords = vec!["tablets".into()];
        write_frame(
            &mut server_side,
            &ToDevice::Settings {
                acct: "268085021".into(),
                epoch: 1,
                rules: rules.clone(),
            },
        )
        .await
        .unwrap();
        write_frame(
            &mut server_side,
            &ToDevice::Cookies {
                acct: "268085021".into(),
                epoch: 1,
                cookies: vec![PortalCookie {
                    name: "im_iss".into(),
                    value: "old-acct-cookie".into(),
                    domain: ".indiamart.com".into(),
                    path: "/".into(),
                    http_only: true,
                    secure: true,
                }],
            },
        )
        .await
        .unwrap();

        // Switch account in-place without reconnecting stream
        write_frame(
            &mut server_side,
            &ToDevice::Assign {
                acct: "276798683".into(),
                epoch: 2,
            },
        )
        .await
        .unwrap();
        let switched_acct: FromDevice = read_frame(&mut server_side).await.unwrap();
        assert!(matches!(switched_acct, FromDevice::Acct { acct, epoch: 2, .. } if acct == "276798683"));

        // Push settings for new account, do NOT push new cookies yet:
        // stale old cookies must have been cleared AND old-account buy must be rejected.
        write_frame(
            &mut server_side,
            &ToDevice::Settings {
                acct: "276798683".into(),
                epoch: 2,
                rules,
            },
        )
        .await
        .unwrap();
        write_frame(
            &mut server_side,
            &ToDevice::Buy {
                acct: "268085021".into(),
                epoch: 1,
                lead: test_lead("L-STALE-ACCT", "Tadalafil Tablets"),
                kw: Some("tablets".into()),
                kwid: None,
                country: Some("USA".into()),
                dry_run: true,
            },
        )
        .await
        .unwrap();

        loop {
            let frame: FromDevice = read_frame(&mut server_side).await.unwrap();
            if let FromDevice::Ev { ofr_id, outcome, reason, .. } = frame {
                assert_eq!(ofr_id, "L-STALE-ACCT");
                assert_eq!(outcome, EventOutcome::Rejected);
                assert!(reason.unwrap_or_default().contains("switched"));
                break;
            }
        }

        shutdown.cancel();
        let _ = proc_task.await;
    }
}
