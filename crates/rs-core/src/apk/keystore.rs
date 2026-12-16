use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::str::FromStr;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use der::pem::LineEnding;
use der::{DecodePem, Encode, EncodePem};
use pkcs8::{DecodePrivateKey, EncodePrivateKey};
use rand::RngCore;
use rsa::pkcs1::DecodeRsaPrivateKey;
use rsa::pkcs1v15::SigningKey;
use rsa::traits::PublicKeyParts;
use rsa::RsaPrivateKey;
use sha2::{Digest, Sha256};
use x509_cert::builder::{Builder as _, CertificateBuilder, Profile};
use x509_cert::name::Name;
use x509_cert::serial_number::SerialNumber;
use x509_cert::spki::SubjectPublicKeyInfoOwned;
use x509_cert::time::Validity;
use x509_cert::Certificate;

use crate::apk::sign;
use crate::error::{map_io_err, CoreError};
use crate::models::{ApkSignResult, SigningKeyInfo};
use crate::security;

pub const BUILTIN_KEY_ID: &str = "builtin-rs-manager";
const BUILTIN_KEY_NAME: &str = "RS Manager Built-in Key";
const MAX_KEYSTORE_META_BYTES: usize = 64 * 1024;
const MAX_KEYSTORE_PEM_BYTES: usize = 256 * 1024;
const MIN_RSA_KEY_BITS: usize = 2048;

static KEYSTORE_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

fn keystore_lock() -> &'static Mutex<()> {
    KEYSTORE_LOCK.get_or_init(|| Mutex::new(()))
}

fn keystores_root_dir() -> Result<PathBuf, CoreError> {
    Ok(security::resolve_private_data_dir()?.join("keystores"))
}

fn hex_lower(bytes: &[u8]) -> String {
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut s, "{b:02x}");
    }
    s
}

fn now_unix_secs() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn is_valid_key_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn validate_key_id(id: &str) -> Result<&str, CoreError> {
    if security::contains_control_chars(id) {
        return Err(CoreError::InvalidInput(
            "Signing key ID cannot contain control characters".to_string(),
        ));
    }
    let trimmed = id.trim();
    if !is_valid_key_id(trimmed) {
        return Err(CoreError::InvalidInput(format!(
            "Invalid signing key ID: '{id}'"
        )));
    }
    Ok(trimmed)
}

fn generate_key_id(name: &str) -> String {
    let mut slug = String::new();
    for ch in name.chars() {
        if ch.is_ascii_alphanumeric() {
            slug.push(ch.to_ascii_lowercase());
        } else if (ch == ' ' || ch == '-' || ch == '_') && !slug.ends_with('-') && !slug.is_empty()
        {
            slug.push('-');
        }
        if slug.len() >= 24 {
            break;
        }
    }
    let slug = slug.trim_matches('-');
    let prefix = if slug.is_empty() { "key" } else { slug };

    let mut rand_bytes = [0u8; 4];
    rand::rngs::OsRng.fill_bytes(&mut rand_bytes);
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    format!("{prefix}-{ts:x}-{}", hex_lower(&rand_bytes))
}

fn escape_dn_value(raw: &str) -> Result<String, CoreError> {
    if security::contains_control_chars(raw) {
        return Err(CoreError::InvalidInput(
            "Certificate DN field cannot contain control characters".to_string(),
        ));
    }
    let trimmed = raw.trim();
    let mut out = String::with_capacity(trimmed.len());
    for (idx, ch) in trimmed.chars().enumerate() {
        let needs_escape = matches!(ch, ',' | '+' | '"' | '\\' | '<' | '>' | ';' | '=')
            || (idx == 0 && (ch == ' ' || ch == '#'));
        if needs_escape {
            out.push('\\');
        }
        out.push(ch);
    }
    Ok(out)
}

fn parse_and_verify_keypair(
    key_pem: &str,
    cert_pem: &str,
) -> Result<(String, String), CoreError> {
    if key_pem.len() > MAX_KEYSTORE_PEM_BYTES {
        return Err(CoreError::InvalidInput(format!(
            "Private key PEM exceeds maximum size of {MAX_KEYSTORE_PEM_BYTES} bytes"
        )));
    }
    if cert_pem.len() > MAX_KEYSTORE_PEM_BYTES {
        return Err(CoreError::InvalidInput(format!(
            "Certificate PEM exceeds maximum size of {MAX_KEYSTORE_PEM_BYTES} bytes"
        )));
    }

    let private_key = RsaPrivateKey::from_pkcs8_pem(key_pem)
        .or_else(|_| RsaPrivateKey::from_pkcs1_pem(key_pem))
        .map_err(|e| CoreError::InvalidInput(format!("Invalid RSA private key PEM: {e}")))?;

    let key_bits = private_key.n().bits();
    if key_bits < MIN_RSA_KEY_BITS || private_key.size().saturating_mul(8) < MIN_RSA_KEY_BITS {
        return Err(CoreError::InvalidInput(format!(
            "RSA private key must be at least {MIN_RSA_KEY_BITS} bits (got {key_bits} bits)"
        )));
    }

    let cert = Certificate::from_pem(cert_pem)
        .map_err(|e| CoreError::InvalidInput(format!("Invalid X.509 certificate PEM: {e}")))?;

    let derived_spki = SubjectPublicKeyInfoOwned::from_key(private_key.to_public_key())
        .map_err(|e| CoreError::InvalidInput(format!("Failed to derive RSA public key: {e}")))?
        .to_der()
        .map_err(|e| CoreError::InvalidInput(format!("Failed to encode RSA public key: {e}")))?;
    let cert_spki = cert
        .tbs_certificate
        .subject_public_key_info
        .to_der()
        .map_err(|e| {
            CoreError::InvalidInput(format!("Failed to encode certificate public key: {e}"))
        })?;
    if derived_spki != cert_spki {
        return Err(CoreError::InvalidInput(
            "Private key does not match certificate public key".to_string(),
        ));
    }

    let cert_der = cert
        .to_der()
        .map_err(|e| CoreError::InvalidInput(format!("Failed to DER-encode certificate: {e}")))?;
    let sha256_fingerprint = hex_lower(&Sha256::digest(&cert_der));
    let subject = cert.tbs_certificate.subject.to_string();
    Ok((subject, sha256_fingerprint))
}

fn write_key_entry_unlocked(
    info: &SigningKeyInfo,
    key_pem: &str,
    cert_pem: &str,
) -> Result<(), CoreError> {
    let valid_id = validate_key_id(&info.id)?;
    let data_dir = security::resolve_private_data_dir()?;
    security::ensure_private_dir(&data_dir)?;
    let root = data_dir.join("keystores");
    security::ensure_private_dir(&root)?;

    let dir = root.join(valid_id);
    security::ensure_private_dir(&dir)?;

    let key_path = dir.join("key.pem");
    let cert_path = dir.join("cert.pem");
    let meta_path = dir.join("meta.json");

    let meta_json = serde_json::to_string_pretty(info)
        .map_err(|e| CoreError::InvalidInput(format!("Failed to serialize key metadata: {e}")))?;

    let write_res = (|| -> Result<(), CoreError> {
        security::write_private_file_atomic(&key_path, key_pem.as_bytes())?;
        security::write_private_file_atomic(&cert_path, cert_pem.as_bytes())?;
        security::write_private_file_atomic(&meta_path, meta_json.as_bytes())?;
        Ok(())
    })();

    if let Err(err) = write_res {
        let _ = fs::remove_dir_all(&dir);
        return Err(err);
    }
    Ok(())
}

fn is_regular_non_symlink_file(path: &Path) -> bool {
    fs::symlink_metadata(path)
        .map(|meta| !meta.file_type().is_symlink() && meta.is_file())
        .unwrap_or(false)
}

fn load_key_meta_from_dir(dir: &Path) -> Option<SigningKeyInfo> {
    let dir_meta = fs::symlink_metadata(dir).ok()?;
    if dir_meta.file_type().is_symlink() || !dir_meta.is_dir() {
        return None;
    }
    let dir_name = dir.file_name()?.to_str()?;
    if !is_valid_key_id(dir_name) || dir_name == BUILTIN_KEY_ID {
        return None;
    }

    let meta_path = dir.join("meta.json");
    let key_path = dir.join("key.pem");
    let cert_path = dir.join("cert.pem");
    if !is_regular_non_symlink_file(&meta_path)
        || !is_regular_non_symlink_file(&key_path)
        || !is_regular_non_symlink_file(&cert_path)
    {
        return None;
    }

    let raw = security::read_private_file_to_string_limited(&meta_path, MAX_KEYSTORE_META_BYTES)
        .ok()?;
    let mut info: SigningKeyInfo = serde_json::from_str(&raw).ok()?;
    if !is_valid_key_id(&info.id) || info.id != dir_name {
        return None;
    }
    info.is_builtin = false;
    Some(info)
}

fn builtin_key_info() -> Result<SigningKeyInfo, CoreError> {
    let (subject, sha256_fingerprint) = sign::builtin_signing_key_meta()?;
    Ok(SigningKeyInfo {
        id: BUILTIN_KEY_ID.to_string(),
        name: BUILTIN_KEY_NAME.to_string(),
        subject,
        sha256_fingerprint,
        created_unix: 0,
        is_builtin: true,
    })
}

/// Lists all available APK signing keys, always starting with the built-in RS Manager key
/// followed by all persisted user-generated or imported keystores.
pub fn list_signing_keys() -> Result<Vec<SigningKeyInfo>, CoreError> {
    let _guard = keystore_lock()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());

    let mut keys = vec![builtin_key_info()?];
    let root = keystores_root_dir()?;

    match fs::symlink_metadata(&root) {
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                return Err(CoreError::PermissionDenied(format!(
                    "Refusing to read symlinked keystores directory: {}",
                    root.display()
                )));
            }
            if !meta.is_dir() {
                return Err(CoreError::InvalidInput(format!(
                    "Keystores path is not a directory: {}",
                    root.display()
                )));
            }
        }
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(keys),
        Err(e) => return Err(map_io_err(e, &root)),
    }

    let read_dir = match fs::read_dir(&root) {
        Ok(rd) => rd,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(keys),
        Err(e) => return Err(map_io_err(e, &root)),
    };

    let mut user_keys: Vec<SigningKeyInfo> = Vec::new();
    for item in read_dir {
        let Ok(entry) = item else { continue };
        let path = entry.path();
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_symlink() || !meta.is_dir() {
            continue;
        }
        if let Some(info) = load_key_meta_from_dir(&path) {
            if info.id != BUILTIN_KEY_ID {
                user_keys.push(info);
            }
        }
    }

    user_keys.sort_by(|a, b| {
        b.created_unix
            .cmp(&a.created_unix)
            .then_with(|| a.name.to_ascii_lowercase().cmp(&b.name.to_ascii_lowercase()))
            .then_with(|| a.id.cmp(&b.id))
    });
    keys.extend(user_keys);
    Ok(keys)
}

/// Generates a pure-Rust RSA-2048 private key and self-signed X.509 v3 certificate PEM pair,
/// persists it under `$RS_MANAGER_DATA_DIR/keystores/<id>/`, and returns its metadata.
pub fn generate_signing_key(
    name: &str,
    common_name: &str,
    organization: &str,
) -> Result<SigningKeyInfo, CoreError> {
    if security::contains_control_chars(name) {
        return Err(CoreError::InvalidInput(
            "Signing key name cannot contain control characters".to_string(),
        ));
    }
    if security::contains_control_chars(common_name) {
        return Err(CoreError::InvalidInput(
            "Certificate common name cannot contain control characters".to_string(),
        ));
    }
    if security::contains_control_chars(organization) {
        return Err(CoreError::InvalidInput(
            "Certificate organization cannot contain control characters".to_string(),
        ));
    }
    let trimmed_name = name.trim();
    if trimmed_name.is_empty() {
        return Err(CoreError::InvalidInput(
            "Signing key name cannot be empty".to_string(),
        ));
    }

    let cn = if common_name.trim().is_empty() {
        trimmed_name
    } else {
        common_name.trim()
    };
    let org = if organization.trim().is_empty() {
        "RS Manager"
    } else {
        organization.trim()
    };

    let dn_str = format!("CN={},O={}", escape_dn_value(cn)?, escape_dn_value(org)?);
    let subject = Name::from_str(&dn_str)
        .map_err(|e| CoreError::InvalidInput(format!("Invalid X.509 subject DN '{dn_str}': {e}")))?;

    let mut rng = rand::rngs::OsRng;
    let private_key = RsaPrivateKey::new(&mut rng, 2048)
        .map_err(|e| CoreError::Archive(format!("Failed to generate RSA-2048 key: {e}")))?;

    let mut serial_bytes = [0u8; 8];
    rng.fill_bytes(&mut serial_bytes);
    serial_bytes[0] &= 0x7f;
    if serial_bytes.iter().all(|&b| b == 0) {
        serial_bytes[7] = 1;
    }
    let serial_number = SerialNumber::new(&serial_bytes)
        .map_err(|e| CoreError::Archive(format!("Failed to build X.509 serial number: {e}")))?;

    // 20-year validity (stays within RFC 5280 UTCTime window for Android compatibility).
    let validity = Validity::from_now(Duration::from_secs(60 * 60 * 24 * 365 * 20))
        .map_err(|e| CoreError::Archive(format!("Failed to construct X.509 validity: {e}")))?;

    let profile = Profile::Leaf {
        issuer: subject.clone(),
        enable_key_agreement: false,
        enable_key_encipherment: false,
    };

    let spki = SubjectPublicKeyInfoOwned::from_key(private_key.to_public_key())
        .map_err(|e| CoreError::Archive(format!("Failed to encode RSA public key: {e}")))?;

    let signer = SigningKey::<Sha256>::new(private_key.clone());
    let builder = CertificateBuilder::new(profile, serial_number, validity, subject, spki, &signer)
        .map_err(|e| CoreError::Archive(format!("Failed to initialize X.509 builder: {e}")))?;
    let cert = builder
        .build::<rsa::pkcs1v15::Signature>()
        .map_err(|e| CoreError::Archive(format!("Failed to self-sign X.509 certificate: {e}")))?;

    let key_pem = private_key
        .to_pkcs8_pem(LineEnding::LF)
        .map_err(|e| CoreError::Archive(format!("Failed to encode private key PEM: {e}")))?;
    let cert_pem = cert
        .to_pem(LineEnding::LF)
        .map_err(|e| CoreError::Archive(format!("Failed to encode certificate PEM: {e}")))?;
    let cert_der = cert
        .to_der()
        .map_err(|e| CoreError::Archive(format!("Failed to DER-encode certificate: {e}")))?;

    let info = SigningKeyInfo {
        id: generate_key_id(trimmed_name),
        name: trimmed_name.to_string(),
        subject: cert.tbs_certificate.subject.to_string(),
        sha256_fingerprint: hex_lower(&Sha256::digest(&cert_der)),
        created_unix: now_unix_secs(),
        is_builtin: false,
    };

    let _guard = keystore_lock()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    write_key_entry_unlocked(&info, key_pem.as_str(), &cert_pem)?;
    Ok(info)
}

/// Validates and imports an existing RSA private key PEM + X.509 certificate PEM pair.
pub fn import_signing_key(
    name: &str,
    key_pem: &str,
    cert_pem: &str,
) -> Result<SigningKeyInfo, CoreError> {
    if security::contains_control_chars(name) {
        return Err(CoreError::InvalidInput(
            "Signing key name cannot contain control characters".to_string(),
        ));
    }
    let trimmed_name = name.trim();
    if trimmed_name.is_empty() {
        return Err(CoreError::InvalidInput(
            "Signing key name cannot be empty".to_string(),
        ));
    }

    let (subject, sha256_fingerprint) = parse_and_verify_keypair(key_pem, cert_pem)?;

    let info = SigningKeyInfo {
        id: generate_key_id(trimmed_name),
        name: trimmed_name.to_string(),
        subject,
        sha256_fingerprint,
        created_unix: now_unix_secs(),
        is_builtin: false,
    };

    let _guard = keystore_lock()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    write_key_entry_unlocked(&info, key_pem, cert_pem)?;
    Ok(info)
}

/// Deletes a user signing key by its `id`. Refuses to delete the built-in key.
pub fn delete_signing_key(id: &str) -> Result<(), CoreError> {
    let valid_id = validate_key_id(id)?;
    if valid_id == BUILTIN_KEY_ID {
        return Err(CoreError::InvalidInput(
            "Cannot delete the built-in signing key".to_string(),
        ));
    }

    let _guard = keystore_lock()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let root = keystores_root_dir()?;
    security::reject_symlink(&root)?;
    let dir = root.join(valid_id);
    match fs::symlink_metadata(&dir) {
        Ok(meta) => {
            if meta.file_type().is_symlink() {
                return Err(CoreError::PermissionDenied(format!(
                    "Refusing to delete symlinked signing key directory: {}",
                    dir.display()
                )));
            }
            if !meta.is_dir() {
                return Err(CoreError::NotFound(format!(
                    "Signing key '{valid_id}' not found"
                )));
            }
        }
        Err(e) if e.kind() == ErrorKind::NotFound => {
            return Err(CoreError::NotFound(format!(
                "Signing key '{valid_id}' not found"
            )));
        }
        Err(e) => return Err(map_io_err(e, &dir)),
    }
    fs::remove_dir_all(&dir).map_err(|e| map_io_err(e, &dir))?;
    Ok(())
}

/// Signs and zipaligns an APK using either the built-in signing key (`"builtin-rs-manager"`)
/// or a persisted user signing key referenced by `key_id`.
pub fn sign_apk_with_key_id(
    apk_path: &str,
    output_path: Option<&str>,
    key_id: &str,
) -> Result<ApkSignResult, CoreError> {
    if security::contains_control_chars(key_id) {
        return Err(CoreError::InvalidInput(
            "Signing key ID cannot contain control characters".to_string(),
        ));
    }
    let trimmed_id = key_id.trim();
    if trimmed_id.is_empty() || trimmed_id == BUILTIN_KEY_ID {
        return sign::sign_and_align_apk(apk_path, output_path, None, None);
    }

    let valid_id = validate_key_id(trimmed_id)?;
    let (key_pem, cert_pem) = {
        let _guard = keystore_lock()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let root = keystores_root_dir()?;
        security::reject_symlink(&root)?;
        let dir = root.join(valid_id);
        match fs::symlink_metadata(&dir) {
            Ok(meta) => {
                if meta.file_type().is_symlink() {
                    return Err(CoreError::PermissionDenied(format!(
                        "Refusing to read symlinked signing key directory: {}",
                        dir.display()
                    )));
                }
                if !meta.is_dir() {
                    return Err(CoreError::NotFound(format!(
                        "Signing key '{valid_id}' not found"
                    )));
                }
            }
            Err(e) if e.kind() == ErrorKind::NotFound => {
                return Err(CoreError::NotFound(format!(
                    "Signing key '{valid_id}' not found"
                )));
            }
            Err(e) => return Err(map_io_err(e, &dir)),
        }
        let key_path = dir.join("key.pem");
        let cert_path = dir.join("cert.pem");
        let key_pem = security::read_private_file_zeroizing(&key_path, MAX_KEYSTORE_PEM_BYTES)?;
        let cert_pem =
            security::read_private_file_to_string_limited(&cert_path, MAX_KEYSTORE_PEM_BYTES)?;
        (key_pem, cert_pem)
    };

    // Defense-in-depth: re-verify key strength and key/cert match before signing.
    parse_and_verify_keypair(key_pem.as_str(), &cert_pem)?;

    sign::sign_and_align_apk(apk_path, output_path, Some(key_pem.as_str()), Some(&cert_pem))
}
