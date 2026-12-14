//! Isolated WebView2 IndiaMART seller login & cookie extraction (`indiamart_relogin`).

use crate::net::{execute_native_request, NativeHttpRequest};
use base64::Engine;
use leadbridge_tunnel_proto::PortalCookie;
use serde::Serialize;
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::time::Duration;
use tauri::{AppHandle, Manager, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

const INDIAMART_LOGIN_LABEL: &str = "indiamart-login";
const INDIAMART_BLANK_URL: &str = "about:blank";
const INDIAMART_HOME_URL: &str = "https://seller.indiamart.com/";
const INDIAMART_BL_URL: &str = "https://seller.indiamart.com/bltxn/?pref=foreign";
const INDIAMART_ROOT_URL: &str = "https://indiamart.com/";
const INDIAMART_LOGIN_ORIGIN_URL: &str = "https://login.indiamart.com/";

#[derive(Debug, Clone, Serialize)]
pub struct ReloginResult {
    pub cancelled: bool,
    pub verified: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub glid: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub account_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub owner_name: Option<String>,
}

fn yield_thread() {
    #[cfg(windows)]
    unsafe {
        let _ = windows::Win32::System::Threading::SwitchToThread();
    }
}

fn has_required_indiamart_cookies(cookies: &[PortalCookie]) -> bool {
    let has_im_iss = cookies
        .iter()
        .any(|c| c.name == "im_iss" && !c.value.trim().is_empty());
    let has_glid = cookies.iter().any(|c| {
        if c.name != "userDet" && c.name != "ImeshVisitor" {
            return false;
        }
        let lc = c.value.to_ascii_lowercase();
        lc.contains("glid=") || lc.contains("glid%3d")
    });
    has_im_iss && has_glid
}

fn has_user_det_cookie(cookies: &[PortalCookie]) -> bool {
    cookies
        .iter()
        .any(|c| c.name == "userDet" && !c.value.trim().is_empty())
}

fn login_profile_dir(app: &AppHandle) -> Option<PathBuf> {
    app.path()
        .app_local_data_dir()
        .ok()
        .map(|d| d.join("indiamart-login-profile"))
}

fn dedup_portal_cookies(list: Vec<PortalCookie>) -> Vec<PortalCookie> {
    let mut map: BTreeMap<(String, String, String), PortalCookie> = BTreeMap::new();
    for c in list {
        let key = (
            c.name.clone(),
            c.domain.to_ascii_lowercase(),
            c.path.clone(),
        );
        map.insert(key, c);
    }
    map.into_values().collect()
}

fn collect_indiamart_cookies(window: &WebviewWindow, probe_urls: &[Url]) -> Vec<PortalCookie> {
    let mut collected = Vec::new();

    if let Ok(all) = window.cookies() {
        for c in all {
            let domain = c.domain().unwrap_or_default().to_ascii_lowercase();
            if domain.contains("indiamart.com") {
                collected.push(PortalCookie {
                    name: c.name().to_string(),
                    value: c.value().to_string(),
                    domain: c.domain().unwrap_or(".indiamart.com").to_string(),
                    path: c.path().unwrap_or("/").to_string(),
                    http_only: c.http_only().unwrap_or(false),
                    secure: c.secure().unwrap_or(true),
                });
            }
        }
    }

    for target_url in probe_urls {
        if let Ok(list) = window.cookies_for_url(target_url.clone()) {
            for c in list {
                collected.push(PortalCookie {
                    name: c.name().to_string(),
                    value: c.value().to_string(),
                    domain: c.domain().unwrap_or(".indiamart.com").to_string(),
                    path: c.path().unwrap_or("/").to_string(),
                    http_only: c.http_only().unwrap_or(false),
                    secure: c.secure().unwrap_or(true),
                });
            }
        }
    }

    dedup_portal_cookies(collected)
}

async fn clear_indiamart_session(
    app: &AppHandle,
    window: &WebviewWindow,
    probe_urls: &[Url],
) -> bool {
    if let Ok(blank) = INDIAMART_BLANK_URL.parse::<Url>() {
        let _ = window.navigate(blank);
    }

    let _ = window.clear_all_browsing_data();

    for attempt in 0..16 {
        if app.get_webview_window(INDIAMART_LOGIN_LABEL).is_none() {
            return false;
        }

        if let Ok(all) = window.cookies() {
            for c in all {
                let _ = window.delete_cookie(c);
            }
        }
        for u in probe_urls {
            if let Ok(list) = window.cookies_for_url(u.clone()) {
                for c in list {
                    let _ = window.delete_cookie(c);
                }
            }
        }

        let remaining = collect_indiamart_cookies(window, probe_urls);
        if !has_required_indiamart_cookies(&remaining) && attempt >= 1 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }

    true
}

pub async fn run_indiamart_relogin(app: AppHandle) -> Result<ReloginResult, String> {
    let blank_url: Url = INDIAMART_BLANK_URL
        .parse()
        .map_err(|e| format!("invalid blank URL: {e}"))?;
    let home_url: Url = INDIAMART_HOME_URL
        .parse()
        .map_err(|e| format!("invalid IndiaMART URL: {e}"))?;
    let bl_url: Url = INDIAMART_BL_URL.parse().unwrap();
    let probe_urls = vec![
        home_url.clone(),
        bl_url.clone(),
        INDIAMART_ROOT_URL.parse().unwrap(),
        INDIAMART_LOGIN_ORIGIN_URL.parse().unwrap(),
    ];

    let window = if let Some(existing) = app.get_webview_window(INDIAMART_LOGIN_LABEL) {
        let _ = existing.set_focus();
        existing
    } else {
        let mut builder =
            WebviewWindowBuilder::new(&app, INDIAMART_LOGIN_LABEL, WebviewUrl::External(blank_url))
                .title("Sign in to your IndiaMART seller account")
                .inner_size(1040.0, 760.0)
                .incognito(true)
                .center();
        if let Some(profile_dir) = login_profile_dir(&app) {
            let _ = std::fs::create_dir_all(&profile_dir);
            builder = builder.data_directory(profile_dir);
        }
        builder
            .build()
            .map_err(|e| format!("failed creating indiamart-login WebView2 window: {e}"))?
    };

    // Always start with a clean IndiaMART session so the user can sign in or switch accounts.
    crate::chromium_bridge::reset_bridge_session(&app, &[]).await;
    if !clear_indiamart_session(&app, &window, &probe_urls).await {
        return Ok(ReloginResult {
            cancelled: true,
            verified: false,
            code: Some("cancelled".into()),
            message: Some("Sign-in window closed by user".into()),
            glid: None,
            account_name: None,
            owner_name: None,
        });
    }

    let _ = window.navigate(home_url.clone());
    let _ = window.set_focus();

    let captured: Option<Vec<PortalCookie>>;
    loop {
        if app.get_webview_window(INDIAMART_LOGIN_LABEL).is_none() {
            return Ok(ReloginResult {
                cancelled: true,
                verified: false,
                code: Some("cancelled".into()),
                message: Some("Sign-in window closed by user".into()),
                glid: None,
                account_name: None,
                owner_name: None,
            });
        }

        let merged = collect_indiamart_cookies(&window, &probe_urls);
        if has_required_indiamart_cookies(&merged) {
            // Wait briefly for post-login async AJAX (`CreateCookieUserDet`) to populate `userDet`
            // alongside `im_iss` and `ImeshVisitor` before closing the WebView.
            let mut best = merged;
            for _ in 0..16 {
                tokio::time::sleep(Duration::from_millis(250)).await;
                if app.get_webview_window(INDIAMART_LOGIN_LABEL).is_none() {
                    break;
                }
                let settled = collect_indiamart_cookies(&window, &probe_urls);
                if has_required_indiamart_cookies(&settled) {
                    best = settled;
                    if has_user_det_cookie(&best) {
                        break;
                    }
                }
            }
            captured = Some(best);
            break;
        }

        yield_thread();
        tokio::time::sleep(Duration::from_millis(450)).await;
    }

    if let Some(win) = app.get_webview_window(INDIAMART_LOGIN_LABEL) {
        let _ = win.close();
    }

    let cookies = captured.unwrap_or_default();
    let body_json = serde_json::to_vec(&serde_json::json!({ "cookies": cookies }))
        .map_err(|e| format!("serialize cookies: {e}"))?;
    let body_b64 = base64::engine::general_purpose::STANDARD.encode(body_json);

    let mut last_result = ReloginResult {
        cancelled: false,
        verified: false,
        code: Some("verify_failed".into()),
        message: Some("Verification failed".into()),
        glid: None,
        account_name: None,
        owner_name: None,
    };

    for attempt in 0..3 {
        let resp = execute_native_request(NativeHttpRequest {
            method: "POST".into(),
            path: "/api/autopick/cookies".into(),
            headers: [(
                "Content-Type".to_string(),
                "application/json".to_string(),
            )]
            .into_iter()
            .collect(),
            body_b64: Some(body_b64.clone()),
            frontend_route: Some("/indiamart-connect".into()),
        })
        .await?;

        let raw = base64::engine::general_purpose::STANDARD
            .decode(&resp.body_b64)
            .unwrap_or_default();
        let val: serde_json::Value = serde_json::from_slice(&raw).unwrap_or_default();
        let code = val.get("code").and_then(|v| v.as_str()).map(String::from);
        let message = val.get("message").and_then(|v| v.as_str()).map(String::from);

        if (200..300).contains(&resp.status) && val.get("verified").and_then(|v| v.as_bool()) == Some(true) {
            crate::chromium_bridge::reset_bridge_session(&app, &cookies).await;
            return Ok(ReloginResult {
                cancelled: false,
                verified: true,
                code: None,
                message: Some("IndiaMART account verified and connected".into()),
                glid: val.get("glid").and_then(|v| v.as_str()).map(String::from),
                account_name: val.get("account_name").and_then(|v| v.as_str()).map(String::from),
                owner_name: val.get("owner_name").and_then(|v| v.as_str()).map(String::from),
            });
        }

        last_result = ReloginResult {
            cancelled: false,
            verified: false,
            code: code.clone(),
            message,
            glid: None,
            account_name: None,
            owner_name: None,
        };

        if code.as_deref() == Some("pending_verification") {
            return Ok(last_result);
        }
        if code.as_deref() == Some("verify_failed") && attempt < 2 {
            tokio::time::sleep(Duration::from_secs(2)).await;
            continue;
        }
        break;
    }

    Ok(last_result)
}

#[tauri::command]
pub async fn indiamart_relogin(app: AppHandle) -> Result<ReloginResult, String> {
    run_indiamart_relogin(app).await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deduplicates_portal_cookies_and_parses_about_blank() {
        assert!(INDIAMART_BLANK_URL.parse::<Url>().is_ok());
        let duped = vec![
            PortalCookie {
                name: "im_iss".into(),
                value: "token1".into(),
                domain: ".indiamart.com".into(),
                path: "/".into(),
                http_only: true,
                secure: true,
            },
            PortalCookie {
                name: "im_iss".into(),
                value: "token1".into(),
                domain: ".INDIAMART.com".into(),
                path: "/".into(),
                http_only: true,
                secure: true,
            },
            PortalCookie {
                name: "userDet".into(),
                value: "glid=12877582".into(),
                domain: ".indiamart.com".into(),
                path: "/".into(),
                http_only: false,
                secure: true,
            },
        ];
        let cleaned = dedup_portal_cookies(duped);
        assert_eq!(cleaned.len(), 2);
        assert!(has_required_indiamart_cookies(&cleaned));
        assert!(has_user_det_cookie(&cleaned));

        let without_user_det = vec![
            cleaned[0].clone(),
            PortalCookie {
                name: "ImeshVisitor".into(),
                value: "glid=12877582|cmid=48".into(),
                domain: ".indiamart.com".into(),
                path: "/".into(),
                http_only: false,
                secure: true,
            },
        ];
        assert!(has_required_indiamart_cookies(&without_user_det));
        assert!(!has_user_det_cookie(&without_user_det));
    }
}
