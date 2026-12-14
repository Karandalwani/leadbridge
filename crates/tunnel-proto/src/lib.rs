//! Shared wire protocol, IndiaMART `ETO_OFR_*` lead schemas, and framing helpers
//! shared across `leadbridge-gateway`, `leadbridge-client`, and tests.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use thiserror::Error;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

/// Wire protocol version exchanged in `FromDevice::Hello`.
pub const PROTOCOL_VERSION: u32 = 1;

/// Maximum serialized JSON frame size accepted over a Yamux stream (4 MiB).
pub const MAX_FRAME_BYTES: usize = 4 * 1024 * 1024;

/// Named Pipe path hosted by `leadbridge-gateway` and verified by `leadbridge-client`.
pub const GATEWAY_PIPE_PATH: &str = r"\\.\pipe\leadbridge-gateway";

/// DPAPI application entropy used by the desktop client session vault.
pub const APP_VAULT_ENTROPY: &[u8] = b"LeadBridge-App-Vault-v1";

/// DPAPI application entropy used by the gateway credential vault.
pub const GATEWAY_VAULT_ENTROPY: &[u8] = b"LeadBridge-Gateway-key-v1";

/// Framing and protocol errors.
#[derive(Debug, Error)]
pub enum ProtoError {
    #[error("frame length {0} exceeds maximum {MAX_FRAME_BYTES}")]
    FrameTooLarge(usize),
    #[error("unexpected EOF while reading frame")]
    UnexpectedEof,
    #[error("i/o error: {0}")]
    Io(#[from] std::io::Error),
    #[error("json codec error: {0}")]
    Json(#[from] serde_json::Error),
}

/// First frame sent on any newly opened Yamux stream.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum OpenFrame {
    /// Open an allowlisted outbound TCP relay stream (switches to raw bytes after `OpenAck`).
    Connect { host: String, port: u16 },
    /// Alias for VPN-scoped allowlisted outbound tunnel streams.
    Vpn { host: String, port: u16 },
    /// Dedicated command/telemetry stream running the on-device rule & purchase engine.
    Proc { acct: String, epoch: u64 },
    /// Signal the gateway to refresh config/token from the backend.
    Update { reason: String },
    /// Signal that third-party portal cookies need user re-authentication.
    Reauth { acct: String, reason: String },
}

/// Acknowledgment sent by the gateway for `OpenFrame::Connect` / `OpenFrame::Vpn`
/// before switching the stream to raw bidirectional byte forwarding.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct OpenAck {
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Serialized portal cookie passed to `ToDevice::Cookies`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PortalCookie {
    pub name: String,
    pub value: String,
    #[serde(default)]
    pub domain: String,
    #[serde(default = "default_cookie_path")]
    pub path: String,
    #[serde(default)]
    pub http_only: bool,
    #[serde(default)]
    pub secure: bool,
}

fn default_cookie_path() -> String {
    "/".to_string()
}

/// Keyword matching strategy for `FilterSettings`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "snake_case")]
pub enum MatchingType {
    #[default]
    Any,
    All,
    Exact,
}

/// Optional per-country filter rule override.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct CountryRule {
    pub country: String,
    #[serde(default = "default_true")]
    pub allow: bool,
    #[serde(default)]
    pub max_lead_age_minutes: Option<u32>,
}

/// Optional per-keyword rule override.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct KeywordRule {
    pub keyword: String,
    #[serde(default)]
    pub required_mcat_ids: Vec<String>,
    #[serde(default)]
    pub min_quantity: Option<u64>,
}

fn default_true() -> bool {
    true
}

/// On-device filter and execution policy synchronized via `ToDevice::Settings`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(default)]
pub struct FilterSettings {
    pub min_buyer_age_months: Option<u32>,
    pub keywords: Vec<String>,
    pub quantity_keywords: Vec<String>,
    pub countries: Vec<String>,
    pub countries_rules: Vec<CountryRule>,
    pub keyword_rules: Vec<KeywordRule>,
    pub negative_keywords: Vec<String>,
    pub matching_type: MatchingType,
    pub mobile_required: bool,
    #[serde(default)]
    pub phone_filter: Option<String>,
    #[serde(default)]
    pub recent_feed_mode: Option<String>,
    pub email_required: bool,
    pub whatsapp_required: bool,
    pub max_lead_age_minutes: Option<u32>,
    pub payment_methods: Vec<String>,
    pub catalog_view: bool,
    pub skip_already_seen: bool,
    pub skip_foreign: bool,
    pub skip_domestic: bool,
    pub allow_non_lapsable: bool,
    pub weekly_balance_lapsable: bool,
    pub rejected_leads_capture: bool,
    pub live_buy_enabled: bool,
}

impl Default for FilterSettings {
    fn default() -> Self {
        Self {
            min_buyer_age_months: None,
            keywords: Vec::new(),
            quantity_keywords: Vec::new(),
            countries: Vec::new(),
            countries_rules: Vec::new(),
            keyword_rules: Vec::new(),
            negative_keywords: Vec::new(),
            matching_type: MatchingType::Any,
            mobile_required: false,
            phone_filter: None,
            recent_feed_mode: None,
            email_required: false,
            whatsapp_required: false,
            max_lead_age_minutes: None,
            payment_methods: Vec::new(),
            catalog_view: true,
            skip_already_seen: true,
            skip_foreign: false,
            skip_domestic: false,
            allow_non_lapsable: true,
            weekly_balance_lapsable: true,
            rejected_leads_capture: true,
            live_buy_enabled: false,
        }
    }
}

/// IndiaMART `ETO_OFR_*` buyer lead payload pushed over `ToDevice::Buy`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[allow(non_snake_case)]
pub struct IndiaMartLead {
    pub ETO_OFR_ID: String,
    #[serde(default)]
    pub ETO_OFR_TITLE: String,
    #[serde(default)]
    pub ETO_OFR_DESC: String,
    #[serde(default)]
    pub ETO_OFR_GLCAT_MCAT_NAME: String,
    #[serde(default)]
    pub FK_GLCAT_MCAT_ID: String,
    #[serde(default)]
    pub ETO_OFR_ADDITIONAL_DETAILS: Value,
    #[serde(default)]
    pub ETO_OFR_BUYER_IS_MOB_VERF: Value,
    #[serde(default)]
    pub ETO_OFR_EMAIL_VERIFIED: Value,
    #[serde(default)]
    pub BY_LEAD_TYPE: String,
    #[serde(default)]
    pub is_whatsapp_active: Value,
    #[serde(default)]
    pub GLUSR_COUNTRY: String,
    #[serde(default)]
    pub BLDATETIME: String,
    #[serde(default)]
    pub BUYER_AGE_MONTHS: Option<u32>,
    #[serde(default)]
    pub PAYMENT_METHOD: Option<String>,
    #[serde(default)]
    pub IS_CATALOG_VIEW: Option<bool>,
    #[serde(default)]
    pub ORDER_VALUE_FLAG: Option<String>,
    #[serde(default)]
    pub IS_BULK_ORDER: Option<String>,
    #[serde(default)]
    pub GRID_PARAMETERS: Option<String>,
    #[serde(default)]
    pub GRID_LEAD_POS: Option<String>,
    #[serde(default)]
    pub PREF: Option<String>,
    #[serde(flatten)]
    pub extra: HashMap<String, Value>,
}

/// Outcome reported in `FromDevice::Ev`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum EventOutcome {
    Bought,
    DryRun,
    Rejected,
    Failed,
    Unclear,
    RateLimited,
    SessionExpired,
    AlreadyPurchased,
    InsufficientBalance,
    Expired,
    NoDataFound,
    Blocked403,
}

/// Buyer contact fields extracted from IndiaMART `contactBuyNow` response.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[allow(non_snake_case)]
pub struct BoughtBuyerDetails {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub GLUSR_USR_MOBILE_COUNTRY: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub GLUSR_USR_PH_MOBILE: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub GLUSR_MOBILE: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub GLUSR_NAME: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub GLUSR_USR_EMAIL: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub FK_GLUSR_USR_ID: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub product: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub glid: Option<String>,
}

/// Control & lead frames sent from `services/backend-relay` -> `leadbridge-gateway`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ToDevice {
    Assign {
        acct: String,
        epoch: u64,
    },
    Settings {
        acct: String,
        epoch: u64,
        rules: FilterSettings,
    },
    Cookies {
        acct: String,
        epoch: u64,
        cookies: Vec<PortalCookie>,
    },
    Counts {
        acct: String,
        epoch: u64,
        clicks_done: u32,
        click_limit: u32,
    },
    Buy {
        acct: String,
        epoch: u64,
        lead: IndiaMartLead,
        #[serde(default)]
        kw: Option<String>,
        #[serde(default)]
        kwid: Option<String>,
        #[serde(default)]
        country: Option<String>,
        #[serde(default)]
        dry_run: bool,
    },
    Ack {
        id: String,
    },
    Release {
        acct: String,
        epoch: u64,
        reason: String,
    },
}

/// Telemetry & execution frames sent from `leadbridge-gateway` -> `services/backend-relay`.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum FromDevice {
    Hello {
        ver: String,
        pv: u32,
    },
    Tick {
        proc: bool,
        net: bool,
        queue_depth: u32,
        uptime_s: u64,
    },
    Acct {
        acct: String,
        epoch: u64,
        active: bool,
    },
    Ev {
        /// Event identifier
        s: String,
        /// Status string (e.g. "bought", "dry_run", "rejected", "rate_limited")
        d: String,
        acct: String,
        epoch: u64,
        ofr_id: String,
        outcome: EventOutcome,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
        proc_ms: u64,
        net_ms: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        buyer: Option<BoughtBuyerDetails>,
    },
    Ack {
        id: String,
    },
    Replay {
        acct: String,
        epoch: u64,
        from_seq: u64,
    },
    Released {
        acct: String,
        epoch: u64,
    },
}

/// Writes a 4-byte big-endian length-prefixed JSON frame.
pub async fn write_frame<W, T>(writer: &mut W, frame: &T) -> Result<(), ProtoError>
where
    W: AsyncWrite + Unpin,
    T: Serialize,
{
    let payload = serde_json::to_vec(frame)?;
    if payload.len() > MAX_FRAME_BYTES {
        return Err(ProtoError::FrameTooLarge(payload.len()));
    }
    let len_be = (payload.len() as u32).to_be_bytes();
    writer.write_all(&len_be).await?;
    writer.write_all(&payload).await?;
    writer.flush().await?;
    Ok(())
}

/// Reads a 4-byte big-endian length-prefixed JSON frame.
pub async fn read_frame<R, T>(reader: &mut R) -> Result<T, ProtoError>
where
    R: AsyncRead + Unpin,
    T: for<'de> Deserialize<'de>,
{
    let mut len_buf = [0u8; 4];
    match reader.read_exact(&mut len_buf).await {
        Ok(_) => {}
        Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => {
            return Err(ProtoError::UnexpectedEof);
        }
        Err(e) => return Err(ProtoError::Io(e)),
    }
    let len = u32::from_be_bytes(len_buf) as usize;
    if len > MAX_FRAME_BYTES {
        return Err(ProtoError::FrameTooLarge(len));
    }
    let mut buf = vec![0u8; len];
    reader.read_exact(&mut buf).await.map_err(|e| {
        if e.kind() == std::io::ErrorKind::UnexpectedEof {
            ProtoError::UnexpectedEof
        } else {
            ProtoError::Io(e)
        }
    })?;
    Ok(serde_json::from_slice(&buf)?)
}

/// Validates a target hostname against configured `allow_hosts` patterns.
/// Supports exact domain match and wildcard subdomain entries like `*.indiamart.com`
/// or bare parent domains (e.g. `indiamart.com` matches `seller.indiamart.com`).
pub fn is_host_allowed(host: &str, allow_hosts: &[String]) -> bool {
    let candidate = host.trim().trim_end_matches('.').to_ascii_lowercase();
    if candidate.is_empty() {
        return false;
    }
    allow_hosts.iter().any(|pattern| {
        let pat = pattern.trim().trim_end_matches('.').to_ascii_lowercase();
        if pat.is_empty() {
            return false;
        }
        if let Some(suffix) = pat.strip_prefix("*.") {
            candidate == suffix || candidate.ends_with(&format!(".{suffix}"))
        } else {
            candidate == pat || candidate.ends_with(&format!(".{pat}"))
        }
    })
}

/// Formats cookies as a standard HTTP `Cookie` request header.
pub fn format_cookie_header(cookies: &[PortalCookie]) -> String {
    cookies
        .iter()
        .filter(|c| !c.name.trim().is_empty())
        .map(|c| format!("{}={}", c.name.trim(), c.value))
        .collect::<Vec<_>>()
        .join("; ")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn host_allowlist_matches_exact_and_subdomains() {
        let allowed = vec![
            "seller.indiamart.com".to_string(),
            "indiamart.com".to_string(),
        ];
        assert!(is_host_allowed("seller.indiamart.com", &allowed));
        assert!(is_host_allowed("MAPI.INDIAMART.COM", &allowed));
        assert!(!is_host_allowed("evil-indiamart.com", &allowed));
        assert!(!is_host_allowed("127.0.0.1", &allowed));
        assert!(!is_host_allowed("", &allowed));
    }

    #[tokio::test]
    async fn frame_round_trip() {
        let (mut client, mut server) = tokio::io::duplex(4096);
        let msg = ToDevice::Assign {
            acct: "99887766".into(),
            epoch: 42,
        };
        write_frame(&mut client, &msg).await.unwrap();
        let decoded: ToDevice = read_frame(&mut server).await.unwrap();
        assert_eq!(msg, decoded);
    }

    #[test]
    fn serialize_open_frame_and_from_device() {
        let open = OpenFrame::Connect {
            host: "seller.indiamart.com".into(),
            port: 443,
        };
        let json = serde_json::to_string(&open).unwrap();
        assert!(json.contains(r#""type":"connect""#));

        let ev = FromDevice::Ev {
            s: "ev-1".into(),
            d: "dry_run".into(),
            acct: "9988".into(),
            epoch: 1,
            ofr_id: "123456".into(),
            outcome: EventOutcome::DryRun,
            reason: None,
            proc_ms: 3,
            net_ms: 0,
            buyer: None,
        };
        let ev_json = serde_json::to_string(&ev).unwrap();
        assert!(ev_json.contains(r#""type":"ev""#));
        assert!(ev_json.contains(r#""outcome":"dry_run""#));
    }
}
