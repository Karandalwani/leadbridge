//! Windows DPAPI (`CryptProtectData` / `CryptUnprotectData`) helper for sealing
//! gateway credentials and local secrets using application-specific entropy.

use thiserror::Error;

#[derive(Debug, Error)]
pub enum DpapiError {
    #[error("dpapi protect failed: {0}")]
    Protect(String),
    #[error("dpapi unprotect failed: {0}")]
    Unprotect(String),
    #[error("dpapi is only supported on Windows")]
    UnsupportedPlatform,
}

#[cfg(windows)]
pub fn protect(plaintext: &[u8], entropy: &[u8]) -> Result<Vec<u8>, DpapiError> {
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

    // SAFETY: input blobs point to valid slices for the duration of the synchronous Win32 call,
    // and output pbData is freed with LocalFree after copying.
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
        .map_err(|e| DpapiError::Protect(e.to_string()))?;

        let slice = std::slice::from_raw_parts(data_out.pbData, data_out.cbData as usize);
        let result = slice.to_vec();
        let _ = LocalFree(HLOCAL(data_out.pbData as _));
        Ok(result)
    }
}

#[cfg(windows)]
pub fn unprotect(ciphertext: &[u8], entropy: &[u8]) -> Result<Vec<u8>, DpapiError> {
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

    // SAFETY: input blobs point to valid slices and output buffer is copied then freed via LocalFree.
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
        .map_err(|e| DpapiError::Unprotect(e.to_string()))?;

        let slice = std::slice::from_raw_parts(data_out.pbData, data_out.cbData as usize);
        let result = slice.to_vec();
        let _ = LocalFree(HLOCAL(data_out.pbData as _));
        Ok(result)
    }
}

#[cfg(not(windows))]
pub fn protect(_plaintext: &[u8], _entropy: &[u8]) -> Result<Vec<u8>, DpapiError> {
    Err(DpapiError::UnsupportedPlatform)
}

#[cfg(not(windows))]
pub fn unprotect(_ciphertext: &[u8], _entropy: &[u8]) -> Result<Vec<u8>, DpapiError> {
    Err(DpapiError::UnsupportedPlatform)
}

#[cfg(test)]
mod tests {
    use super::*;
    use leadbridge_tunnel_proto::GATEWAY_VAULT_ENTROPY;

    #[cfg(windows)]
    #[test]
    fn dpapi_round_trip_and_wrong_entropy_rejection() {
        let secret = br#"{"sid":"gw-1","token":"secret-token-123"}"#;
        let sealed = protect(secret, GATEWAY_VAULT_ENTROPY).expect("DPAPI protect should succeed");
        assert_ne!(sealed, secret);

        let opened = unprotect(&sealed, GATEWAY_VAULT_ENTROPY).expect("DPAPI unprotect should succeed");
        assert_eq!(opened, secret);

        let wrong = unprotect(&sealed, b"Wrong-Entropy-v1");
        assert!(wrong.is_err(), "wrong entropy must fail decryption");
    }
}
