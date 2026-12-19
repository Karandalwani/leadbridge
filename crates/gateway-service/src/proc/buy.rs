//! IndiaMART `contactBuyNow` HTTP purchase executor and response parser.
//!
//! Enforces the double safety guard: live HTTP requests to
//! `https://seller.indiamart.com/blreact/contactBuyNow` execute ONLY when
//! `SAFE_DRY_RUN=0` AND `live_buy_enabled == true` AND `!buy.dry_run`.

use chrono::Local;
use leadbridge_tunnel_proto::{
    format_cookie_header, BoughtBuyerDetails, EventOutcome, IndiaMartLead, PortalCookie,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::io::Write;
use std::path::PathBuf;
use std::time::{Duration, Instant};

pub const INDIAMART_BUY_URL: &str = "https://seller.indiamart.com/blreact/contactBuyNow";
pub const INDIAMART_WARMUP_URL: &str = "https://seller.indiamart.com/blreact/getBuyLeadVersion";
const FLAG99_RETRY_DELAYS: [Duration; 3] = [
    Duration::from_millis(150),
    Duration::from_millis(350),
    Duration::from_millis(700),
];
const CHROME_USER_AGENT: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

#[derive(Debug, Clone, Deserialize)]
struct ChromiumBridgeConfig {
    url: String,
    token: String,
    #[serde(default)]
    pid: Option<u32>,
}

#[derive(Debug, Clone, Serialize)]
struct ChromiumBridgeRequest<'a> {
    url: &'a str,
    referer: &'a str,
    payload: &'a Value,
    cookies: &'a [PortalCookie],
}

#[derive(Debug, Clone, Deserialize)]
struct ChromiumBridgeResponse {
    status: u16,
    #[serde(default)]
    body: String,
    #[serde(default)]
    headers: Vec<(String, String)>,
    #[serde(default)]
    redirected: bool,
    #[serde(default)]
    final_url: String,
}

struct BuyTransportOutput {
    status: u16,
    http_version: String,
    transport: &'static str,
    headers_summary: Vec<(String, String)>,
    body: String,
}

#[derive(Debug, Clone)]
pub struct BuyExecutionResult {
    pub outcome: EventOutcome,
    pub status_label: String,
    pub reason: Option<String>,
    pub net_ms: u64,
    pub buyer: Option<BoughtBuyerDetails>,
}

fn extra_str(lead: &IndiaMartLead, key: &str) -> Option<String> {
    lead.extra.get(key).and_then(|val| match val {
        Value::String(s) if !s.trim().is_empty() => Some(s.trim().to_string()),
        Value::Number(n) => Some(n.to_string()),
        Value::Bool(b) => Some(if *b { "1" } else { "0" }.to_string()),
        _ => None,
    })
}

fn extra_niclick_value(lead: &IndiaMartLead) -> Value {
    match lead.extra.get("IS_NI_AVAIL") {
        Some(Value::Number(n)) => {
            if n.as_i64() == Some(0) || n.as_u64() == Some(0) {
                json!("")
            } else {
                Value::Number(n.clone())
            }
        }
        Some(Value::String(s)) => {
            let trimmed = s.trim();
            if trimmed.is_empty() || trimmed == "0" {
                json!("")
            } else if let Ok(parsed) = trimmed.parse::<i64>() {
                json!(parsed)
            } else {
                json!(trimmed)
            }
        }
        Some(Value::Bool(true)) => json!(1),
        _ => json!(""),
    }
}

pub(crate) fn build_buy_cookie_header(cookies: &[PortalCookie]) -> String {
    let base = format_cookie_header(cookies);
    if base.is_empty() {
        return base;
    }
    let has_tab_vis = cookies
        .iter()
        .any(|c| c.name.eq_ignore_ascii_case("bl_tab_visibility") && !c.value.trim().is_empty());
    if has_tab_vis {
        base
    } else {
        format!("{base}; bl_tab_visibility=visible")
    }
}

fn apply_chrome_indiamart_headers(
    builder: reqwest::RequestBuilder,
    referer: &str,
    cookie_header: &str,
) -> reqwest::RequestBuilder {
    builder
        .header("Accept", "*/*")
        .header("Accept-Language", "en-US,en;q=0.9")
        .header("Origin", "https://seller.indiamart.com")
        .header("Referer", referer)
        .header("Priority", "u=1, i")
        .header("User-Agent", CHROME_USER_AGENT)
        .header(
            "sec-ch-ua",
            "\"Google Chrome\";v=\"131\", \"Chromium\";v=\"131\", \"Not_A Brand\";v=\"24\"",
        )
        .header("sec-ch-ua-mobile", "?0")
        .header("sec-ch-ua-platform", "\"Windows\"")
        .header("sec-fetch-dest", "empty")
        .header("sec-fetch-mode", "cors")
        .header("sec-fetch-site", "same-origin")
        .header("Cookie", cookie_header)
}

fn is_foreign_lead(lead: &IndiaMartLead) -> bool {
    if let Some(iso) = extra_str(lead, "FK_GL_COUNTRY_ISO")
        .or_else(|| extra_str(lead, "COUNTRYISO"))
        .or_else(|| extra_str(lead, "country_iso"))
    {
        return !iso.eq_ignore_ascii_case("IN");
    }
    let country = lead.GLUSR_COUNTRY.trim();
    !country.is_empty()
        && !country.eq_ignore_ascii_case("India")
        && !country.eq_ignore_ascii_case("IN")
}

fn resolve_pref_url(lead: &IndiaMartLead) -> String {
    if let Some(raw_pref) = lead.PREF.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        if raw_pref.starts_with("http://") || raw_pref.starts_with("https://") {
            return raw_pref.to_string();
        }
        if raw_pref.eq_ignore_ascii_case("foreign") || raw_pref.eq_ignore_ascii_case("export") {
            return "https://seller.indiamart.com/bltxn/?pref=foreign".to_string();
        }
        if raw_pref.eq_ignore_ascii_case("recent") {
            return "https://seller.indiamart.com/bltxn/?pref=recent".to_string();
        }
        if raw_pref.eq_ignore_ascii_case("relevant") {
            return "https://seller.indiamart.com/bltxn/?pref=relevant".to_string();
        }
    }
    if is_foreign_lead(lead) {
        "https://seller.indiamart.com/bltxn/?pref=foreign".to_string()
    } else {
        "https://seller.indiamart.com/bltxn/?pref=relevant".to_string()
    }
}

/// Builds the JSON request body matching `seller.indiamart.com/bltxn/`'s live `contactBuyNow` call.
pub fn build_buy_json_payload(
    glid: &str,
    lead: &IndiaMartLead,
    _kw: Option<&str>,
    count: u32,
) -> Value {
    let ptime = Local::now().format("%d-%m-%Y %H:%M:%S").to_string();
    let pref_url = resolve_pref_url(lead);
    let pref_lc = pref_url.to_ascii_lowercase();
    let default_landing = if pref_lc.contains("pref=foreign") {
        "Export"
    } else if pref_lc.contains("pref=recent") {
        "Recent"
    } else {
        "Relevant"
    };
    let default_tsearch = if pref_lc.contains("pref=foreign") {
        "export_leads_recent"
    } else if pref_lc.contains("pref=recent") {
        "all_buyleads"
    } else {
        "latestbl_Inc"
    };
    let default_bl_location = if pref_lc.contains("pref=foreign") {
        "page=recent#city=#mcatid=#locpref=3"
    } else if pref_lc.contains("pref=recent") {
        "page=recent#city=#mcatid=#locpref=1"
    } else {
        "page=relevant#city=#mcatid=#locpref=1"
    };
    let normalized_count = count.max(1);
    let grid_pos = lead
        .GRID_LEAD_POS
        .as_deref()
        .and_then(|s| s.trim().parse::<u32>().ok())
        .filter(|n| *n > 0)
        .unwrap_or(normalized_count);

    json!({
        "glusrId": glid,
        "ofrid": lead.ETO_OFR_ID,
        "purchasemod": "WEB",
        "count": normalized_count,
        "tsearch_text": extra_str(lead, "tsearch_text").unwrap_or_else(|| default_tsearch.to_string()),
        "serial": normalized_count,
        "responseTextArea": 0,
        "bl_page_location": extra_str(lead, "bl_page_location").unwrap_or_else(|| default_bl_location.to_string()),
        "matched_mcat_id": lead.FK_GLCAT_MCAT_ID,
        "order_value_flag": lead.ORDER_VALUE_FLAG.clone().unwrap_or_default(),
        "is_bulk_order": lead.IS_BULK_ORDER.clone().unwrap_or_default(),
        "ofrtitle": lead.ETO_OFR_TITLE,
        "mapped_mcat_id": lead.FK_GLCAT_MCAT_ID,
        "GRID_PARAMETERS": lead.GRID_PARAMETERS.clone().unwrap_or_default(),
        "ptime": ptime,
        "pref": pref_url,
        "grid_lead_pos": grid_pos,
        "search_top_mcat_id": extra_str(lead, "search_top_mcat_id").unwrap_or_default(),
        "search_mcat_priority_level": extra_str(lead, "search_mcat_priority_level").unwrap_or_default(),
        "searchTracking": extra_str(lead, "searchTracking").unwrap_or_default(),
        "NIClick": extra_niclick_value(lead),
        "landingPage": extra_str(lead, "landingPage").unwrap_or_else(|| default_landing.to_string()),
    })
}

/// Builds URL-encoded form parameters (auxiliary compatibility helper).
#[cfg(test)]
pub fn build_buy_payload(
    glid: &str,
    lead: &IndiaMartLead,
    kw: Option<&str>,
    count: u32,
) -> Vec<(&'static str, String)> {
    let ptime = Local::now().format("%d-%m-%Y %H:%M:%S").to_string();
    let pref_url = resolve_pref_url(lead);
    let normalized_count = count.max(1);
    vec![
        ("glusrId", glid.to_string()),
        ("ofrid", lead.ETO_OFR_ID.clone()),
        ("action", "purchase".to_string()),
        ("purchasemod", "WEB".to_string()),
        ("count", normalized_count.to_string()),
        (
            "tsearch_text",
            extra_str(lead, "tsearch_text")
                .or_else(|| kw.map(str::trim).filter(|s| !s.is_empty()).map(str::to_string))
                .unwrap_or_else(|| "Default".to_string()),
        ),
        ("serial", normalized_count.to_string()),
        ("responseTextArea", "0".to_string()),
        (
            "bl_page_location",
            extra_str(lead, "bl_page_location").unwrap_or_default(),
        ),
        ("matched_mcat_id", lead.FK_GLCAT_MCAT_ID.clone()),
        (
            "order_value_flag",
            lead.ORDER_VALUE_FLAG.clone().unwrap_or_default(),
        ),
        (
            "is_bulk_order",
            lead.IS_BULK_ORDER.clone().unwrap_or_default(),
        ),
        ("ofrtitle", lead.ETO_OFR_TITLE.clone()),
        ("mapped_mcat_id", lead.FK_GLCAT_MCAT_ID.clone()),
        (
            "GRID_PARAMETERS",
            lead.GRID_PARAMETERS.clone().unwrap_or_default(),
        ),
        ("ptime", ptime),
        ("pref", pref_url),
        (
            "grid_lead_pos",
            lead.GRID_LEAD_POS
                .clone()
                .unwrap_or_else(|| normalized_count.to_string()),
        ),
        ("NIClick", extra_str(lead, "IS_NI_AVAIL").unwrap_or_default()),
    ]
}

fn opt_str(v: &Value, key: &str) -> Option<String> {
    v.get(key).and_then(|val| match val {
        Value::String(s) if !s.trim().is_empty() => Some(s.trim().to_string()),
        Value::Number(n) => Some(n.to_string()),
        _ => None,
    })
}

fn first_str(v: &Value, keys: &[&str]) -> Option<String> {
    keys.iter().find_map(|k| opt_str(v, k))
}

fn opt_i64(v: &Value, keys: &[&str]) -> Option<i64> {
    keys.iter().find_map(|k| {
        v.get(*k).and_then(|val| match val {
            Value::Number(n) => n.as_i64(),
            Value::String(s) => s.trim().parse::<i64>().ok(),
            Value::Bool(b) => Some(if *b { 1 } else { 0 }),
            _ => None,
        })
    })
}

fn compact_preview(raw: &str, max_len: usize) -> String {
    let single_line = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    if single_line.len() <= max_len {
        single_line
    } else {
        let mut end = max_len.min(single_line.len());
        while !single_line.is_char_boundary(end) && end > 0 {
            end -= 1;
        }
        format!("{}...", &single_line[..end])
    }
}

/// Parses raw HTTP status and body returned by `https://seller.indiamart.com/blreact/contactBuyNow`.
pub fn parse_buy_response(http_status: u16, body_text: &str, net_ms: u64) -> BuyExecutionResult {
    let trimmed = body_text.trim();
    // IndiaMART strips `#99#...` metadata suffixes before JSON.parse.
    let clean_body = trimmed.split("#99#").next().unwrap_or(trimmed).trim();

    if http_status == 403 {
        let snippet = compact_preview(clean_body, 120);
        return BuyExecutionResult {
            outcome: EventOutcome::Blocked403,
            status_label: "blocked_403".into(),
            reason: Some(if snippet.is_empty() {
                "HTTP 403 from seller.indiamart.com".into()
            } else {
                format!("HTTP 403 from seller.indiamart.com: {snippet}")
            }),
            net_ms,
            buyer: None,
        };
    }
    if http_status == 429 || clean_body.contains("CODE429") {
        return BuyExecutionResult {
            outcome: EventOutcome::RateLimited,
            status_label: "rate_limited".into(),
            reason: Some("CODE429 rate limited".into()),
            net_ms,
            buyer: None,
        };
    }
    if http_status == 401 || http_status == 402 || clean_body.contains("APP_AUTH_FAILURE_CODE402") {
        return BuyExecutionResult {
            outcome: EventOutcome::SessionExpired,
            status_label: "session_expired".into(),
            reason: Some("APP_AUTH_FAILURE_CODE402".into()),
            net_ms,
            buyer: None,
        };
    }

    match clean_body.trim_matches('"').to_ascii_lowercase().as_str() {
        "401" | "402" => {
            return BuyExecutionResult {
                outcome: EventOutcome::SessionExpired,
                status_label: "session_expired".into(),
                reason: Some(format!(
                    "IndiaMART returned {} (session expired)",
                    clean_body.trim_matches('"')
                )),
                net_ms,
                buyer: None,
            };
        }
        "403" => {
            return BuyExecutionResult {
                outcome: EventOutcome::Blocked403,
                status_label: "blocked_403".into(),
                reason: Some("IndiaMART returned 403 (privilege denied / blocked)".into()),
                net_ms,
                buyer: None,
            };
        }
        "zero" => {
            return BuyExecutionResult {
                outcome: EventOutcome::Failed,
                status_label: "failed".into(),
                reason: Some("IndiaMART returned 'zero' (purchase rejected)".into()),
                net_ms,
                buyer: None,
            };
        }
        "400" => {
            return BuyExecutionResult {
                outcome: EventOutcome::Failed,
                status_label: "failed".into(),
                reason: Some("IndiaMART returned 400 (invalid purchase request)".into()),
                net_ms,
                buyer: None,
            };
        }
        _ => {}
    }

    let Ok(json) = serde_json::from_str::<Value>(clean_body) else {
        return BuyExecutionResult {
            outcome: EventOutcome::Unclear,
            status_label: "unclear".into(),
            reason: Some(format!(
                "non-json response (HTTP {http_status}): {}",
                compact_preview(clean_body, 140)
            )),
            net_ms,
            buyer: None,
        };
    };

    let nested_resp = json.get("RESPONSE").or_else(|| json.get("Response"));
    let flag_num = opt_i64(&json, &["Flag", "flag", "FLAG"]);
    let success_flag_num = opt_i64(&json, &["SuccessFlag", "successFlag", "success_flag"]);

    let status_raw = first_str(&json, &["Status", "STATUS", "status"])
        .or_else(|| nested_resp.and_then(|r| first_str(r, &["Status", "STATUS", "status"])))
        .unwrap_or_default();
    let code_raw = first_str(&json, &["Code", "CODE", "code"])
        .or_else(|| nested_resp.and_then(|r| first_str(r, &["Code", "CODE", "code"])))
        .unwrap_or_default();
    let auth_raw = first_str(
        &json,
        &[
            "APP_AUTH_FAILURE_CODE",
            "app_auth_failure_code",
            "AppAuthFailureCode",
        ],
    )
    .unwrap_or_default();
    let msg_raw = first_str(
        &json,
        &[
            "Message", "MESSAGE", "message", "Msg", "MSG", "msg", "Error", "error", "Reason",
            "reason", "REASON",
        ],
    )
    .or_else(|| {
        nested_resp.and_then(|r| {
            first_str(
                r,
                &[
                    "Message", "MESSAGE", "message", "Msg", "MSG", "msg", "Error", "error",
                ],
            )
        })
    })
    .unwrap_or_default();

    let status_lc = status_raw.to_ascii_lowercase();
    let code_lc = code_raw.to_ascii_lowercase();
    let auth_lc = auth_raw.to_ascii_lowercase();
    let msg_lc = msg_raw.to_ascii_lowercase();
    let combined = format!("{code_lc} {status_lc} {msg_lc} {auth_lc}");

    let primary_detail = if !msg_raw.is_empty() {
        msg_raw.clone()
    } else if !status_raw.is_empty() {
        status_raw.clone()
    } else if !code_raw.is_empty() {
        code_raw.clone()
    } else {
        String::new()
    };

    if combined.contains("code429")
        || combined.contains("rate limit")
        || combined.contains("too many request")
        || code_lc == "429"
        || auth_lc == "429"
    {
        return BuyExecutionResult {
            outcome: EventOutcome::RateLimited,
            status_label: "rate_limited".into(),
            reason: Some(if primary_detail.is_empty() {
                "CODE429".into()
            } else {
                primary_detail
            }),
            net_ms,
            buyer: None,
        };
    }

    if auth_lc == "401"
        || auth_lc == "402"
        || combined.contains("app_auth_failure")
        || combined.contains("auth_failure")
        || combined.contains("authentication failed")
        || combined.contains("session expired")
        || code_lc == "401"
        || code_lc == "402"
        || status_lc == "401"
        || status_lc == "402"
    {
        return BuyExecutionResult {
            outcome: EventOutcome::SessionExpired,
            status_label: "session_expired".into(),
            reason: Some(if !auth_raw.is_empty() {
                if status_raw.is_empty() {
                    format!("APP_AUTH_FAILURE_CODE{auth_raw}")
                } else {
                    format!("APP_AUTH_FAILURE_CODE={auth_raw} ({status_raw})")
                }
            } else if !primary_detail.is_empty() {
                primary_detail
            } else {
                "APP_AUTH_FAILURE_CODE402".into()
            }),
            net_ms,
            buyer: None,
        };
    }

    if code_lc == "403" || status_lc == "403" {
        return BuyExecutionResult {
            outcome: EventOutcome::Blocked403,
            status_label: "blocked_403".into(),
            reason: Some(if !msg_raw.is_empty() {
                msg_raw
            } else {
                "HTTP 403 / code 403 from contactBuyNow".into()
            }),
            net_ms,
            buyer: None,
        };
    }

    if combined.contains("already_purchased")
        || combined.contains("already purchased")
        || combined.contains("already bought")
        || combined.contains("sold out")
        || combined.contains("no longer available")
    {
        return BuyExecutionResult {
            outcome: EventOutcome::AlreadyPurchased,
            status_label: "already_purchased".into(),
            reason: Some(if !primary_detail.is_empty() {
                primary_detail
            } else {
                "already_purchased".into()
            }),
            net_ms,
            buyer: None,
        };
    }

    if flag_num == Some(3)
        || combined.contains("insufficient_balance")
        || combined.contains("insufficient balance")
        || combined.contains("not have sufficient")
    {
        return BuyExecutionResult {
            outcome: EventOutcome::InsufficientBalance,
            status_label: "insufficient_balance".into(),
            reason: Some(if !primary_detail.is_empty() {
                if flag_num == Some(3) && !primary_detail.to_ascii_lowercase().contains("balance") {
                    format!("{primary_detail} (Flag=3, insufficient balance)")
                } else {
                    primary_detail
                }
            } else if flag_num == Some(3) {
                "insufficient_balance (Flag=3)".into()
            } else {
                "insufficient_balance".into()
            }),
            net_ms,
            buyer: None,
        };
    }

    if combined.contains("no_data_found") || combined.contains("no data found") {
        return BuyExecutionResult {
            outcome: EventOutcome::NoDataFound,
            status_label: "no_data_found".into(),
            reason: Some(if !primary_detail.is_empty() {
                primary_detail
            } else {
                "no_data_found".into()
            }),
            net_ms,
            buyer: None,
        };
    }

    if combined.contains("expired") {
        return BuyExecutionResult {
            outcome: EventOutcome::Expired,
            status_label: "expired".into(),
            reason: Some(if !primary_detail.is_empty() {
                primary_detail
            } else {
                "expired".into()
            }),
            net_ms,
            buyer: None,
        };
    }

    let success_flag = success_flag_num == Some(1)
        || (flag_num == Some(1) && (status_lc == "success" || status_lc.is_empty()))
        || (flag_num.is_none()
            && (code_lc == "success" || code_lc == "1" || status_lc == "success"));

    let buyer_root = json
        .get("Data")
        .or_else(|| json.get("data"))
        .and_then(|d| if d.is_array() { d.get(0) } else { Some(d) })
        .unwrap_or(&json);

    let buyer = BoughtBuyerDetails {
        GLUSR_USR_MOBILE_COUNTRY: opt_str(buyer_root, "GLUSR_USR_MOBILE_COUNTRY"),
        GLUSR_USR_PH_MOBILE: opt_str(buyer_root, "GLUSR_USR_PH_MOBILE"),
        GLUSR_MOBILE: opt_str(buyer_root, "GLUSR_MOBILE"),
        GLUSR_NAME: opt_str(buyer_root, "GLUSR_NAME"),
        GLUSR_USR_EMAIL: opt_str(buyer_root, "GLUSR_USR_EMAIL"),
        FK_GLUSR_USR_ID: opt_str(buyer_root, "FK_GLUSR_USR_ID"),
        product: opt_str(buyer_root, "product"),
        glid: opt_str(buyer_root, "glid"),
    };

    if success_flag {
        BuyExecutionResult {
            outcome: EventOutcome::Bought,
            status_label: "bought".into(),
            reason: None,
            net_ms,
            buyer: Some(buyer),
        }
    } else {
        let mut detail = primary_detail;
        if let Some(f) = flag_num {
            detail = if detail.is_empty() {
                format!("Flag={f}")
            } else {
                format!("{detail} (Flag={f})")
            };
        }
        if detail.is_empty() {
            detail = format!(
                "purchase_declined (HTTP {http_status}, {})",
                compact_preview(clean_body, 140)
            );
        } else if http_status >= 400 {
            detail = format!("{detail} (HTTP {http_status})");
        }

        BuyExecutionResult {
            outcome: EventOutcome::Failed,
            status_label: "failed".into(),
            reason: Some(detail),
            net_ms,
            buyer: None,
        }
    }
}

fn is_flag99_retryable(http_status: u16, body_text: &str, parsed: &BuyExecutionResult) -> bool {
    if http_status >= 500 || parsed.outcome != EventOutcome::Failed {
        return false;
    }
    let clean = body_text
        .trim()
        .split("#99#")
        .next()
        .unwrap_or("")
        .trim();
    let Ok(json) = serde_json::from_str::<Value>(clean) else {
        return false;
    };
    opt_i64(&json, &["Flag", "flag", "FLAG"]) == Some(99)
}

fn is_waf_or_html_block(status: u16, body: &str) -> bool {
    if status == 403 || status == 429 {
        return true;
    }
    let trimmed = body.trim_start();
    status == 200
        && (trimmed.starts_with('<') || trimmed.contains("<title>Sell on IndiaMART"))
}

fn reqwest_blocked_slot() -> &'static std::sync::Mutex<Option<Instant>> {
    use std::sync::{Mutex, OnceLock};
    static REQWEST_BLOCKED_UNTIL: OnceLock<Mutex<Option<Instant>>> = OnceLock::new();
    REQWEST_BLOCKED_UNTIL.get_or_init(|| Mutex::new(None))
}

fn is_reqwest_temporarily_blocked() -> bool {
    reqwest_blocked_slot()
        .lock()
        .ok()
        .and_then(|g| *g)
        .map(|until| Instant::now() < until)
        .unwrap_or(false)
}

fn trip_reqwest_block(duration: Duration) {
    if let Ok(mut g) = reqwest_blocked_slot().lock() {
        *g = Some(Instant::now() + duration);
    }
}

async fn try_direct_reqwest_post(
    client: &reqwest::Client,
    target_url: &str,
    referer: &str,
    cookie_header: &str,
    payload: &Value,
) -> Result<BuyTransportOutput, reqwest::Error> {
    let resp = apply_chrome_indiamart_headers(client.post(target_url), referer, cookie_header)
        .json(payload)
        .send()
        .await?;
    let version = format!("{:?}", resp.version());
    let status = resp.status().as_u16();
    let headers_summary = collect_diagnostic_headers(resp.headers());
    let body = resp.text().await.unwrap_or_default();
    Ok(BuyTransportOutput {
        status,
        http_version: version,
        transport: "reqwest_http2",
        headers_summary,
        body,
    })
}

/// Warms the persistent TLS / HTTP/2 socket to `target_url` (and the WebView2 fallback bridge
/// when configured) so the next live buy avoids cold TCP/TLS handshake latency.
pub async fn warm_indiamart_connection_at(
    client: &reqwest::Client,
    target_url: &str,
    cookies: &[PortalCookie],
) {
    let cookie_header = build_buy_cookie_header(cookies);
    if cookie_header.is_empty() {
        return;
    }
    let bridge_future = async {
        if target_url == INDIAMART_WARMUP_URL
            && std::env::var("LEADBRIDGE_DISABLE_CHROMIUM_BRIDGE").as_deref() != Ok("1")
        {
            if let Some(cfg_path) = resolve_chromium_bridge_path() {
                if let Ok(raw) = tokio::fs::read_to_string(&cfg_path).await {
                    if let Ok(cfg) = serde_json::from_str::<ChromiumBridgeConfig>(&raw) {
                        if let Some(warm_url) = cfg.url.strip_suffix("/contact-buy-now") {
                            let warm_ep = format!("{warm_url}/warm-bridge");
                            let _ = client
                                .post(warm_ep)
                                .timeout(Duration::from_millis(2500))
                                .header("Authorization", format!("Bearer {}", cfg.token))
                                .header("Content-Type", "application/json")
                                .json(&serde_json::json!({ "cookies": cookies }))
                                .send()
                                .await;
                        }
                    }
                }
            }
        }
    };
    let h2_future = async {
        let _ = apply_chrome_indiamart_headers(
            client.post(target_url).timeout(Duration::from_millis(2500)),
            "https://seller.indiamart.com/bltxn/?pref=foreign",
            &cookie_header,
        )
        .send()
        .await;
    };
    tokio::join!(bridge_future, h2_future);
}

fn resolve_chromium_bridge_path() -> Option<PathBuf> {
    if let Ok(explicit) = std::env::var("LEADBRIDGE_CHROMIUM_BRIDGE_FILE") {
        if !explicit.trim().is_empty() {
            return Some(PathBuf::from(explicit.trim()));
        }
    }
    if let Ok(data_dir) = std::env::var("LEADBRIDGE_DATA_DIR") {
        if !data_dir.trim().is_empty() {
            return Some(PathBuf::from(data_dir.trim()).join("chromium-bridge.json"));
        }
    }
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        if !local.trim().is_empty() {
            return Some(PathBuf::from(local).join("LeadBridge").join("chromium-bridge.json"));
        }
    }
    let dot_data = PathBuf::from(".data").join("desktop").join("chromium-bridge.json");
    if dot_data.exists() {
        return Some(dot_data);
    }
    None
}

async fn try_chromium_bridge_post(
    client: &reqwest::Client,
    target_url: &str,
    referer: &str,
    payload: &Value,
    cookies: &[PortalCookie],
    cfg_path_override: Option<&std::path::Path>,
) -> Option<BuyTransportOutput> {
    use std::sync::{Mutex, OnceLock};
    static DEAD_BRIDGE_CACHE: OnceLock<Mutex<Option<(String, Option<u32>, Instant)>>> =
        OnceLock::new();
    static BRIDGE_CFG_CACHE: OnceLock<Mutex<Option<(Instant, ChromiumBridgeConfig)>>> =
        OnceLock::new();

    if std::env::var("LEADBRIDGE_DISABLE_CHROMIUM_BRIDGE").as_deref() == Ok("1") {
        return None;
    }
    if !target_url.starts_with("https://") && cfg_path_override.is_none() {
        return None;
    }
    let cfg: ChromiumBridgeConfig = if cfg_path_override.is_none() {
        let cached = BRIDGE_CFG_CACHE
            .get_or_init(|| Mutex::new(None))
            .lock()
            .ok()
            .and_then(|g| {
                g.as_ref()
                    .filter(|(ts, _)| ts.elapsed() < Duration::from_secs(5))
                    .map(|(_, c)| c.clone())
            });
        if let Some(c) = cached {
            c
        } else {
            let cfg_path = resolve_chromium_bridge_path()?;
            let raw = tokio::fs::read_to_string(&cfg_path).await.ok()?;
            let parsed_cfg: ChromiumBridgeConfig = serde_json::from_str(&raw).ok()?;
            if let Ok(mut g) = BRIDGE_CFG_CACHE.get_or_init(|| Mutex::new(None)).lock() {
                *g = Some((Instant::now(), parsed_cfg.clone()));
            }
            parsed_cfg
        }
    } else {
        let cfg_path = cfg_path_override?.to_path_buf();
        let raw = tokio::fs::read_to_string(&cfg_path).await.ok()?;
        serde_json::from_str(&raw).ok()?
    };
    if cfg.url.trim().is_empty() || cfg.token.trim().is_empty() {
        return None;
    }

    if cfg_path_override.is_none() {
        if let Ok(guard) = DEAD_BRIDGE_CACHE.get_or_init(|| Mutex::new(None)).lock() {
            if let Some((dead_url, dead_pid, failed_at)) = guard.as_ref() {
                if dead_url == &cfg.url
                    && *dead_pid == cfg.pid
                    && failed_at.elapsed() < Duration::from_secs(15)
                {
                    return None;
                }
            }
        }
    }

    let req_body = ChromiumBridgeRequest {
        url: target_url,
        referer,
        payload,
        cookies,
    };
    let send_res = tokio::time::timeout(
        Duration::from_millis(2400),
        client
            .post(&cfg.url)
            .timeout(Duration::from_millis(2300))
            .header("Authorization", format!("Bearer {}", cfg.token))
            .header("Content-Type", "application/json")
            .json(&req_body)
            .send(),
    )
    .await;

    let resp = match send_res {
        Ok(Ok(r)) => r,
        Ok(Err(_)) | Err(_) => {
            if cfg_path_override.is_none() {
                if let Ok(mut g) = BRIDGE_CFG_CACHE.get_or_init(|| Mutex::new(None)).lock() {
                    *g = None;
                }
                if let Ok(mut guard) = DEAD_BRIDGE_CACHE.get_or_init(|| Mutex::new(None)).lock() {
                    *guard = Some((cfg.url, cfg.pid, Instant::now()));
                }
            }
            return None;
        }
    };
    if !resp.status().is_success() {
        tracing::warn!(
            bridge_url = %cfg.url,
            bridge_pid = ?cfg.pid,
            bridge_http_status = resp.status().as_u16(),
            "Chromium WebView2 bridge returned non-2xx control status; falling back to HTTP/2"
        );
        return None;
    }
    let parsed: ChromiumBridgeResponse = resp.json().await.ok()?;
    let trimmed_body = parsed.body.trim_start();
    if parsed.redirected
        || (parsed.status == 200
            && (trimmed_body.starts_with('<') || trimmed_body.contains("<title>Sell on IndiaMART")))
    {
        tracing::warn!(
            bridge_url = %cfg.url,
            final_url = %parsed.final_url,
            redirected = parsed.redirected,
            "Chromium WebView2 bridge returned redirected HTML instead of JSON; falling back to HTTP/2"
        );
        return None;
    }
    Some(BuyTransportOutput {
        status: parsed.status,
        http_version: "chromium-webview2".into(),
        transport: "chromium_webview2",
        headers_summary: parsed.headers,
        body: parsed.body,
    })
}

fn collect_diagnostic_headers(headers: &reqwest::header::HeaderMap) -> Vec<(String, String)> {
    let mut out = Vec::new();
    for key in [
        "via",
        "webhost",
        "date",
        "retry-after",
        "content-type",
        "content-encoding",
        "x-powered-by",
    ] {
        if let Some(v) = headers.get(key).and_then(|hv| hv.to_str().ok()) {
            out.push((key.to_string(), v.to_string()));
        }
    }
    let set_cookie_names: Vec<String> = headers
        .get_all(reqwest::header::SET_COOKIE)
        .iter()
        .filter_map(|hv| hv.to_str().ok())
        .filter_map(|s| s.split('=').next())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    if !set_cookie_names.is_empty() {
        out.push(("set-cookie-names".into(), set_cookie_names.join(",")));
    }
    out
}

fn resolve_diag_log_path() -> PathBuf {
    if let Ok(explicit) = std::env::var("LEADBRIDGE_BUY_DIAG_LOG") {
        if !explicit.trim().is_empty() {
            return PathBuf::from(explicit.trim());
        }
    }
    let cwd_data = PathBuf::from(".data");
    if cwd_data.is_dir() {
        return cwd_data.join("buy-diagnostics.jsonl");
    }
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        if !local.trim().is_empty() {
            return PathBuf::from(local).join("LeadBridge").join("buy-diagnostics.jsonl");
        }
    }
    std::env::temp_dir().join("leadbridge-buy-diagnostics.jsonl")
}

fn record_buy_diagnostic(
    ofr_id: &str,
    attempt: usize,
    out: &BuyTransportOutput,
    parsed: &BuyExecutionResult,
) {
    let diag_path = resolve_diag_log_path();
    if let Some(parent) = diag_path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let body_clipped: String = out.body.chars().take(4096).collect();
    let entry = json!({
        "ts": chrono::Utc::now().to_rfc3339(),
        "ofr_id": ofr_id,
        "attempt": attempt,
        "transport": out.transport,
        "http_version": out.http_version,
        "http_status": out.status,
        "outcome": parsed.status_label,
        "reason": parsed.reason,
        "net_ms": parsed.net_ms,
        "headers": out.headers_summary,
        "body": body_clipped,
    });
    if let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&diag_path)
    {
        let _ = writeln!(file, "{}", entry);
    }
}

/// Executes a dry-run simulation or live `contactBuyNow` request from the user's host IP.
pub async fn execute_contact_buy_now(
    client: &reqwest::Client,
    glid: &str,
    lead: &IndiaMartLead,
    cookies: &[PortalCookie],
    kw: Option<&str>,
    count: u32,
    safe_dry_run_env: bool,
    live_buy_enabled: bool,
    frame_dry_run: bool,
) -> BuyExecutionResult {
    execute_contact_buy_now_at(
        client,
        INDIAMART_BUY_URL,
        glid,
        lead,
        cookies,
        kw,
        count,
        safe_dry_run_env,
        live_buy_enabled,
        frame_dry_run,
    )
    .await
}

/// Executes `contactBuyNow` against a target endpoint URL using bounded `Flag=99` retries.
#[allow(clippy::too_many_arguments)]
pub async fn execute_contact_buy_now_at(
    client: &reqwest::Client,
    target_url: &str,
    glid: &str,
    lead: &IndiaMartLead,
    cookies: &[PortalCookie],
    kw: Option<&str>,
    count: u32,
    safe_dry_run_env: bool,
    live_buy_enabled: bool,
    frame_dry_run: bool,
) -> BuyExecutionResult {
    execute_contact_buy_now_with_retry_delays(
        client,
        target_url,
        glid,
        lead,
        cookies,
        kw,
        count,
        safe_dry_run_env,
        live_buy_enabled,
        frame_dry_run,
        &FLAG99_RETRY_DELAYS,
        None,
        std::env::var("LEADBRIDGE_PREFER_CHROMIUM_BRIDGE").as_deref() == Ok("1")
            || is_reqwest_temporarily_blocked(),
    )
    .await
}

/// Executes `contactBuyNow` against `target_url` with direct HTTP/2 as the primary fast path,
/// instant fallback to the pre-warmed WebView2 bridge on WAF/HTML/403/429/transport errors,
/// and bounded backoff retries on transient `Flag=99` responses.
#[allow(clippy::too_many_arguments)]
async fn execute_contact_buy_now_with_retry_delays(
    client: &reqwest::Client,
    target_url: &str,
    glid: &str,
    lead: &IndiaMartLead,
    cookies: &[PortalCookie],
    kw: Option<&str>,
    count: u32,
    safe_dry_run_env: bool,
    live_buy_enabled: bool,
    frame_dry_run: bool,
    retry_delays: &[Duration],
    bridge_cfg_override: Option<&std::path::Path>,
    initial_prefer_bridge: bool,
) -> BuyExecutionResult {
    // Double safety guard: live buy requires SAFE_DRY_RUN=0 AND explicit live_buy_enabled AND !frame_dry_run
    if safe_dry_run_env || !live_buy_enabled || frame_dry_run {
        return BuyExecutionResult {
            outcome: EventOutcome::DryRun,
            status_label: "dry_run".into(),
            reason: Some("SAFE_DRY_RUN active; skipped live contactBuyNow".into()),
            net_ms: 0,
            buyer: None,
        };
    }

    let cookie_header = build_buy_cookie_header(cookies);
    if cookie_header.is_empty() {
        return BuyExecutionResult {
            outcome: EventOutcome::SessionExpired,
            status_label: "session_expired".into(),
            reason: Some("missing IndiaMART session cookies".into()),
            net_ms: 0,
            buyer: None,
        };
    }

    let referer = resolve_pref_url(lead);
    let total_started = Instant::now();
    let max_attempts = retry_delays.len() + 1;
    let mut transient_net_retries = 0usize;
    let mut prefer_bridge = initial_prefer_bridge;

    for attempt in 0..max_attempts {
        let payload = build_buy_json_payload(glid, lead, kw, count);
        let transport_out = if prefer_bridge {
            if let Some(via_bridge) = try_chromium_bridge_post(
                client,
                target_url,
                &referer,
                &payload,
                cookies,
                bridge_cfg_override,
            )
            .await
            {
                Ok(via_bridge)
            } else {
                try_direct_reqwest_post(client, target_url, &referer, &cookie_header, &payload).await
            }
        } else {
            match try_direct_reqwest_post(client, target_url, &referer, &cookie_header, &payload).await {
                Ok(out) if is_waf_or_html_block(out.status, &out.body) => {
                    if bridge_cfg_override.is_none() {
                        trip_reqwest_block(Duration::from_secs(300));
                    }
                    tracing::warn!(
                        ofr_id = %lead.ETO_OFR_ID,
                        http_status = out.status,
                        transport = out.transport,
                        body_preview = %compact_preview(&out.body, 256),
                        "Direct HTTP/2 hit WAF/HTML/status block; falling back immediately to WebView2 bridge"
                    );
                    if let Some(via_bridge) = try_chromium_bridge_post(
                        client,
                        target_url,
                        &referer,
                        &payload,
                        cookies,
                        bridge_cfg_override,
                    )
                    .await
                    {
                        Ok(via_bridge)
                    } else {
                        Ok(out)
                    }
                }
                Ok(out) => Ok(out),
                Err(err) => {
                    tracing::warn!(
                        ofr_id = %lead.ETO_OFR_ID,
                        error = %err,
                        "Direct HTTP/2 request failed; attempting immediate WebView2 bridge fallback"
                    );
                    if let Some(via_bridge) = try_chromium_bridge_post(
                        client,
                        target_url,
                        &referer,
                        &payload,
                        cookies,
                        bridge_cfg_override,
                    )
                    .await
                    {
                        Ok(via_bridge)
                    } else {
                        Err(err)
                    }
                }
            }
        };

        let net_ms = total_started.elapsed().as_millis() as u64;
        match transport_out {
            Ok(out) => {
                let mut parsed = parse_buy_response(out.status, &out.body, net_ms);

                if attempt < retry_delays.len() && is_flag99_retryable(out.status, &out.body, &parsed) {
                    let delay = retry_delays[attempt];
                    record_buy_diagnostic(&lead.ETO_OFR_ID, attempt + 1, &out, &parsed);
                    if out.transport == "reqwest_http2" {
                        // Retry Flag=99 via real Chromium WebView2 TLS fingerprint when available.
                        prefer_bridge = true;
                    }
                    tracing::warn!(
                        ofr_id = %lead.ETO_OFR_ID,
                        attempt = attempt + 1,
                        delay_ms = delay.as_millis() as u64,
                        transport = out.transport,
                        http_version = %out.http_version,
                        headers = ?out.headers_summary,
                        body_preview = %compact_preview(&out.body, 512),
                        "IndiaMART contactBuyNow returned Flag=99; retrying after backoff"
                    );
                    tokio::time::sleep(delay).await;
                    continue;
                }

                parsed.net_ms = total_started.elapsed().as_millis() as u64;
                if matches!(parsed.outcome, EventOutcome::Bought) {
                    tracing::info!(
                        ofr_id = %lead.ETO_OFR_ID,
                        attempts = attempt + 1,
                        net_ms = parsed.net_ms,
                        transport = out.transport,
                        http_version = %out.http_version,
                        "IndiaMART contactBuyNow purchase completed"
                    );
                } else if !matches!(parsed.outcome, EventOutcome::DryRun) {
                    record_buy_diagnostic(&lead.ETO_OFR_ID, attempt + 1, &out, &parsed);
                    tracing::warn!(
                        ofr_id = %lead.ETO_OFR_ID,
                        attempts = attempt + 1,
                        http_status = out.status,
                        transport = out.transport,
                        http_version = %out.http_version,
                        headers = ?out.headers_summary,
                        outcome = ?parsed.outcome,
                        reason = ?parsed.reason,
                        body_preview = %compact_preview(&out.body, 512),
                        "IndiaMART contactBuyNow did not complete purchase"
                    );
                }
                return parsed;
            }
            Err(err) => {
                if attempt < retry_delays.len()
                    && transient_net_retries < 1
                    && (err.is_timeout() || err.is_connect())
                {
                    transient_net_retries += 1;
                    let delay = retry_delays[attempt];
                    tracing::warn!(
                        ofr_id = %lead.ETO_OFR_ID,
                        attempt = attempt + 1,
                        delay_ms = delay.as_millis() as u64,
                        error = %err,
                        "Transient IndiaMART network error; retrying once"
                    );
                    tokio::time::sleep(delay).await;
                    continue;
                }
                return BuyExecutionResult {
                    outcome: EventOutcome::Failed,
                    status_label: "failed".into(),
                    reason: Some(format!("network error: {err}")),
                    net_ms,
                    buyer: None,
                };
            }
        }
    }

    unreachable!("loop always returns on last attempt")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn sample_buy_lead(country: &str, iso: &str) -> IndiaMartLead {
        let mut extra = HashMap::new();
        extra.insert("FK_GL_COUNTRY_ISO".into(), Value::String(iso.into()));
        extra.insert("IS_NI_AVAIL".into(), json!(1));
        IndiaMartLead {
            ETO_OFR_ID: "155603097875".into(),
            ETO_OFR_TITLE: "Somazac HGH".into(),
            ETO_OFR_DESC: "".into(),
            ETO_OFR_GLCAT_MCAT_NAME: "Human Growth Hormone Injection".into(),
            FK_GLCAT_MCAT_ID: "180204".into(),
            ETO_OFR_ADDITIONAL_DETAILS: Value::Null,
            ETO_OFR_BUYER_IS_MOB_VERF: json!(1),
            ETO_OFR_EMAIL_VERIFIED: json!(0),
            BY_LEAD_TYPE: "1".into(),
            is_whatsapp_active: json!(1),
            GLUSR_COUNTRY: country.into(),
            BLDATETIME: "0 sec".into(),
            BUYER_AGE_MONTHS: None,
            PAYMENT_METHOD: None,
            IS_CATALOG_VIEW: None,
            ORDER_VALUE_FLAG: None,
            IS_BULK_ORDER: None,
            GRID_PARAMETERS: Some("29#1 1#5#A#0".into()),
            GRID_LEAD_POS: None,
            PREF: None,
            extra,
        }
    }

    #[test]
    fn builds_live_indiamart_json_and_form_payloads() {
        let foreign = sample_buy_lead("USA", "US");
        let body = build_buy_json_payload("12877582", &foreign, Some("hgh"), 1);
        assert_eq!(body.get("glusrId"), Some(&json!("12877582")));
        assert_eq!(body.get("ofrid"), Some(&json!("155603097875")));
        assert_eq!(body.get("purchasemod"), Some(&json!("WEB")));
        assert_eq!(body.get("tsearch_text"), Some(&json!("export_leads_recent")));
        assert_eq!(body.get("landingPage"), Some(&json!("Export")));
        assert_eq!(
            body.get("bl_page_location"),
            Some(&json!("page=recent#city=#mcatid=#locpref=3"))
        );
        assert_eq!(body.get("serial"), Some(&json!(1)));
        assert_eq!(body.get("responseTextArea"), Some(&json!(0)));
        assert_eq!(
            body.get("pref"),
            Some(&json!("https://seller.indiamart.com/bltxn/?pref=foreign"))
        );
        assert_eq!(body.get("NIClick"), Some(&json!(1)));

        let mut custom = foreign.clone();
        custom
            .extra
            .insert("tsearch_text".into(), json!("export_leads_relevant"));
        custom
            .extra
            .insert("bl_page_location".into(), json!("page=relevant#city=#mcatid=#locpref=3"));
        custom.extra.insert("landingPage".into(), json!("Relevant"));
        let overridden = build_buy_json_payload("12877582", &custom, Some("hgh"), 2);
        assert_eq!(
            overridden.get("tsearch_text"),
            Some(&json!("export_leads_relevant"))
        );
        assert_eq!(
            overridden.get("bl_page_location"),
            Some(&json!("page=relevant#city=#mcatid=#locpref=3"))
        );
        assert_eq!(overridden.get("landingPage"), Some(&json!("Relevant")));
        assert_eq!(overridden.get("count"), Some(&json!(2)));

        let form = build_buy_payload("12877582", &foreign, Some("hgh"), 1);
        assert!(form.iter().any(|(k, v)| *k == "purchasemod" && v == "WEB"));
        assert!(form.iter().any(|(k, v)| *k == "serial" && v == "1"));
        assert!(form.iter().any(|(k, v)| *k == "responseTextArea" && v == "0"));
        assert!(!form.iter().any(|(k, _)| *k == "serialresponseTextArea"));
    }

    #[test]
    fn parses_indiamart_buy_responses() {
        let ok_body = r#"{
          "SuccessFlag": 1,
          "Data": [{
            "GLUSR_USR_MOBILE_COUNTRY": "+91",
            "GLUSR_USR_PH_MOBILE": "9876543210",
            "GLUSR_NAME": "Asha Industries",
            "GLUSR_USR_EMAIL": "buyer@example.com",
            "FK_GLUSR_USR_ID": "554433",
            "product": "Hydraulic Pump",
            "glid": "554433"
          }]
        }"#;
        let ok = parse_buy_response(200, ok_body, 142);
        assert_eq!(ok.outcome, EventOutcome::Bought);
        assert_eq!(ok.net_ms, 142);
        assert_eq!(
            ok.buyer.as_ref().and_then(|b| b.GLUSR_NAME.as_deref()),
            Some("Asha Industries")
        );

        let flag_ok_with_marker =
            r#"{"Flag":1,"Status":"Success","Data":{"GLUSR_NAME":"Leo","GLUSR_USR_PH_MOBILE":"7940551296"}}#99#1"#;
        assert_eq!(
            parse_buy_response(200, flag_ok_with_marker, 88).outcome,
            EventOutcome::Bought
        );

        let flag2 = parse_buy_response(
            200,
            r#"{"Flag":2,"Status":"Sorry, this BuyLead has been sold out"}"#,
            110,
        );
        assert_eq!(flag2.outcome, EventOutcome::AlreadyPurchased);
        assert_eq!(
            flag2.reason.as_deref(),
            Some("Sorry, this BuyLead has been sold out")
        );

        let flag4 = parse_buy_response(
            200,
            r#"{"Flag":4,"Status":"Maximum daily BuyLead limit reached"}"#,
            95,
        );
        assert_eq!(flag4.outcome, EventOutcome::Failed);
        assert_eq!(
            flag4.reason.as_deref(),
            Some("Maximum daily BuyLead limit reached (Flag=4)")
        );

        let flag3 = parse_buy_response(200, r#"{"Flag":3,"Status":"No credits left"}"#, 90);
        assert_eq!(flag3.outcome, EventOutcome::InsufficientBalance);
        assert_eq!(
            flag3.reason.as_deref(),
            Some("No credits left (Flag=3, insufficient balance)")
        );

        let app_auth =
            parse_buy_response(200, r#"{"Status":"FAILURE","APP_AUTH_FAILURE_CODE":402}"#, 70);
        assert_eq!(app_auth.outcome, EventOutcome::SessionExpired);

        assert_eq!(parse_buy_response(200, "zero", 40).outcome, EventOutcome::Failed);
        assert_eq!(
            parse_buy_response(200, "402", 40).outcome,
            EventOutcome::SessionExpired
        );

        assert_eq!(
            parse_buy_response(200, r#"{"Code":"CODE429"}"#, 10).outcome,
            EventOutcome::RateLimited
        );
        assert_eq!(
            parse_buy_response(200, r#"{"Code":"APP_AUTH_FAILURE_CODE402"}"#, 10).outcome,
            EventOutcome::SessionExpired
        );
        assert_eq!(
            parse_buy_response(403, "Forbidden", 10).outcome,
            EventOutcome::Blocked403
        );
        assert_eq!(
            parse_buy_response(200, r#"{"Message":"insufficient_balance"}"#, 10).outcome,
            EventOutcome::InsufficientBalance
        );
    }

    #[tokio::test]
    async fn retries_flag99_and_forwards_chrome_fetch_headers() {
        use std::sync::{
            atomic::{AtomicUsize, Ordering},
            Arc, Mutex,
        };
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let calls = Arc::new(AtomicUsize::new(0));
        let seen_headers = Arc::new(Mutex::new(Vec::<String>::new()));

        let calls_srv = Arc::clone(&calls);
        let hdrs_srv = Arc::clone(&seen_headers);
        let srv = tokio::spawn(async move {
            for _ in 0..4 {
                let Ok((mut sock, _)) = listener.accept().await else {
                    break;
                };
                let idx = calls_srv.fetch_add(1, Ordering::SeqCst);
                let mut buf = vec![0u8; 8192];
                let n = sock.read(&mut buf).await.unwrap_or(0);
                let req_text = String::from_utf8_lossy(&buf[..n]).to_string();
                hdrs_srv.lock().unwrap().push(req_text);

                let body = match idx {
                    0 | 1 => r#"{"Flag":99,"Status":"Please retry after some time."}"#,
                    2 => r#"{"Flag":1,"Status":"Success","Data":{"GLUSR_NAME":"Asha"}}"#,
                    _ => r#"{"Flag":4,"Status":"Daily limit reached"}"#,
                };
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = sock.write_all(resp.as_bytes()).await;
                let _ = sock.shutdown().await;
            }
        });

        let client = reqwest::Client::new();
        let url = format!("http://{}/blreact/contactBuyNow", addr);
        let lead = sample_buy_lead("USA", "US");
        let cookies = vec![
            PortalCookie {
                name: "im_iss".into(),
                value: "t=jwt".into(),
                domain: ".indiamart.com".into(),
                path: "/".into(),
                http_only: true,
                secure: true,
            },
            PortalCookie {
                name: "userDet".into(),
                value: "glid=12877582|service_ids=271".into(),
                domain: ".indiamart.com".into(),
                path: "/".into(),
                http_only: false,
                secure: true,
            },
        ];
        let delays = [Duration::from_millis(5), Duration::from_millis(5)];

        let res1 = execute_contact_buy_now_with_retry_delays(
            &client,
            &url,
            "12877582",
            &lead,
            &cookies,
            Some("hgh"),
            1,
            false,
            true,
            false,
            &delays,
            None,
            false,
        )
        .await;
        assert_eq!(res1.outcome, EventOutcome::Bought);
        assert_eq!(calls.load(Ordering::SeqCst), 3);

        // Terminal non-99 failure must NOT retry
        let res2 = execute_contact_buy_now_with_retry_delays(
            &client,
            &url,
            "12877582",
            &lead,
            &cookies,
            Some("hgh"),
            1,
            false,
            true,
            false,
            &delays,
            None,
            false,
        )
        .await;
        assert_eq!(res2.outcome, EventOutcome::Failed);
        assert_eq!(res2.reason.as_deref(), Some("Daily limit reached (Flag=4)"));
        assert_eq!(calls.load(Ordering::SeqCst), 4);

        let recorded = seen_headers.lock().unwrap();
        let req0_lc = recorded[0].to_ascii_lowercase();
        assert!(req0_lc.contains("sec-fetch-site: same-origin"));
        assert!(req0_lc.contains("sec-fetch-mode: cors"));
        assert!(req0_lc.contains("sec-fetch-dest: empty"));
        assert!(req0_lc.contains("accept-language: en-us,en;q=0.9"));
        assert!(req0_lc.contains("userdet=glid=12877582|service_ids=271"));
        assert!(req0_lc.contains("bl_tab_visibility=visible"));
        srv.abort();
    }

    #[tokio::test]
    async fn routes_via_chromium_bridge_when_descriptor_is_configured() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let srv = tokio::spawn(async move {
            let Ok((mut sock, _)) = listener.accept().await else {
                return;
            };
            let mut raw = Vec::new();
            let mut tmp = [0u8; 4096];
            loop {
                let n = sock.read(&mut tmp).await.unwrap_or(0);
                if n == 0 {
                    break;
                }
                raw.extend_from_slice(&tmp[..n]);
                let text_so_far = String::from_utf8_lossy(&raw);
                if text_so_far.contains("\"ofrid\":\"155603097875\"") {
                    break;
                }
            }
            let req = String::from_utf8_lossy(&raw).to_string();
            assert!(req.to_ascii_lowercase().contains("authorization: bearer test-secret"));
            assert!(req.contains("\"ofrid\":\"155603097875\""));
            let body = serde_json::json!({
                "status": 200,
                "headers": [["webhost", "seller-india-instance-bl-1c-1"]],
                "body": r#"{"Flag":1,"Status":"Success","Data":{"GLUSR_NAME":"Bridge Buyer"}}"#
            })
            .to_string();
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = sock.write_all(resp.as_bytes()).await;
            let _ = sock.shutdown().await;
        });

        let dir = tempfile::tempdir().unwrap();
        let cfg_path = dir.path().join("chromium-bridge.json");
        std::fs::write(
            &cfg_path,
            serde_json::json!({
                "url": format!("http://{}/contact-buy-now", addr),
                "token": "test-secret"
            })
            .to_string(),
        )
        .unwrap();

        let client = reqwest::Client::new();
        let lead = sample_buy_lead("USA", "US");
        let cookies = vec![PortalCookie {
            name: "im_iss".into(),
            value: "t=jwt".into(),
            domain: ".indiamart.com".into(),
            path: "/".into(),
            http_only: true,
            secure: true,
        }];
        let res = execute_contact_buy_now_with_retry_delays(
            &client,
            "http://127.0.0.1:9/unused-direct",
            "12877582",
            &lead,
            &cookies,
            Some("hgh"),
            1,
            false,
            true,
            false,
            &[],
            Some(&cfg_path),
            true,
        )
        .await;

        assert_eq!(res.outcome, EventOutcome::Bought);
        assert_eq!(
            res.buyer.as_ref().and_then(|b| b.GLUSR_NAME.as_deref()),
            Some("Bridge Buyer")
        );
        srv.abort();
    }

    #[tokio::test]
    async fn routes_via_direct_http2_first_and_falls_back_to_bridge_on_html_block() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let direct_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let direct_addr = direct_listener.local_addr().unwrap();
        let direct_srv = tokio::spawn(async move {
            let Ok((mut sock, _)) = direct_listener.accept().await else {
                return;
            };
            let mut tmp = [0u8; 4096];
            let _ = sock.read(&mut tmp).await;
            let body = "<!DOCTYPE html><html><title>Sell on IndiaMART</title></html>";
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = sock.write_all(resp.as_bytes()).await;
            let _ = sock.shutdown().await;
        });

        let bridge_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let bridge_addr = bridge_listener.local_addr().unwrap();
        let bridge_srv = tokio::spawn(async move {
            let Ok((mut sock, _)) = bridge_listener.accept().await else {
                return;
            };
            let mut tmp = [0u8; 4096];
            let _ = sock.read(&mut tmp).await;
            let body = serde_json::json!({
                "status": 200,
                "headers": [["webhost", "seller-india-instance-bl-1a"]],
                "body": r#"{"Flag":1,"Status":"Success","Data":{"GLUSR_NAME":"Bridge Fallback Buyer"}}"#
            })
            .to_string();
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = sock.write_all(resp.as_bytes()).await;
            let _ = sock.shutdown().await;
        });

        let dir = tempfile::tempdir().unwrap();
        let cfg_path = dir.path().join("chromium-bridge.json");
        std::fs::write(
            &cfg_path,
            serde_json::json!({
                "url": format!("http://{}/contact-buy-now", bridge_addr),
                "token": "test-secret"
            })
            .to_string(),
        )
        .unwrap();

        let client = reqwest::Client::new();
        let lead = sample_buy_lead("USA", "US");
        let cookies = vec![PortalCookie {
            name: "im_iss".into(),
            value: "t=jwt".into(),
            domain: ".indiamart.com".into(),
            path: "/".into(),
            http_only: true,
            secure: true,
        }];
        let res = execute_contact_buy_now_with_retry_delays(
            &client,
            &format!("http://{}/blreact/contactBuyNow", direct_addr),
            "12877582",
            &lead,
            &cookies,
            Some("hgh"),
            1,
            false,
            true,
            false,
            &[],
            Some(&cfg_path),
            false,
        )
        .await;

        assert_eq!(res.outcome, EventOutcome::Bought);
        assert_eq!(
            res.buyer.as_ref().and_then(|b| b.GLUSR_NAME.as_deref()),
            Some("Bridge Fallback Buyer")
        );
        direct_srv.abort();
        bridge_srv.abort();
    }

    #[tokio::test]
    async fn direct_http2_skips_bridge_when_healthy() {
        use std::sync::atomic::{AtomicBool, Ordering};
        use std::sync::Arc;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let direct_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let direct_addr = direct_listener.local_addr().unwrap();
        let direct_srv = tokio::spawn(async move {
            let Ok((mut sock, _)) = direct_listener.accept().await else {
                return;
            };
            let mut tmp = [0u8; 4096];
            let _ = sock.read(&mut tmp).await;
            let body = r#"{"Flag":1,"Status":"Success","Data":{"GLUSR_NAME":"Fast H2 Buyer"}}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = sock.write_all(resp.as_bytes()).await;
            let _ = sock.shutdown().await;
        });

        let bridge_hit = Arc::new(AtomicBool::new(false));
        let bridge_hit_srv = Arc::clone(&bridge_hit);
        let bridge_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let bridge_addr = bridge_listener.local_addr().unwrap();
        let bridge_srv = tokio::spawn(async move {
            if let Ok((_sock, _)) = bridge_listener.accept().await {
                bridge_hit_srv.store(true, Ordering::SeqCst);
            }
        });

        let dir = tempfile::tempdir().unwrap();
        let cfg_path = dir.path().join("chromium-bridge.json");
        std::fs::write(
            &cfg_path,
            serde_json::json!({
                "url": format!("http://{}/contact-buy-now", bridge_addr),
                "token": "test-secret"
            })
            .to_string(),
        )
        .unwrap();

        let client = reqwest::Client::new();
        let lead = sample_buy_lead("USA", "US");
        let cookies = vec![PortalCookie {
            name: "im_iss".into(),
            value: "t=jwt".into(),
            domain: ".indiamart.com".into(),
            path: "/".into(),
            http_only: true,
            secure: true,
        }];
        let res = execute_contact_buy_now_with_retry_delays(
            &client,
            &format!("http://{}/blreact/contactBuyNow", direct_addr),
            "12877582",
            &lead,
            &cookies,
            Some("hgh"),
            1,
            false,
            true,
            false,
            &[],
            Some(&cfg_path),
            false,
        )
        .await;

        assert_eq!(res.outcome, EventOutcome::Bought);
        assert_eq!(
            res.buyer.as_ref().and_then(|b| b.GLUSR_NAME.as_deref()),
            Some("Fast H2 Buyer")
        );
        assert!(!bridge_hit.load(Ordering::SeqCst));
        direct_srv.abort();
        bridge_srv.abort();
    }

    #[tokio::test]
    async fn falls_back_to_reqwest_when_chromium_bridge_returns_redirected_html() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio::net::TcpListener;

        let bridge_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let bridge_addr = bridge_listener.local_addr().unwrap();
        let bridge_srv = tokio::spawn(async move {
            let Ok((mut sock, _)) = bridge_listener.accept().await else {
                return;
            };
            let mut tmp = [0u8; 4096];
            let _ = sock.read(&mut tmp).await;
            let body = serde_json::json!({
                "status": 200,
                "redirected": true,
                "final_url": "https://seller.indiamart.com/",
                "headers": [["content-type", "text/html; charset=utf-8"]],
                "body": "<!DOCTYPE html><html><title>Sell on IndiaMART</title></html>"
            })
            .to_string();
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = sock.write_all(resp.as_bytes()).await;
            let _ = sock.shutdown().await;
        });

        let fallback_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let fallback_addr = fallback_listener.local_addr().unwrap();
        let fallback_srv = tokio::spawn(async move {
            let Ok((mut sock, _)) = fallback_listener.accept().await else {
                return;
            };
            let mut tmp = [0u8; 4096];
            let _ = sock.read(&mut tmp).await;
            let body = r#"{"Flag":1,"Status":"Success","Data":{"GLUSR_NAME":"Fallback Buyer"}}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = sock.write_all(resp.as_bytes()).await;
            let _ = sock.shutdown().await;
        });

        let dir = tempfile::tempdir().unwrap();
        let cfg_path = dir.path().join("chromium-bridge.json");
        std::fs::write(
            &cfg_path,
            serde_json::json!({
                "url": format!("http://{}/contact-buy-now", bridge_addr),
                "token": "test-secret"
            })
            .to_string(),
        )
        .unwrap();

        let client = reqwest::Client::new();
        let lead = sample_buy_lead("USA", "US");
        let cookies = vec![PortalCookie {
            name: "im_iss".into(),
            value: "t=jwt".into(),
            domain: ".indiamart.com".into(),
            path: "/".into(),
            http_only: true,
            secure: true,
        }];
        let fallback_url = format!("http://{}/blreact/contactBuyNow", fallback_addr);
        let res = execute_contact_buy_now_with_retry_delays(
            &client,
            &fallback_url,
            "12877582",
            &lead,
            &cookies,
            Some("hgh"),
            1,
            false,
            true,
            false,
            &[],
            Some(&cfg_path),
            true,
        )
        .await;

        assert_eq!(res.outcome, EventOutcome::Bought);
        assert_eq!(
            res.buyer.as_ref().and_then(|b| b.GLUSR_NAME.as_deref()),
            Some("Fallback Buyer")
        );
        bridge_srv.abort();
        fallback_srv.abort();
    }
}
