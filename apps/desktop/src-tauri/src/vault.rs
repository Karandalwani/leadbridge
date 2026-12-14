//! Windows DPAPI encrypted session vault (`session.vault`) using
//! `CryptProtectData` / `CryptUnprotectData` with entropy `"LeadBridge-App-Vault-v1"`.

use leadbridge_tunnel_proto::APP_VAULT_ENTROPY;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct AppVaultData {
    pub session_token: Option<String>,
    pub consent_granted: bool,
    pub device_name: Option<String>,
}

pub fn resolve_app_data_dir() -> PathBuf {
    if let Ok(override_dir) = std::env::var("LEADBRIDGE_DATA_DIR") {
        if !override_dir.trim().is_empty() {
            return PathBuf::from(override_dir);
        }
    }
    if let Ok(local) = std::env::var("LOCALAPPDATA") {
        return PathBuf::from(local).join("LeadBridge");
    }
    PathBuf::from(".data").join("desktop")
}

#[cfg(windows)]
pub fn dpapi_protect(plaintext: &[u8], entropy: &[u8]) -> Result<Vec<u8>, String> {
    use windows::Win32::Foundation::{LocalFree, HLOCAL};
    use windows::Win32::Security::Cryptography::{
        CryptProtectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };

    let data_in = CRYPT_INTEGER_BLOB {
        cbData: plaintext.len() as u32,
        pbData: plaintext.as_ptr() as *mut u8,
    };
    let entropy_blob = CRYPT_INTEGER_BLOB {
        cbData: entropy.len() as u32,
        pbData: entropy.as_ptr() as *mut u8,
    };
    let mut data_out = CRYPT_INTEGER_BLOB::default();

    unsafe {
        CryptProtectData(
            &data_in,
            None,
            Some(&entropy_blob),
            None,
            None,
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut data_out,
        )
        .map_err(|e| format!("CryptProtectData: {e}"))?;
        let slice = std::slice::from_raw_parts(data_out.pbData, data_out.cbData as usize);
        let out = slice.to_vec();
        let _ = LocalFree(HLOCAL(data_out.pbData as _));
        Ok(out)
    }
}

#[cfg(windows)]
pub fn dpapi_unprotect(ciphertext: &[u8], entropy: &[u8]) -> Result<Vec<u8>, String> {
    use windows::Win32::Foundation::{LocalFree, HLOCAL};
    use windows::Win32::Security::Cryptography::{
        CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };

    let data_in = CRYPT_INTEGER_BLOB {
        cbData: ciphertext.len() as u32,
        pbData: ciphertext.as_ptr() as *mut u8,
    };
    let entropy_blob = CRYPT_INTEGER_BLOB {
        cbData: entropy.len() as u32,
        pbData: entropy.as_ptr() as *mut u8,
    };
    let mut data_out = CRYPT_INTEGER_BLOB::default();

    unsafe {
        CryptUnprotectData(
            &data_in,
            None,
            Some(&entropy_blob),
            None,
            None,
            CRYPTPROTECT_UI_FORBIDDEN,
            &mut data_out,
        )
        .map_err(|e| format!("CryptUnprotectData: {e}"))?;
        let slice = std::slice::from_raw_parts(data_out.pbData, data_out.cbData as usize);
        let out = slice.to_vec();
        let _ = LocalFree(HLOCAL(data_out.pbData as _));
        Ok(out)
    }
}

#[cfg(not(windows))]
pub fn dpapi_protect(_plaintext: &[u8], _entropy: &[u8]) -> Result<Vec<u8>, String> {
    Err("DPAPI requires Windows".into())
}

#[cfg(not(windows))]
pub fn dpapi_unprotect(_ciphertext: &[u8], _entropy: &[u8]) -> Result<Vec<u8>, String> {
    Err("DPAPI requires Windows".into())
}

pub fn load_vault_at(dir: &Path) -> Result<AppVaultData, String> {
    let path = dir.join("session.vault");
    if !path.exists() {
        return Ok(AppVaultData::default());
    }
    let sealed = fs::read(&path).map_err(|e| format!("read session.vault: {e}"))?;
    let plain = dpapi_unprotect(&sealed, APP_VAULT_ENTROPY)?;
    serde_json::from_slice(&plain).map_err(|e| format!("decode session.vault: {e}"))
}

pub fn save_vault_at(dir: &Path, data: &AppVaultData) -> Result<(), String> {
    fs::create_dir_all(dir).map_err(|e| format!("create vault dir: {e}"))?;
    let json = serde_json::to_vec(data).map_err(|e| format!("encode session.vault: {e}"))?;
    let sealed = dpapi_protect(&json, APP_VAULT_ENTROPY)?;
    fs::write(dir.join("session.vault"), sealed).map_err(|e| format!("write session.vault: {e}"))
}

pub fn load_vault() -> AppVaultData {
    load_vault_at(&resolve_app_data_dir()).unwrap_or_default()
}

pub fn save_session_token(token: Option<String>) -> Result<(), String> {
    let dir = resolve_app_data_dir();
    let mut vault = load_vault_at(&dir).unwrap_or_default();
    vault.session_token = token;
    save_vault_at(&dir, &vault)
}

pub fn set_vault_consent(granted: bool) -> Result<(), String> {
    let dir = resolve_app_data_dir();
    let mut vault = load_vault_at(&dir).unwrap_or_default();
    vault.consent_granted = granted;
    save_vault_at(&dir, &vault)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    #[test]
    fn app_vault_dpapi_round_trip() {
        let secret = b"session-token-xyz-123";
        let sealed = dpapi_protect(secret, APP_VAULT_ENTROPY).unwrap();
        assert_ne!(sealed, secret);
        assert_eq!(dpapi_unprotect(&sealed, APP_VAULT_ENTROPY).unwrap(), secret);
        assert!(dpapi_unprotect(&sealed, b"bad-entropy").is_err());
    }
}
