//! IndiaMART `ETO_OFR_*` lead filter evaluation and `(epoch, ETO_OFR_ID)` deduplication.

use chrono::{DateTime, NaiveDateTime, Utc};
use leadbridge_tunnel_proto::{FilterSettings, IndiaMartLead, MatchingType};
use serde_json::Value;
use std::collections::HashSet;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MatchResult {
    Approved { matched_keyword: Option<String> },
    Rejected { reason: String },
}

fn value_is_truthy(v: &Value) -> bool {
    match v {
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_i64().unwrap_or(0) > 0 || n.as_f64().unwrap_or(0.0) > 0.0,
        Value::String(s) => {
            let t = s.trim().to_ascii_lowercase();
            matches!(t.as_str(), "1" | "true" | "yes" | "y" | "verified")
        }
        _ => false,
    }
}

fn has_non_empty_extra(lead: &IndiaMartLead, keys: &[&str]) -> bool {
    keys.iter().any(|k| {
        lead.extra.get(*k).is_some_and(|v| match v {
            Value::String(s) => !s.trim().is_empty(),
            Value::Number(n) => n.as_i64().unwrap_or(0) > 0,
            Value::Bool(b) => *b,
            _ => false,
        })
    })
}

fn nested_detail_truthy(details: &Value, keys: &[&str]) -> bool {
    let check_obj = |obj: &serde_json::Map<String, Value>| {
        keys.iter().any(|k| obj.get(*k).is_some_and(value_is_truthy))
    };
    match details {
        Value::Object(map) => check_obj(map),
        Value::Array(arr) => arr
            .iter()
            .any(|item| item.as_object().is_some_and(check_obj)),
        _ => false,
    }
}

/// IndiaMART marks mobile OTP-verified leads with `ETO_OFR_BUYER_IS_MOB_VERF=1`,
/// and marks "Mobile Number Available" leads via `BY_LEAD_TYPE` `"1"` (mobile only)
/// or `"3"` (mobile + email), while `"2"` indicates email-only leads.
pub fn has_mobile_verified(lead: &IndiaMartLead) -> bool {
    value_is_truthy(&lead.ETO_OFR_BUYER_IS_MOB_VERF)
}

pub fn has_mobile_available(lead: &IndiaMartLead) -> bool {
    has_mobile_verified(lead)
        || matches!(lead.BY_LEAD_TYPE.trim(), "1" | "3")
        || has_non_empty_extra(
            lead,
            &["GLUSR_USR_PH_MOBILE", "GLUSR_USR_PH_NUMBER", "MOBILE", "MOBILE_NO"],
        )
}

pub fn has_email_available(lead: &IndiaMartLead) -> bool {
    value_is_truthy(&lead.ETO_OFR_EMAIL_VERIFIED)
        || matches!(lead.BY_LEAD_TYPE.trim(), "2" | "3")
        || has_non_empty_extra(lead, &["GLUSR_USR_EMAIL", "EMAIL"])
}

pub fn has_whatsapp_active(lead: &IndiaMartLead) -> bool {
    value_is_truthy(&lead.is_whatsapp_active)
        || nested_detail_truthy(
            &lead.ETO_OFR_ADDITIONAL_DETAILS,
            &["is_whatsapp_active", "IS_WHATSAPP_ACTIVE"],
        )
}

fn parse_lead_timestamp(raw: &str) -> Option<DateTime<Utc>> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if let Ok(dt) = DateTime::parse_from_rfc3339(trimmed) {
        return Some(dt.with_timezone(&Utc));
    }
    for fmt in [
        "%Y-%m-%d %H:%M:%S",
        "%d-%m-%Y %H:%M:%S",
        "%Y-%m-%d %H:%M",
        "%d-%b-%Y %H:%M:%S",
    ] {
        if let Ok(naive) = NaiveDateTime::parse_from_str(trimmed, fmt) {
            return Some(DateTime::<Utc>::from_naive_utc_and_offset(naive, Utc));
        }
    }
    None
}

fn build_searchable_text(lead: &IndiaMartLead) -> String {
    format!(
        "{} {} {}",
        lead.ETO_OFR_TITLE, lead.ETO_OFR_DESC, lead.ETO_OFR_GLCAT_MCAT_NAME
    )
    .to_ascii_lowercase()
}

fn collect_quantity_fields(val: &Value, out: &mut Vec<String>) {
    match val {
        Value::Object(map) => {
            for (k, v) in map {
                let klc = k.to_ascii_lowercase();
                if klc.starts_with("eto_ofr_buyer_") || klc.starts_with("is_") {
                    continue;
                }
                if klc.contains("quantity") || klc.contains("order value") {
                    collect_quantity_fields(v, out);
                }
            }
        }
        Value::Array(arr) => {
            for item in arr {
                collect_quantity_fields(item, out);
            }
        }
        Value::String(s) if !s.trim().is_empty() => out.push(s.trim().to_string()),
        Value::Number(n) => out.push(n.to_string()),
        _ => {}
    }
}

fn build_quantity_searchable_text(lead: &IndiaMartLead, base_haystack: &str) -> String {
    let mut parts = vec![base_haystack.to_string()];
    collect_quantity_fields(&lead.ETO_OFR_ADDITIONAL_DETAILS, &mut parts);
    if let Some(Value::String(raw_enrichment)) = lead.extra.get("ENRICHMENTINFO") {
        if !raw_enrichment.trim().is_empty() {
            parts.push(raw_enrichment.to_ascii_lowercase());
        }
    }
    parts.join(" ").to_ascii_lowercase()
}

/// Evaluates an IndiaMART lead against `FilterSettings`, quota counters, and dedup set.
pub fn evaluate_lead(
    lead: &IndiaMartLead,
    epoch: u64,
    rules: &FilterSettings,
    seen: &mut HashSet<(u64, String)>,
    clicks_done: u32,
    click_limit: u32,
    now: DateTime<Utc>,
) -> MatchResult {
    let key = (epoch, lead.ETO_OFR_ID.clone());
    if rules.skip_already_seen && !seen.insert(key.clone()) {
        return MatchResult::Rejected {
            reason: "duplicate_lead".into(),
        };
    } else if !rules.skip_already_seen {
        seen.insert(key);
    }

    if click_limit > 0 && clicks_done >= click_limit {
        return MatchResult::Rejected {
            reason: "click_limit_reached".into(),
        };
    }

    if !rules.allow_non_lapsable && !rules.weekly_balance_lapsable {
        return MatchResult::Rejected {
            reason: "balance_non_lapsable_blocked".into(),
        };
    }

    let phone_mode = rules
        .phone_filter
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_ascii_lowercase);
    let mobile_ok = match phone_mode.as_deref() {
        Some("any") => true,
        Some("verified") => has_mobile_verified(lead),
        Some("available") => has_mobile_available(lead),
        _ => !rules.mobile_required || has_mobile_available(lead),
    };
    if !mobile_ok {
        return MatchResult::Rejected {
            reason: "mobile_not_verified".into(),
        };
    }
    if rules.email_required && !has_email_available(lead) {
        return MatchResult::Rejected {
            reason: "email_not_verified".into(),
        };
    }
    if rules.whatsapp_required && !has_whatsapp_active(lead) {
        return MatchResult::Rejected {
            reason: "whatsapp_inactive".into(),
        };
    }

    if let Some(min_age) = rules.min_buyer_age_months {
        if let Some(buyer_age) = lead.BUYER_AGE_MONTHS {
            if buyer_age < min_age {
                return MatchResult::Rejected {
                    reason: format!("min_buyer_age ({buyer_age} < {min_age})"),
                };
            }
        }
    }

    let country_lc = lead.GLUSR_COUNTRY.trim().to_ascii_lowercase();
    let is_india = country_lc == "india" || country_lc == "in";
    if rules.skip_foreign && !country_lc.is_empty() && !is_india {
        return MatchResult::Rejected {
            reason: "foreign_lead_skipped".into(),
        };
    }
    if rules.skip_domestic && is_india {
        return MatchResult::Rejected {
            reason: "domestic_lead_skipped".into(),
        };
    }

    if !rules.countries.is_empty() {
        let allowed = rules
            .countries
            .iter()
            .any(|c| c.trim().eq_ignore_ascii_case(lead.GLUSR_COUNTRY.trim()));
        if !allowed {
            return MatchResult::Rejected {
                reason: format!("country_excluded:{}", lead.GLUSR_COUNTRY),
            };
        }
    }

    let mut effective_max_age = rules.max_lead_age_minutes;
    for rule in &rules.countries_rules {
        if rule.country.trim().eq_ignore_ascii_case(lead.GLUSR_COUNTRY.trim()) {
            if !rule.allow {
                return MatchResult::Rejected {
                    reason: format!("country_rule_blocked:{}", lead.GLUSR_COUNTRY),
                };
            }
            if let Some(override_age) = rule.max_lead_age_minutes {
                effective_max_age = Some(override_age);
            }
        }
    }

    if let Some(max_age_min) = effective_max_age {
        if let Some(lead_ts) = parse_lead_timestamp(&lead.BLDATETIME) {
            let age_min = (now - lead_ts).num_minutes();
            if age_min > max_age_min as i64 {
                return MatchResult::Rejected {
                    reason: format!("lead_too_old ({age_min}m > {max_age_min}m)"),
                };
            }
        }
    }

    if !rules.catalog_view && lead.IS_CATALOG_VIEW.unwrap_or(false) {
        return MatchResult::Rejected {
            reason: "catalog_view_excluded".into(),
        };
    }

    if !rules.payment_methods.is_empty() {
        let pm = lead.PAYMENT_METHOD.as_deref().unwrap_or("");
        if !pm.is_empty()
            && !rules
                .payment_methods
                .iter()
                .any(|allowed| allowed.eq_ignore_ascii_case(pm))
        {
            return MatchResult::Rejected {
                reason: "payment_method_mismatch".into(),
            };
        }
    }

    let haystack = build_searchable_text(lead);

    for neg in &rules.negative_keywords {
        let n = neg.trim().to_ascii_lowercase();
        if !n.is_empty() && haystack.contains(&n) {
            return MatchResult::Rejected {
                reason: format!("negative_keyword:{n}"),
            };
        }
    }

    if !rules.quantity_keywords.is_empty() {
        let qty_haystack = build_quantity_searchable_text(lead, &haystack);
        let qty_hit = rules
            .quantity_keywords
            .iter()
            .any(|q| qty_haystack.contains(&q.trim().to_ascii_lowercase()));
        if !qty_hit {
            return MatchResult::Rejected {
                reason: "quantity_keyword_mismatch".into(),
            };
        }
    }

    let mut matched_kw: Option<String> = None;
    if !rules.keywords.is_empty() {
        let title_lc = lead.ETO_OFR_TITLE.trim().to_ascii_lowercase();
        let non_empty: Vec<String> = rules
            .keywords
            .iter()
            .map(|k| k.trim().to_ascii_lowercase())
            .filter(|k| !k.is_empty())
            .collect();

        let matched = match rules.matching_type {
            MatchingType::Any => non_empty.iter().find(|k| haystack.contains(k.as_str())).cloned(),
            MatchingType::All => {
                if non_empty.iter().all(|k| haystack.contains(k.as_str())) {
                    non_empty.first().cloned()
                } else {
                    None
                }
            }
            MatchingType::Exact => non_empty
                .iter()
                .find(|k| title_lc == **k || haystack.split_whitespace().any(|w| w == k.as_str()))
                .cloned(),
        };

        if matched.is_none() {
            return MatchResult::Rejected {
                reason: "keyword_mismatch".into(),
            };
        }
        matched_kw = matched;
    }

    for krule in &rules.keyword_rules {
        let kr_lc = krule.keyword.trim().to_ascii_lowercase();
        if !kr_lc.is_empty() && haystack.contains(&kr_lc) && !krule.required_mcat_ids.is_empty() {
            if !krule
                .required_mcat_ids
                .iter()
                .any(|m| m.trim() == lead.FK_GLCAT_MCAT_ID.trim())
            {
                return MatchResult::Rejected {
                    reason: format!("keyword_mcat_mismatch:{kr_lc}"),
                };
            }
        }
    }

    MatchResult::Approved {
        matched_keyword: matched_kw,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn sample_lead(id: &str, title: &str, country: &str, mob: i64) -> IndiaMartLead {
        IndiaMartLead {
            ETO_OFR_ID: id.into(),
            ETO_OFR_TITLE: title.into(),
            ETO_OFR_DESC: "Looking for 50 pieces industrial gear".into(),
            ETO_OFR_GLCAT_MCAT_NAME: "Industrial Pumps".into(),
            FK_GLCAT_MCAT_ID: "420".into(),
            ETO_OFR_ADDITIONAL_DETAILS: json!({"Quantity": "50 pieces"}),
            ETO_OFR_BUYER_IS_MOB_VERF: json!(mob),
            ETO_OFR_EMAIL_VERIFIED: json!(1),
            BY_LEAD_TYPE: "B".into(),
            is_whatsapp_active: json!(1),
            GLUSR_COUNTRY: country.into(),
            BLDATETIME: Utc::now().to_rfc3339(),
            BUYER_AGE_MONTHS: Some(24),
            PAYMENT_METHOD: None,
            IS_CATALOG_VIEW: Some(false),
            ORDER_VALUE_FLAG: None,
            IS_BULK_ORDER: None,
            GRID_PARAMETERS: None,
            GRID_LEAD_POS: None,
            PREF: None,
            extra: Default::default(),
        }
    }

    #[test]
    fn evaluates_keywords_negatives_and_dedup() {
        let mut seen = HashSet::new();
        let rules = FilterSettings {
            keywords: vec!["hydraulic".into()],
            negative_keywords: vec!["used".into(), "scrap".into()],
            countries: vec!["India".into()],
            mobile_required: true,
            max_lead_age_minutes: Some(30),
            ..Default::default()
        };

        let ok_lead = sample_lead("L-101", "Hydraulic Valve", "India", 1);
        assert_eq!(
            evaluate_lead(&ok_lead, 1, &rules, &mut seen, 0, 10, Utc::now()),
            MatchResult::Approved {
                matched_keyword: Some("hydraulic".into())
            }
        );
        // Same (epoch, ETO_OFR_ID) rejected as duplicate
        assert_eq!(
            evaluate_lead(&ok_lead, 1, &rules, &mut seen, 0, 10, Utc::now()),
            MatchResult::Rejected {
                reason: "duplicate_lead".into()
            }
        );

        let neg_lead = sample_lead("L-102", "Used Hydraulic Pump", "India", 1);
        assert!(matches!(
            evaluate_lead(&neg_lead, 1, &rules, &mut seen, 0, 10, Utc::now()),
            MatchResult::Rejected { reason } if reason.starts_with("negative_keyword")
        ));

        let unverified = sample_lead("L-103", "Hydraulic Pump", "India", 0);
        assert_eq!(
            evaluate_lead(&unverified, 1, &rules, &mut seen, 0, 10, Utc::now()),
            MatchResult::Rejected {
                reason: "mobile_not_verified".into()
            }
        );

        // IndiaMART BY_LEAD_TYPE="1" and "3" indicate Mobile Number Available even when MOB_VERF=0
        let mut type3_avail = sample_lead("L-104", "Hydraulic Pump", "India", 0);
        type3_avail.BY_LEAD_TYPE = "3".into();
        assert_eq!(
            evaluate_lead(&type3_avail, 1, &rules, &mut seen, 0, 10, Utc::now()),
            MatchResult::Approved {
                matched_keyword: Some("hydraulic".into())
            }
        );

        let mut type1_avail = sample_lead("L-105", "Hydraulic Pump", "India", 0);
        type1_avail.BY_LEAD_TYPE = "1".into();
        assert_eq!(
            evaluate_lead(&type1_avail, 1, &rules, &mut seen, 0, 10, Utc::now()),
            MatchResult::Approved {
                matched_keyword: Some("hydraulic".into())
            }
        );

        // BY_LEAD_TYPE="2" is email-only on IndiaMART when MOB_VERF=0
        let mut type2_email_only = sample_lead("L-106", "Hydraulic Pump", "India", 0);
        type2_email_only.BY_LEAD_TYPE = "2".into();
        assert_eq!(
            evaluate_lead(&type2_email_only, 1, &rules, &mut seen, 0, 10, Utc::now()),
            MatchResult::Rejected {
                reason: "mobile_not_verified".into()
            }
        );

        // Nested uppercase IS_WHATSAPP_ACTIVE inside ETO_OFR_ADDITIONAL_DETAILS must be recognized
        let mut wa_nested = sample_lead("L-107", "Hydraulic Pump", "India", 1);
        wa_nested.is_whatsapp_active = json!(0);
        wa_nested.ETO_OFR_ADDITIONAL_DETAILS = json!([{ "IS_WHATSAPP_ACTIVE": 1 }]);
        let mut wa_rules = rules.clone();
        wa_rules.whatsapp_required = true;
        assert_eq!(
            evaluate_lead(&wa_nested, 1, &wa_rules, &mut seen, 0, 10, Utc::now()),
            MatchResult::Approved {
                matched_keyword: Some("hydraulic".into())
            }
        );

        // Buyer's unrelated past categories inside ETO_OFR_ADDITIONAL_DETAILS must NEVER trigger keywords
        let mut buyer_history_lead = sample_lead("L-108", "Soma Dol Carisoprodol Tablets", "USA", 1);
        buyer_history_lead.ETO_OFR_DESC = String::new();
        buyer_history_lead.ETO_OFR_GLCAT_MCAT_NAME = "Carisoprodol Tablets".into();
        buyer_history_lead.ETO_OFR_ADDITIONAL_DETAILS = json!([{
            "eto_ofr_buyer_past_search_mcat": "Carisoprodol Tablets",
            "eto_ofr_buyer_prime_mcats": "Carisoprodol Tablets,Progesterone Injection",
            "Quantity": "50 pieces"
        }]);
        let pharma_rules = FilterSettings {
            keywords: vec!["Progesterone".into()],
            countries: vec!["USA".into()],
            mobile_required: true,
            ..Default::default()
        };
        assert_eq!(
            evaluate_lead(&buyer_history_lead, 1, &pharma_rules, &mut seen, 0, 10, Utc::now()),
            MatchResult::Rejected {
                reason: "keyword_mismatch".into()
            }
        );

        // Quantity keywords should still match explicit Quantity fields in ETO_OFR_ADDITIONAL_DETAILS
        let mut qty_rules = FilterSettings {
            keywords: vec!["Carisoprodol".into()],
            quantity_keywords: vec!["50 pieces".into()],
            countries: vec!["USA".into()],
            mobile_required: true,
            ..Default::default()
        };
        assert_eq!(
            evaluate_lead(&buyer_history_lead, 2, &qty_rules, &mut seen, 0, 10, Utc::now()),
            MatchResult::Approved {
                matched_keyword: Some("carisoprodol".into())
            }
        );
        qty_rules.quantity_keywords = vec!["100 pieces".into()];
        assert_eq!(
            evaluate_lead(&buyer_history_lead, 3, &qty_rules, &mut seen, 0, 10, Utc::now()),
            MatchResult::Rejected {
                reason: "quantity_keyword_mismatch".into()
            }
        );

        // phone_filter parity: "any" allows email-only leads, "verified" requires MOB_VERF=1
        let mut phone_rules = rules.clone();
        phone_rules.phone_filter = Some("any".into());
        assert_eq!(
            evaluate_lead(&type2_email_only, 4, &phone_rules, &mut seen, 0, 10, Utc::now()),
            MatchResult::Approved {
                matched_keyword: Some("hydraulic".into())
            }
        );
        phone_rules.phone_filter = Some("verified".into());
        assert_eq!(
            evaluate_lead(&type3_avail, 5, &phone_rules, &mut seen, 0, 10, Utc::now()),
            MatchResult::Rejected {
                reason: "mobile_not_verified".into()
            }
        );
        phone_rules.phone_filter = Some("available".into());
        assert_eq!(
            evaluate_lead(&type3_avail, 6, &phone_rules, &mut seen, 0, 10, Utc::now()),
            MatchResult::Approved {
                matched_keyword: Some("hydraulic".into())
            }
        );
    }
}
