//! WebSocket transport and byte-stream adapter (`WsByteStream`) for Yamux multiplexing.

use tokio_util::bytes::BytesMut;
use futures::{SinkExt, StreamExt};
use rustls::pki_types::CertificateDer;
use std::fs;
use std::io;
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::header::{AUTHORIZATION, HeaderValue};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{connect_async_tls_with_config, Connector, MaybeTlsStream, WebSocketStream};
use url::Url;

pub type WsStream = WebSocketStream<MaybeTlsStream<TcpStream>>;

/// Bridges a `tokio-tungstenite` WebSocket binary stream into `AsyncRead + AsyncWrite`
/// so `yamux::Connection` can multiplex streams directly over `ws://` / `wss://`.
pub struct WsByteStream {
    inner: WsStream,
    read_buf: BytesMut,
    eof: bool,
}

impl WsByteStream {
    pub fn new(inner: WsStream) -> Self {
        Self {
            inner,
            read_buf: BytesMut::new(),
            eof: false,
        }
    }
}

impl AsyncRead for WsByteStream {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        if !self.read_buf.is_empty() {
            let take = self.read_buf.len().min(buf.remaining());
            buf.put_slice(&self.read_buf.split_to(take));
            return Poll::Ready(Ok(()));
        }
        if self.eof {
            return Poll::Ready(Ok(()));
        }

        loop {
            match self.inner.poll_next_unpin(cx) {
                Poll::Ready(Some(Ok(Message::Binary(data)))) => {
                    if data.is_empty() {
                        continue;
                    }
                    let take = data.len().min(buf.remaining());
                    buf.put_slice(&data[..take]);
                    if take < data.len() {
                        self.read_buf.extend_from_slice(&data[take..]);
                    }
                    return Poll::Ready(Ok(()));
                }
                Poll::Ready(Some(Ok(Message::Text(text)))) => {
                    let bytes = text.as_bytes();
                    if bytes.is_empty() {
                        continue;
                    }
                    let take = bytes.len().min(buf.remaining());
                    buf.put_slice(&bytes[..take]);
                    if take < bytes.len() {
                        self.read_buf.extend_from_slice(&bytes[take..]);
                    }
                    return Poll::Ready(Ok(()));
                }
                Poll::Ready(Some(Ok(Message::Ping(_))))
                | Poll::Ready(Some(Ok(Message::Pong(_))))
                | Poll::Ready(Some(Ok(Message::Frame(_)))) => continue,
                Poll::Ready(Some(Ok(Message::Close(_)))) | Poll::Ready(None) => {
                    self.eof = true;
                    return Poll::Ready(Ok(()));
                }
                Poll::Ready(Some(Err(err))) => {
                    return Poll::Ready(Err(io::Error::other(err)));
                }
                Poll::Pending => return Poll::Pending,
            }
        }
    }
}

impl AsyncWrite for WsByteStream {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        if buf.is_empty() {
            return Poll::Ready(Ok(0));
        }
        match self.inner.poll_ready_unpin(cx) {
            Poll::Ready(Ok(())) => {
                let msg = Message::Binary(buf.to_vec().into());
                if let Err(err) = self.inner.start_send_unpin(msg) {
                    return Poll::Ready(Err(io::Error::other(err)));
                }
                Poll::Ready(Ok(buf.len()))
            }
            Poll::Ready(Err(err)) => Poll::Ready(Err(io::Error::other(err))),
            Poll::Pending => Poll::Pending,
        }
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        self.inner
            .poll_flush_unpin(cx)
            .map_err(io::Error::other)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        self.inner
            .poll_close_unpin(cx)
            .map_err(io::Error::other)
    }
}

/// Validates the gateway relay URL and builds the WebSocket connection with TLS trust-anchor pinning
/// when `tls_ca_cert_path` is provided.
pub async fn connect_gateway_ws(
    gateway_url: &str,
    bearer_token: &str,
    allow_loopback_http: bool,
    tls_ca_cert_path: Option<&str>,
) -> Result<WsStream, String> {
    let mut parsed = Url::parse(gateway_url).map_err(|e| format!("invalid gateway_url: {e}"))?;

    // Normalize http/https -> ws/wss if backend returned an HTTP origin
    match parsed.scheme() {
        "http" => {
            let _ = parsed.set_scheme("ws");
        }
        "https" => {
            let _ = parsed.set_scheme("wss");
        }
        "ws" | "wss" => {}
        other => return Err(format!("unsupported gateway scheme '{other}'")),
    }

    let is_loopback = matches!(
        parsed.host_str(),
        Some("127.0.0.1") | Some("localhost") | Some("::1") | Some("[::1]")
    );
    if parsed.scheme() == "ws" && !(allow_loopback_http && is_loopback) {
        return Err("insecure ws:// rejected for non-loopback gateway_url".into());
    }

    if parsed.path() == "/" || parsed.path().is_empty() {
        parsed.set_path("/gateway/connect");
    }

    let mut req = parsed
        .as_str()
        .into_client_request()
        .map_err(|e| format!("ws request build error: {e}"))?;
    let auth_val = HeaderValue::from_str(&format!("Bearer {bearer_token}"))
        .map_err(|e| format!("invalid bearer token header: {e}"))?;
    req.headers_mut().insert(AUTHORIZATION, auth_val);

    let _ = rustls::crypto::ring::default_provider().install_default();
    let connector = if let Some(ca_path) = tls_ca_cert_path {
        let pem_bytes = fs::read(ca_path).map_err(|e| format!("read tls ca cert '{ca_path}': {e}"))?;
        let mut reader = io::BufReader::new(pem_bytes.as_slice());
        let certs: Vec<CertificateDer<'static>> = rustls_pemfile::certs(&mut reader)
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("parse pem ca certs: {e}"))?;
        let mut roots = rustls::RootCertStore::empty();
        for cert in certs {
            roots
                .add(cert)
                .map_err(|e| format!("add pinned ca cert: {e}"))?;
        }
        let tls_cfg = rustls::ClientConfig::builder_with_provider(Arc::new(
            rustls::crypto::ring::default_provider(),
        ))
        .with_safe_default_protocol_versions()
        .map_err(|e| format!("rustls config error: {e}"))?
        .with_root_certificates(roots)
        .with_no_client_auth();
        Some(Connector::Rustls(Arc::new(tls_cfg)))
    } else {
        None
    };

    let (ws_stream, _resp) = tokio::time::timeout(
        std::time::Duration::from_secs(20),
        connect_async_tls_with_config(req, None, false, connector),
    )
    .await
    .map_err(|_| "websocket connect timed out after 20s".to_string())?
    .map_err(|e| format!("websocket connect failed: {e}"))?;
    Ok(ws_stream)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn installs_default_rustls_provider_without_panic() {
        let _ = rustls::crypto::ring::default_provider().install_default();
        assert!(rustls::crypto::CryptoProvider::get_default().is_some());
    }

    #[tokio::test]
    #[ignore = "hits live Railway WSS endpoint"]
    async fn live_wss_railway_handshake_returns_401_without_panic() {
        let err = connect_gateway_ws(
            "wss://backend-relay-production.up.railway.app",
            "invalid-test-token",
            false,
            None,
        )
        .await
        .expect_err("invalid token should fail with HTTP 401");
        assert!(
            err.contains("401"),
            "expected HTTP 401 from Railway /gateway/connect, got: {err}"
        );
    }
}
