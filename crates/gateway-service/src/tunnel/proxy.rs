//! Allowlisted TCP/VPN outbound stream handler (`OpenFrame::Connect` / `OpenFrame::Vpn`).

use leadbridge_tunnel_proto::{is_host_allowed, write_frame, OpenAck};
use std::net::IpAddr;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::net::{lookup_host, TcpStream};

fn is_ip_sane(ip: IpAddr, allow_loopback: bool) -> bool {
    if ip.is_unspecified() || ip.is_multicast() {
        return false;
    }
    if ip.is_loopback() && !allow_loopback {
        return false;
    }
    true
}

/// Validates target host against `allow_hosts`, resolves DNS, checks address safety,
/// sends `OpenAck`, and relays traffic bidirectionally.
pub async fn handle_connect_stream<S>(
    mut stream: S,
    host: String,
    port: u16,
    is_vpn: bool,
    vpn_allowed: bool,
    allow_hosts: Vec<String>,
    allow_loopback_target: bool,
) where
    S: AsyncRead + AsyncWrite + Unpin,
{
    if is_vpn && !vpn_allowed {
        let _ = write_frame(
            &mut stream,
            &OpenAck {
                ok: false,
                error: Some("address not allowed: vpn disabled for this device".into()),
            },
        )
        .await;
        return;
    }

    if !is_host_allowed(&host, &allow_hosts) {
        tracing::warn!(host = %host, port, "Blocked outbound tunnel target not in allow_hosts");
        let _ = write_frame(
            &mut stream,
            &OpenAck {
                ok: false,
                error: Some(format!("target not allowed: {host}")),
            },
        )
        .await;
        return;
    }

    let addrs = match lookup_host((host.as_str(), port)).await {
        Ok(list) => list.collect::<Vec<_>>(),
        Err(err) => {
            let _ = write_frame(
                &mut stream,
                &OpenAck {
                    ok: false,
                    error: Some(format!("dns lookup failed for {host}: {err}")),
                },
            )
            .await;
            return;
        }
    };

    let Some(target_addr) = addrs
        .into_iter()
        .find(|addr| is_ip_sane(addr.ip(), allow_loopback_target))
    else {
        let _ = write_frame(
            &mut stream,
            &OpenAck {
                ok: false,
                error: Some(format!("address not allowed for {host}")),
            },
        )
        .await;
        return;
    };

    match TcpStream::connect(target_addr).await {
        Ok(mut outbound) => {
            if write_frame(&mut stream, &OpenAck { ok: true, error: None })
                .await
                .is_err()
            {
                return;
            }
            let _ = tokio::io::copy_bidirectional(&mut stream, &mut outbound).await;
        }
        Err(err) => {
            let _ = write_frame(
                &mut stream,
                &OpenAck {
                    ok: false,
                    error: Some(format!("tcp connect failed: {err}")),
                },
            )
            .await;
        }
    }
}
