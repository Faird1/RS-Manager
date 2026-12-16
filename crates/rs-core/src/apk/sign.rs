use std::collections::HashSet;
use std::io::{Cursor, ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::str::FromStr;
use std::sync::OnceLock;
use std::time::Duration;

use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine as _;
use der::asn1::ObjectIdentifier;
use der::{DecodePem, Encode};
use pkcs8::DecodePrivateKey;
use rand::RngCore;
use rsa::pkcs1::DecodeRsaPrivateKey;
use rsa::pkcs1v15::SigningKey;
use rsa::RsaPrivateKey;
use sha2::{Digest, Sha256};
use signature::{SignatureEncoding, Signer};
use x509_cert::builder::{Builder as _, CertificateBuilder, Profile};
use x509_cert::name::Name;
use x509_cert::serial_number::SerialNumber;
use x509_cert::spki::SubjectPublicKeyInfoOwned;
use x509_cert::time::Validity;
use x509_cert::Certificate;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

use crate::error::CoreError;
use crate::models::{ApkSignResult, InstalledAppEntry};

// ZIP record signatures (little-endian).
const LFH_SIG: u32 = 0x0403_4b50;
const CD_SIG: u32 = 0x0201_4b50;
const EOCD_SIG: u32 = 0x0605_4b50;

// Android ZIP alignment extra field ID (used by zipflinger / bundletool).
const ANDROID_ALIGNMENT_EXTRA_ID: u16 = 0xd935;

// Android APK Signature Scheme v2 constants.
const APK_SIG_BLOCK_MAGIC: &[u8; 16] = b"APK Sig Block 42";
const APK_SIGNATURE_SCHEME_V2_BLOCK_ID: u32 = 0x7109_871a;
const SIG_ALGO_RSA_PKCS1_V1_5_WITH_SHA256: u32 = 0x0103;
const V2_CHUNK_SIZE: usize = 1024 * 1024;
const V2_CHUNK_PREFIX: u8 = 0xa5;
const V2_TOP_LEVEL_PREFIX: u8 = 0x5a;

// PKCS#7 / CMS OIDs for v1 JAR signature block.
const OID_PKCS7_DATA: &str = "1.2.840.113549.1.7.1";
const OID_PKCS7_SIGNED_DATA: &str = "1.2.840.113549.1.7.2";
const OID_SHA256: &str = "2.16.840.1.101.3.4.2.1";
const OID_RSA_ENCRYPTION: &str = "1.2.840.113549.1.1.1";

#[derive(Clone)]
struct SigningMaterial {
    private_key: RsaPrivateKey,
    cert: Certificate,
    cert_der: Vec<u8>,
    spki_der: Vec<u8>,
    cert_sha256: String,
}

static DEFAULT_SIGNING_MATERIAL: OnceLock<Result<SigningMaterial, String>> = OnceLock::new();

#[derive(Debug, Clone)]
struct ZipEocd {
    offset: usize,
    cd_size: usize,
    cd_offset: usize,
    comment: Vec<u8>,
}

fn map_io_err(err: std::io::Error, path: &Path) -> CoreError {
    match err.kind() {
        ErrorKind::NotFound => CoreError::NotFound(format!("{}: {err}", path.display())),
        ErrorKind::PermissionDenied => {
            CoreError::PermissionDenied(format!("{}: {err}", path.display()))
        }
        ErrorKind::AlreadyExists => CoreError::AlreadyExists(format!("{}: {err}", path.display())),
        _ => CoreError::Io(err),
    }
}

fn read_u16_le(data: &[u8], offset: usize) -> Result<u16, CoreError> {
    let slice = data
        .get(offset..offset + 2)
        .ok_or_else(|| CoreError::Archive("Unexpected EOF while reading ZIP u16".to_string()))?;
    Ok(u16::from_le_bytes([slice[0], slice[1]]))
}

fn read_u32_le(data: &[u8], offset: usize) -> Result<u32, CoreError> {
    let slice = data
        .get(offset..offset + 4)
        .ok_or_else(|| CoreError::Archive("Unexpected EOF while reading ZIP u32".to_string()))?;
    Ok(u32::from_le_bytes([slice[0], slice[1], slice[2], slice[3]]))
}

fn find_eocd(data: &[u8]) -> Result<ZipEocd, CoreError> {
    if data.len() < 22 {
        return Err(CoreError::Archive(
            "Input is too small to be a valid ZIP archive".to_string(),
        ));
    }
    let min_offset = data.len().saturating_sub(22 + u16::MAX as usize);
    let mut pos = data.len() - 22;
    loop {
        if read_u32_le(data, pos)? == EOCD_SIG {
            let comment_len = read_u16_le(data, pos + 20)? as usize;
            if pos + 22 + comment_len == data.len() {
                let cd_size = read_u32_le(data, pos + 12)? as usize;
                let cd_offset = read_u32_le(data, pos + 16)? as usize;
                let comment = data[pos + 22..].to_vec();
                return Ok(ZipEocd {
                    offset: pos,
                    cd_size,
                    cd_offset,
                    comment,
                });
            }
        }
        if pos == min_offset {
            break;
        }
        pos -= 1;
    }
    Err(CoreError::Archive(
        "ZIP End of Central Directory (EOCD) record not found".to_string(),
    ))
}

/// Strips any prior alignment padding (either Android `0xd935` extra fields or all-zero padding)
/// from a ZIP local-header extra field so repeated zipalign passes remain idempotent.
fn strip_alignment_padding(extra: &[u8]) -> Vec<u8> {
    if extra.is_empty() || extra.iter().all(|&b| b == 0) {
        return Vec::new();
    }
    let mut cleaned = Vec::with_capacity(extra.len());
    let mut i = 0usize;
    while i + 4 <= extra.len() {
        let header_id = u16::from_le_bytes([extra[i], extra[i + 1]]);
        let data_size = u16::from_le_bytes([extra[i + 2], extra[i + 3]]) as usize;
        if i + 4 + data_size > extra.len() {
            // Trailing non-TLV bytes: drop if all zeros, otherwise keep as-is.
            if extra[i..].iter().any(|&b| b != 0) {
                cleaned.extend_from_slice(&extra[i..]);
            }
            return cleaned;
        }
        if header_id != ANDROID_ALIGNMENT_EXTRA_ID {
            cleaned.extend_from_slice(&extra[i..i + 4 + data_size]);
        }
        i += 4 + data_size;
    }
    if i < extra.len() && extra[i..].iter().any(|&b| b != 0) {
        cleaned.extend_from_slice(&extra[i..]);
    }
    cleaned
}

/// Builds a valid Android `0xd935` ZIP alignment extra field so that
/// `(current_data_offset + pad.len()) % alignment == 0`.
fn build_alignment_extra(alignment: usize, current_data_offset: usize) -> Vec<u8> {
    if alignment <= 1 {
        return Vec::new();
    }
    let rem = current_data_offset % alignment;
    if rem == 0 {
        return Vec::new();
    }
    // Android 0xd935 extra field layout:
    //   u16 id (0xd935) + u16 data_size (>= 2) + u16 alignment + zero padding bytes
    // Total overhead is at least 6 bytes.
    let mut pad_total = alignment - rem;
    while pad_total < 6 {
        pad_total += alignment;
    }
    let data_size = (pad_total - 4) as u16;
    let align_u16 = u16::try_from(alignment).unwrap_or(4);
    let mut buf = vec![0u8; pad_total];
    buf[0..2].copy_from_slice(&ANDROID_ALIGNMENT_EXTRA_ID.to_le_bytes());
    buf[2..4].copy_from_slice(&data_size.to_le_bytes());
    buf[4..6].copy_from_slice(&align_u16.to_le_bytes());
    buf
}

/// Pure-Rust ZIP alignment compatible with Android `zipalign`:
/// aligns uncompressed ZIP entry data offsets to 4 bytes (and uncompressed `*.so`
/// native shared libraries to 4096 bytes) using ZIP local-header extra-field padding,
/// rewriting Central Directory local header offsets and EOCD accurately.
/// Any pre-existing APK Signing Block between entries and the Central Directory is stripped.
pub fn zipalign_zip_bytes(input_zip: &[u8]) -> Result<Vec<u8>, CoreError> {
    let eocd = find_eocd(input_zip)?;
    let cd_end = eocd
        .cd_offset
        .checked_add(eocd.cd_size)
        .ok_or_else(|| CoreError::Archive("ZIP Central Directory range overflow".to_string()))?;
    if cd_end > eocd.offset || cd_end > input_zip.len() {
        return Err(CoreError::Archive(
            "ZIP Central Directory extends past EOCD".to_string(),
        ));
    }

    let mut out = Vec::with_capacity(input_zip.len() + 8192);
    let mut new_cd = Vec::with_capacity(eocd.cd_size);

    let mut cd_pos = eocd.cd_offset;
    let mut entry_count: u16 = 0;

    while cd_pos < cd_end {
        if cd_pos + 46 > cd_end {
            return Err(CoreError::Archive(
                "Truncated ZIP Central Directory entry".to_string(),
            ));
        }
        if read_u32_le(input_zip, cd_pos)? != CD_SIG {
            return Err(CoreError::Archive(format!(
                "Invalid ZIP Central Directory signature at offset {cd_pos}"
            )));
        }

        let cd_flags = read_u16_le(input_zip, cd_pos + 8)?;
        let compression_method = read_u16_le(input_zip, cd_pos + 10)?;
        let crc32 = read_u32_le(input_zip, cd_pos + 16)?;
        let comp_size = read_u32_le(input_zip, cd_pos + 20)?;
        let uncomp_size = read_u32_le(input_zip, cd_pos + 24)?;
        let cd_name_len = read_u16_le(input_zip, cd_pos + 28)? as usize;
        let cd_extra_len = read_u16_le(input_zip, cd_pos + 30)? as usize;
        let cd_comment_len = read_u16_le(input_zip, cd_pos + 32)? as usize;
        let old_lfh_offset = read_u32_le(input_zip, cd_pos + 42)? as usize;

        let cd_entry_len = 46 + cd_name_len + cd_extra_len + cd_comment_len;
        if cd_pos + cd_entry_len > cd_end {
            return Err(CoreError::Archive(
                "ZIP Central Directory entry extends past CD end".to_string(),
            ));
        }

        let name_bytes = &input_zip[cd_pos + 46..cd_pos + 46 + cd_name_len];
        let name_str = String::from_utf8_lossy(name_bytes);

        // Parse corresponding Local File Header.
        if old_lfh_offset + 30 > input_zip.len() {
            return Err(CoreError::Archive(format!(
                "Truncated ZIP Local File Header for '{name_str}'"
            )));
        }
        if read_u32_le(input_zip, old_lfh_offset)? != LFH_SIG {
            return Err(CoreError::Archive(format!(
                "Invalid ZIP Local File Header signature for '{name_str}' at offset {old_lfh_offset}"
            )));
        }

        let lfh_flags = read_u16_le(input_zip, old_lfh_offset + 6)?;
        let lfh_name_len = read_u16_le(input_zip, old_lfh_offset + 26)? as usize;
        let lfh_extra_len = read_u16_le(input_zip, old_lfh_offset + 28)? as usize;

        let lfh_name_start = old_lfh_offset + 30;
        let lfh_extra_start = lfh_name_start + lfh_name_len;
        let data_start = lfh_extra_start + lfh_extra_len;
        let data_end = data_start
            .checked_add(comp_size as usize)
            .ok_or_else(|| CoreError::Archive("ZIP entry data offset overflow".to_string()))?;
        if data_end > input_zip.len() {
            return Err(CoreError::Archive(format!(
                "ZIP entry data for '{name_str}' extends past archive end"
            )));
        }

        let lfh_name = &input_zip[lfh_name_start..lfh_extra_start];
        let lfh_extra = &input_zip[lfh_extra_start..data_start];
        let entry_data = &input_zip[data_start..data_end];

        let new_lfh_offset = u32::try_from(out.len()).map_err(|_| {
            CoreError::Archive("Output ZIP exceeds 4 GiB standard ZIP limit".to_string())
        })?;

        let mut new_extra = strip_alignment_padding(lfh_extra);
        let is_uncompressed_file = compression_method == 0 && !name_str.ends_with('/');
        if is_uncompressed_file {
            let alignment = if name_str.to_ascii_lowercase().ends_with(".so") {
                4096usize
            } else {
                4usize
            };
            let base_data_offset = out.len() + 30 + lfh_name.len() + new_extra.len();
            let pad = build_alignment_extra(alignment, base_data_offset);
            new_extra.extend_from_slice(&pad);
        }

        let new_extra_len = u16::try_from(new_extra.len()).map_err(|_| {
            CoreError::Archive(format!(
                "Extra field too large after zipalign for '{name_str}'"
            ))
        })?;

        // Build rewritten Local File Header (clear data-descriptor flag bit 3 and embed exact CRC/sizes).
        let mut lfh_header = [0u8; 30];
        lfh_header.copy_from_slice(&input_zip[old_lfh_offset..old_lfh_offset + 30]);
        let clean_lfh_flags = lfh_flags & !0x0008;
        lfh_header[6..8].copy_from_slice(&clean_lfh_flags.to_le_bytes());
        lfh_header[14..18].copy_from_slice(&crc32.to_le_bytes());
        lfh_header[18..22].copy_from_slice(&comp_size.to_le_bytes());
        lfh_header[22..26].copy_from_slice(&uncomp_size.to_le_bytes());
        lfh_header[28..30].copy_from_slice(&new_extra_len.to_le_bytes());

        out.extend_from_slice(&lfh_header);
        out.extend_from_slice(lfh_name);
        out.extend_from_slice(&new_extra);
        out.extend_from_slice(entry_data);

        // Build updated Central Directory entry.
        let mut cd_entry = input_zip[cd_pos..cd_pos + cd_entry_len].to_vec();
        let clean_cd_flags = cd_flags & !0x0008;
        cd_entry[8..10].copy_from_slice(&clean_cd_flags.to_le_bytes());
        cd_entry[42..46].copy_from_slice(&new_lfh_offset.to_le_bytes());
        new_cd.extend_from_slice(&cd_entry);

        cd_pos += cd_entry_len;
        entry_count = entry_count.checked_add(1).ok_or_else(|| {
            CoreError::Archive("ZIP archive exceeds 65535 entry limit".to_string())
        })?;
    }

    let new_cd_offset = u32::try_from(out.len()).map_err(|_| {
        CoreError::Archive("Output ZIP exceeds 4 GiB standard ZIP limit".to_string())
    })?;
    let new_cd_size = u32::try_from(new_cd.len()).map_err(|_| {
        CoreError::Archive("ZIP Central Directory exceeds 4 GiB limit".to_string())
    })?;

    out.extend_from_slice(&new_cd);

    // Emit updated EOCD.
    let comment_len = u16::try_from(eocd.comment.len()).unwrap_or(0);
    out.extend_from_slice(&EOCD_SIG.to_le_bytes());
    out.extend_from_slice(&0u16.to_le_bytes()); // disk number
    out.extend_from_slice(&0u16.to_le_bytes()); // disk with CD start
    out.extend_from_slice(&entry_count.to_le_bytes());
    out.extend_from_slice(&entry_count.to_le_bytes());
    out.extend_from_slice(&new_cd_size.to_le_bytes());
    out.extend_from_slice(&new_cd_offset.to_le_bytes());
    out.extend_from_slice(&comment_len.to_le_bytes());
    out.extend_from_slice(&eocd.comment[..comment_len as usize]);

    Ok(out)
}

fn hex_lower(bytes: &[u8]) -> String {
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        use std::fmt::Write as _;
        let _ = write!(&mut s, "{b:02x}");
    }
    s
}

fn build_material_from_parts(
    private_key: RsaPrivateKey,
    cert: Certificate,
) -> Result<SigningMaterial, CoreError> {
    let cert_der = cert
        .to_der()
        .map_err(|e| CoreError::Archive(format!("Failed to DER-encode X.509 certificate: {e}")))?;
    let spki_der = cert
        .tbs_certificate
        .subject_public_key_info
        .to_der()
        .map_err(|e| {
            CoreError::Archive(format!("Failed to DER-encode SubjectPublicKeyInfo: {e}"))
        })?;
    let cert_sha256 = hex_lower(&Sha256::digest(&cert_der));
    Ok(SigningMaterial {
        private_key,
        cert,
        cert_der,
        spki_der,
        cert_sha256,
    })
}

fn generate_default_signing_material() -> Result<SigningMaterial, String> {
    let mut rng = rand::rngs::OsRng;
    let private_key = RsaPrivateKey::new(&mut rng, 2048)
        .map_err(|e| format!("Failed to generate RSA-2048 private key: {e}"))?;

    let mut serial_bytes = [0u8; 8];
    rng.fill_bytes(&mut serial_bytes);
    // Ensure positive non-zero ASN.1 INTEGER serial number.
    serial_bytes[0] &= 0x7f;
    if serial_bytes.iter().all(|&b| b == 0) {
        serial_bytes[7] = 1;
    }
    let serial_number = SerialNumber::new(&serial_bytes)
        .map_err(|e| format!("Failed to build X.509 serial number: {e}"))?;

    // 20-year validity (stays inside RFC 5280 UTCTime window for maximum Android compatibility).
    let validity = Validity::from_now(Duration::from_secs(60 * 60 * 24 * 365 * 20))
        .map_err(|e| format!("Failed to construct X.509 validity: {e}"))?;

    let subject = Name::from_str("CN=RS Manager,O=RS Manager,C=US")
        .map_err(|e| format!("Failed to build X.509 subject DN: {e}"))?;
    let profile = Profile::Leaf {
        issuer: subject.clone(),
        enable_key_agreement: false,
        enable_key_encipherment: false,
    };

    let public_key = private_key.to_public_key();
    let spki = SubjectPublicKeyInfoOwned::from_key(public_key)
        .map_err(|e| format!("Failed to encode RSA SubjectPublicKeyInfo: {e}"))?;

    let signer = SigningKey::<Sha256>::new(private_key.clone());
    let builder = CertificateBuilder::new(profile, serial_number, validity, subject, spki, &signer)
        .map_err(|e| format!("Failed to initialize X.509 CertificateBuilder: {e}"))?;
    let cert = builder
        .build::<rsa::pkcs1v15::Signature>()
        .map_err(|e| format!("Failed to self-sign X.509 v3 certificate: {e}"))?;

    build_material_from_parts(private_key, cert).map_err(|e| e.to_string())
}

fn load_or_generate_signing_material(
    key_pem: Option<&str>,
    cert_pem: Option<&str>,
) -> Result<SigningMaterial, CoreError> {
    match (key_pem, cert_pem) {
        (Some(k_pem), Some(c_pem)) => {
            let private_key = RsaPrivateKey::from_pkcs8_pem(k_pem)
                .or_else(|_| RsaPrivateKey::from_pkcs1_pem(k_pem))
                .map_err(|e| {
                    CoreError::InvalidInput(format!("Invalid RSA private key PEM: {e}"))
                })?;
            let cert = Certificate::from_pem(c_pem).map_err(|e| {
                CoreError::InvalidInput(format!("Invalid X.509 certificate PEM: {e}"))
            })?;
            build_material_from_parts(private_key, cert)
        }
        (None, None) => {
            let cached = DEFAULT_SIGNING_MATERIAL.get_or_init(generate_default_signing_material);
            cached
                .clone()
                .map_err(|e| CoreError::Archive(format!("Default signing key error: {e}")))
        }
        _ => Err(CoreError::InvalidInput(
            "Both key_pem and cert_pem must be provided together, or both omitted".to_string(),
        )),
    }
}

pub(crate) fn builtin_signing_key_meta() -> Result<(String, String), CoreError> {
    let material = load_or_generate_signing_material(None, None)?;
    Ok((
        material.cert.tbs_certificate.subject.to_string(),
        material.cert_sha256,
    ))
}

fn is_v1_signature_entry(name: &str) -> bool {
    let upper = name.to_ascii_uppercase();
    let Some(rest) = upper.strip_prefix("META-INF/") else {
        return false;
    };
    if rest.contains('/') {
        return false;
    }
    rest == "MANIFEST.MF"
        || rest.ends_with(".SF")
        || rest.ends_with(".RSA")
        || rest.ends_with(".DSA")
        || rest.ends_with(".EC")
        || rest.starts_with("SIG-")
}

/// Appends a JAR manifest / SF attribute with RFC-compliant 72-byte UTF-8 line wrapping and CRLF.
fn append_jar_attr(out: &mut String, key: &str, value: &str) {
    let full = format!("{key}: {value}");
    if full.len() <= 70 {
        out.push_str(&full);
        out.push_str("\r\n");
        return;
    }

    let mut remaining = full.as_str();
    let mut is_first = true;
    while !remaining.is_empty() {
        let limit = if is_first { 70 } else { 69 };
        if !is_first {
            out.push(' ');
        }
        if remaining.len() <= limit {
            out.push_str(remaining);
            out.push_str("\r\n");
            break;
        }
        let mut split_at = limit;
        while split_at > 0 && !remaining.is_char_boundary(split_at) {
            split_at -= 1;
        }
        if split_at == 0 {
            // Single char wider than limit (impossible for UTF-8 <= 4 bytes, guard anyway).
            split_at = remaining
                .chars()
                .next()
                .map(|c| c.len_utf8())
                .unwrap_or(remaining.len());
        }
        out.push_str(&remaining[..split_at]);
        out.push_str("\r\n");
        remaining = &remaining[split_at..];
        is_first = false;
    }
}

fn der_tlv(tag: u8, content: &[u8]) -> Vec<u8> {
    let len = content.len();
    let mut out = Vec::with_capacity(1 + 5 + len);
    out.push(tag);
    if len < 0x80 {
        out.push(len as u8);
    } else if len <= 0xff {
        out.push(0x81);
        out.push(len as u8);
    } else if len <= 0xffff {
        out.push(0x82);
        out.extend_from_slice(&(len as u16).to_be_bytes());
    } else if len <= 0x00ff_ffff {
        out.push(0x83);
        let b = (len as u32).to_be_bytes();
        out.extend_from_slice(&b[1..4]);
    } else {
        out.push(0x84);
        out.extend_from_slice(&(len as u32).to_be_bytes());
    }
    out.extend_from_slice(content);
    out
}

fn der_oid(oid: &str) -> Result<Vec<u8>, CoreError> {
    let parsed = ObjectIdentifier::new(oid)
        .map_err(|e| CoreError::Archive(format!("Invalid OID {oid}: {e}")))?;
    parsed
        .to_der()
        .map_err(|e| CoreError::Archive(format!("Failed to DER-encode OID {oid}: {e}")))
}

fn der_alg_id(oid: &str) -> Result<Vec<u8>, CoreError> {
    let mut body = der_oid(oid)?;
    body.extend_from_slice(&[0x05, 0x00]); // ASN.1 NULL parameters
    Ok(der_tlv(0x30, &body))
}

/// Constructs a DER-encoded PKCS#7 / CMS `ContentInfo { SignedData }` detached signature block
/// for `META-INF/RSMGR.RSA`.
fn build_pkcs7_signed_data(
    cert: &Certificate,
    cert_der: &[u8],
    signature_bytes: &[u8],
) -> Result<Vec<u8>, CoreError> {
    let version_one = [0x02u8, 0x01, 0x01];
    let sha256_alg = der_alg_id(OID_SHA256)?;
    let rsa_alg = der_alg_id(OID_RSA_ENCRYPTION)?;

    // digestAlgorithms ::= SET OF AlgorithmIdentifier
    let digest_algorithms = der_tlv(0x31, &sha256_alg);

    // encapContentInfo ::= SEQUENCE { eContentType OID id-data } (detached)
    let data_oid = der_oid(OID_PKCS7_DATA)?;
    let encap_content_info = der_tlv(0x30, &data_oid);

    // certificates ::= [0] IMPLICIT CertificateSet (raw X.509 DER inside 0xA0)
    let certificates = der_tlv(0xa0, cert_der);

    // IssuerAndSerialNumber ::= SEQUENCE { issuer Name, serialNumber CertificateSerialNumber }
    let issuer_der = cert
        .tbs_certificate
        .issuer
        .to_der()
        .map_err(|e| CoreError::Archive(format!("Failed to DER-encode cert issuer: {e}")))?;
    let serial_der = cert
        .tbs_certificate
        .serial_number
        .to_der()
        .map_err(|e| CoreError::Archive(format!("Failed to DER-encode cert serial: {e}")))?;
    let mut issuer_and_serial_body = Vec::with_capacity(issuer_der.len() + serial_der.len());
    issuer_and_serial_body.extend_from_slice(&issuer_der);
    issuer_and_serial_body.extend_from_slice(&serial_der);
    let issuer_and_serial = der_tlv(0x30, &issuer_and_serial_body);

    // SignerInfo ::= SEQUENCE { version, sid, digestAlgorithm, signatureAlgorithm, signature }
    let sig_octet = der_tlv(0x04, signature_bytes);
    let mut signer_info_body = Vec::new();
    signer_info_body.extend_from_slice(&version_one);
    signer_info_body.extend_from_slice(&issuer_and_serial);
    signer_info_body.extend_from_slice(&sha256_alg);
    signer_info_body.extend_from_slice(&rsa_alg);
    signer_info_body.extend_from_slice(&sig_octet);
    let signer_info = der_tlv(0x30, &signer_info_body);

    // signerInfos ::= SET OF SignerInfo
    let signer_infos = der_tlv(0x31, &signer_info);

    // SignedData ::= SEQUENCE { version, digestAlgorithms, encapContentInfo, [0] certs, signerInfos }
    let mut signed_data_body = Vec::new();
    signed_data_body.extend_from_slice(&version_one);
    signed_data_body.extend_from_slice(&digest_algorithms);
    signed_data_body.extend_from_slice(&encap_content_info);
    signed_data_body.extend_from_slice(&certificates);
    signed_data_body.extend_from_slice(&signer_infos);
    let signed_data = der_tlv(0x30, &signed_data_body);

    // ContentInfo ::= SEQUENCE { contentType id-signedData, content [0] EXPLICIT SignedData }
    let signed_data_oid = der_oid(OID_PKCS7_SIGNED_DATA)?;
    let explicit_content = der_tlv(0xa0, &signed_data);
    let mut content_info_body = Vec::with_capacity(signed_data_oid.len() + explicit_content.len());
    content_info_body.extend_from_slice(&signed_data_oid);
    content_info_body.extend_from_slice(&explicit_content);
    Ok(der_tlv(0x30, &content_info_body))
}

/// Strips prior v1 signature files, writes fresh `META-INF/MANIFEST.MF`, `META-INF/RSMGR.SF`,
/// and `META-INF/RSMGR.RSA`, and returns the v1-signed ZIP bytes.
fn build_v1_signed_zip(
    input_zip: &[u8],
    material: &SigningMaterial,
) -> Result<Vec<u8>, CoreError> {
    let mut archive = ZipArchive::new(Cursor::new(input_zip))
        .map_err(|e| CoreError::Archive(format!("Failed to open APK ZIP: {e}")))?;

    let mut out_cursor = Cursor::new(Vec::with_capacity(input_zip.len() + 16_384));
    let mut writer = ZipWriter::new(&mut out_cursor);

    let mut manifest_entries: Vec<(String, String)> = Vec::new();

    for i in 0..archive.len() {
        let mut entry = archive
            .by_index(i)
            .map_err(|e| CoreError::Archive(format!("Failed to read APK entry #{i}: {e}")))?;
        let name = entry.name().to_string();
        if is_v1_signature_entry(&name) {
            continue;
        }

        if entry.is_dir() || name.ends_with('/') {
            let dir_opts = SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
            writer
                .add_directory(&name, dir_opts)
                .map_err(|e| CoreError::Archive(format!("Failed to write dir '{name}': {e}")))?;
            continue;
        }

        let mut data = Vec::with_capacity(entry.size() as usize);
        entry
            .read_to_end(&mut data)
            .map_err(|e| CoreError::Archive(format!("Failed to read '{name}' bytes: {e}")))?;

        let digest_b64 = BASE64_STANDARD.encode(Sha256::digest(&data));
        manifest_entries.push((name.clone(), digest_b64));

        // Preserve Stored vs Deflated; enforce Stored for uncompressed-preferred `.arsc` / `.so`
        // when already stored, and keep Deflated for everything else.
        let method = match entry.compression() {
            CompressionMethod::Stored => CompressionMethod::Stored,
            _ => CompressionMethod::Deflated,
        };
        let options = SimpleFileOptions::default().compression_method(method);
        writer
            .start_file(&name, options)
            .map_err(|e| CoreError::Archive(format!("Failed to start entry '{name}': {e}")))?;
        writer
            .write_all(&data)
            .map_err(|e| CoreError::Archive(format!("Failed to write entry '{name}': {e}")))?;
    }

    // Build META-INF/MANIFEST.MF
    let mut manifest_main = String::new();
    append_jar_attr(&mut manifest_main, "Manifest-Version", "1.0");
    append_jar_attr(
        &mut manifest_main,
        "Created-By",
        "RS Manager Pure-Rust APK Signer",
    );
    manifest_main.push_str("\r\n");

    let mut manifest_full = manifest_main.clone();
    let mut manifest_sections: Vec<(String, String)> = Vec::with_capacity(manifest_entries.len());

    for (name, sha256_b64) in &manifest_entries {
        let mut section = String::new();
        append_jar_attr(&mut section, "Name", name);
        append_jar_attr(&mut section, "SHA-256-Digest", sha256_b64);
        section.push_str("\r\n");
        manifest_full.push_str(&section);
        manifest_sections.push((name.clone(), section));
    }

    // Build META-INF/RSMGR.SF
    let manifest_digest_b64 = BASE64_STANDARD.encode(Sha256::digest(manifest_full.as_bytes()));
    let manifest_main_digest_b64 = BASE64_STANDARD.encode(Sha256::digest(manifest_main.as_bytes()));

    let mut sf_full = String::new();
    append_jar_attr(&mut sf_full, "Signature-Version", "1.0");
    append_jar_attr(
        &mut sf_full,
        "Created-By",
        "RS Manager Pure-Rust APK Signer",
    );
    append_jar_attr(&mut sf_full, "SHA-256-Digest-Manifest", &manifest_digest_b64);
    append_jar_attr(
        &mut sf_full,
        "SHA-256-Digest-Manifest-Main-Attributes",
        &manifest_main_digest_b64,
    );
    // Inform Android verifiers that APK Signature Scheme v2 is also present (anti-downgrade).
    append_jar_attr(&mut sf_full, "X-Android-APK-Signed", "2");
    sf_full.push_str("\r\n");

    for (name, section) in &manifest_sections {
        let section_digest_b64 = BASE64_STANDARD.encode(Sha256::digest(section.as_bytes()));
        append_jar_attr(&mut sf_full, "Name", name);
        append_jar_attr(&mut sf_full, "SHA-256-Digest", &section_digest_b64);
        sf_full.push_str("\r\n");
    }

    // Sign META-INF/RSMGR.SF with RSA-PKCS1v15-SHA256 and wrap in DER PKCS#7 SignedData.
    let signing_key = SigningKey::<Sha256>::new(material.private_key.clone());
    let sf_sig = signing_key.sign(sf_full.as_bytes());
    let rsa_block = build_pkcs7_signed_data(&material.cert, &material.cert_der, &sf_sig.to_bytes())?;

    let meta_opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
    writer
        .start_file("META-INF/MANIFEST.MF", meta_opts)
        .map_err(|e| CoreError::Archive(format!("Failed to write MANIFEST.MF: {e}")))?;
    writer
        .write_all(manifest_full.as_bytes())
        .map_err(|e| CoreError::Archive(format!("Failed to write MANIFEST.MF data: {e}")))?;

    writer
        .start_file("META-INF/RSMGR.SF", meta_opts)
        .map_err(|e| CoreError::Archive(format!("Failed to write RSMGR.SF: {e}")))?;
    writer
        .write_all(sf_full.as_bytes())
        .map_err(|e| CoreError::Archive(format!("Failed to write RSMGR.SF data: {e}")))?;

    writer
        .start_file("META-INF/RSMGR.RSA", meta_opts)
        .map_err(|e| CoreError::Archive(format!("Failed to write RSMGR.RSA: {e}")))?;
    writer
        .write_all(&rsa_block)
        .map_err(|e| CoreError::Archive(format!("Failed to write RSMGR.RSA data: {e}")))?;

    writer
        .finish()
        .map_err(|e| CoreError::Archive(format!("Failed to finalize v1-signed ZIP: {e}")))?;

    Ok(out_cursor.into_inner())
}

fn push_u32_lp(dst: &mut Vec<u8>, bytes: &[u8]) -> Result<(), CoreError> {
    let len = u32::try_from(bytes.len()).map_err(|_| {
        CoreError::Archive("APK v2 signing block field exceeds u32 length".to_string())
    })?;
    dst.extend_from_slice(&len.to_le_bytes());
    dst.extend_from_slice(bytes);
    Ok(())
}

/// Computes the 2-level 1 MiB-chunked SHA-256 content digest specified by
/// Android APK Signature Scheme v2 (`0xa5` chunk prefix, `0x5a` top-level prefix).
fn compute_v2_content_digest_sha256(sections: &[&[u8]]) -> Result<[u8; 32], CoreError> {
    let mut chunk_digests: Vec<[u8; 32]> = Vec::new();
    for section in sections {
        for chunk in section.chunks(V2_CHUNK_SIZE) {
            let chunk_len = u32::try_from(chunk.len()).map_err(|_| {
                CoreError::Archive("APK v2 chunk size exceeds u32".to_string())
            })?;
            let mut hasher = Sha256::new();
            hasher.update([V2_CHUNK_PREFIX]);
            hasher.update(chunk_len.to_le_bytes());
            hasher.update(chunk);
            let digest: [u8; 32] = hasher.finalize().into();
            chunk_digests.push(digest);
        }
    }

    let total_chunks = u32::try_from(chunk_digests.len()).map_err(|_| {
        CoreError::Archive("APK v2 chunk count exceeds u32".to_string())
    })?;
    let mut top_hasher = Sha256::new();
    top_hasher.update([V2_TOP_LEVEL_PREFIX]);
    top_hasher.update(total_chunks.to_le_bytes());
    for d in &chunk_digests {
        top_hasher.update(d);
    }
    Ok(top_hasher.finalize().into())
}

/// Inserts an Android APK Signature Scheme v2 (`0x7109871a`) Signing Block immediately before
/// the ZIP Central Directory and patches the EOCD Central Directory offset.
fn apply_v2_signature(
    aligned_zip: &[u8],
    material: &SigningMaterial,
) -> Result<Vec<u8>, CoreError> {
    let eocd = find_eocd(aligned_zip)?;
    if eocd.cd_offset + eocd.cd_size != eocd.offset {
        return Err(CoreError::Archive(
            "Expected contiguous Central Directory before EOCD for APK v2 signing".to_string(),
        ));
    }

    let section1 = &aligned_zip[..eocd.cd_offset];
    let section3 = &aligned_zip[eocd.cd_offset..eocd.offset];
    let section4_orig = &aligned_zip[eocd.offset..];

    // Per APK Signature Scheme v2 spec: when digesting EOCD, the CD offset field holds
    // the offset of the APK Signing Block (which equals `eocd.cd_offset`).
    let mut section4_for_digest = section4_orig.to_vec();
    let sig_block_offset_u32 = u32::try_from(eocd.cd_offset).map_err(|_| {
        CoreError::Archive("APK exceeds 4 GiB standard ZIP limit".to_string())
    })?;
    section4_for_digest[16..20].copy_from_slice(&sig_block_offset_u32.to_le_bytes());

    let content_digest =
        compute_v2_content_digest_sha256(&[section1, section3, &section4_for_digest])?;

    // Build `digests`: length-prefixed sequence of length-prefixed (sig_algo_id: u32, lp(digest)).
    let mut digest_entry = Vec::with_capacity(4 + 4 + content_digest.len());
    digest_entry.extend_from_slice(&SIG_ALGO_RSA_PKCS1_V1_5_WITH_SHA256.to_le_bytes());
    push_u32_lp(&mut digest_entry, &content_digest)?;
    let mut digests_seq = Vec::new();
    push_u32_lp(&mut digests_seq, &digest_entry)?;

    // Build `certificates`: length-prefixed sequence of length-prefixed X.509 DER certs.
    let mut certs_seq = Vec::new();
    push_u32_lp(&mut certs_seq, &material.cert_der)?;

    // Build `additional_attributes`: empty length-prefixed sequence.
    let additional_attrs: [u8; 0] = [];

    // Build `signed_data`: lp(digests_seq) || lp(certs_seq) || lp(additional_attrs)
    let mut signed_data = Vec::new();
    push_u32_lp(&mut signed_data, &digests_seq)?;
    push_u32_lp(&mut signed_data, &certs_seq)?;
    push_u32_lp(&mut signed_data, &additional_attrs)?;

    // Sign `signed_data` (without its outer u32 length prefix) using RSASSA-PKCS1-v1_5-SHA256.
    let signing_key = SigningKey::<Sha256>::new(material.private_key.clone());
    let sig_bytes = signing_key.sign(&signed_data).to_bytes();

    // Build `signatures`: length-prefixed sequence of length-prefixed (sig_algo_id: u32, lp(sig)).
    let mut sig_entry = Vec::with_capacity(4 + 4 + sig_bytes.len());
    sig_entry.extend_from_slice(&SIG_ALGO_RSA_PKCS1_V1_5_WITH_SHA256.to_le_bytes());
    push_u32_lp(&mut sig_entry, &sig_bytes)?;
    let mut sigs_seq = Vec::new();
    push_u32_lp(&mut sigs_seq, &sig_entry)?;

    // Build `signer`: lp(signed_data) || lp(sigs_seq) || lp(spki_der)
    let mut signer = Vec::new();
    push_u32_lp(&mut signer, &signed_data)?;
    push_u32_lp(&mut signer, &sigs_seq)?;
    push_u32_lp(&mut signer, &material.spki_der)?;

    // Build `signers` (the v2 block value): lp(lp(signer))
    let mut signers_inner = Vec::new();
    push_u32_lp(&mut signers_inner, &signer)?;
    let mut v2_block_value = Vec::new();
    push_u32_lp(&mut v2_block_value, &signers_inner)?;

    // Build APK Signing Block ID-value pair: u64(4 + value.len()) || u32(ID) || value
    let pair_len = (4 + v2_block_value.len()) as u64;
    let mut pairs = Vec::with_capacity(8 + 4 + v2_block_value.len());
    pairs.extend_from_slice(&pair_len.to_le_bytes());
    pairs.extend_from_slice(&APK_SIGNATURE_SCHEME_V2_BLOCK_ID.to_le_bytes());
    pairs.extend_from_slice(&v2_block_value);

    // APK Signing Block:
    //   u64 size_of_block (excluding this leading u64, including trailing u64 + 16-byte magic)
    //   pairs
    //   u64 size_of_block
    //   16-byte magic "APK Sig Block 42"
    let size_of_block = (pairs.len() + 8 + APK_SIG_BLOCK_MAGIC.len()) as u64;
    let mut signing_block = Vec::with_capacity(8 + size_of_block as usize);
    signing_block.extend_from_slice(&size_of_block.to_le_bytes());
    signing_block.extend_from_slice(&pairs);
    signing_block.extend_from_slice(&size_of_block.to_le_bytes());
    signing_block.extend_from_slice(APK_SIG_BLOCK_MAGIC);

    // Patch final EOCD Central Directory offset to account for inserted APK Signing Block.
    let new_cd_offset = eocd
        .cd_offset
        .checked_add(signing_block.len())
        .ok_or_else(|| CoreError::Archive("Final APK offset overflow".to_string()))?;
    let new_cd_offset_u32 = u32::try_from(new_cd_offset).map_err(|_| {
        CoreError::Archive("Signed APK exceeds 4 GiB standard ZIP limit".to_string())
    })?;
    let mut section4_final = section4_orig.to_vec();
    section4_final[16..20].copy_from_slice(&new_cd_offset_u32.to_le_bytes());

    let mut final_apk = Vec::with_capacity(aligned_zip.len() + signing_block.len());
    final_apk.extend_from_slice(section1);
    final_apk.extend_from_slice(&signing_block);
    final_apk.extend_from_slice(section3);
    final_apk.extend_from_slice(&section4_final);

    Ok(final_apk)
}

fn default_signed_output_path(apk_path: &Path) -> PathBuf {
    let parent = apk_path.parent().unwrap_or_else(|| Path::new(""));
    let stem = apk_path
        .file_stem()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("app");
    parent.join(format!("{stem}_signed.apk"))
}

/// Pure-Rust APK Signer (`v1` JAR + `v2` APK Signature Scheme `0x7109871a`) with Zipalign.
pub fn sign_and_align_apk(
    apk_path: &str,
    output_path: Option<&str>,
    key_pem: Option<&str>,
    cert_pem: Option<&str>,
) -> Result<ApkSignResult, CoreError> {
    let src_path = Path::new(apk_path);
    let input_bytes = std::fs::read(src_path).map_err(|e| map_io_err(e, src_path))?;

    let material = load_or_generate_signing_material(key_pem, cert_pem)?;

    // 1. Strip old signatures and apply v1 JAR signature (MANIFEST.MF, RSMGR.SF, RSMGR.RSA).
    let v1_zip = build_v1_signed_zip(&input_bytes, &material)?;

    // 2. Zipalign the v1-signed ZIP (strips any old APK Signing Block and aligns stored entries).
    let aligned_zip = zipalign_zip_bytes(&v1_zip)?;

    // 3. Apply APK Signature Scheme v2 signing block directly before the Central Directory.
    let final_apk = apply_v2_signature(&aligned_zip, &material)?;

    let dest_path = match output_path.filter(|p| !p.trim().is_empty()) {
        Some(p) => PathBuf::from(p),
        None => default_signed_output_path(src_path),
    };
    if let Some(parent) = dest_path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent).map_err(|e| map_io_err(e, parent))?;
        }
    }
    std::fs::write(&dest_path, &final_apk).map_err(|e| map_io_err(e, &dest_path))?;

    Ok(ApkSignResult {
        output_path: dest_path.to_string_lossy().into_owned(),
        aligned: true,
        v1_signed: true,
        v2_signed: true,
        cert_sha256: material.cert_sha256,
    })
}

fn is_split_config_apk_name(entry_name: &str) -> bool {
    let base = entry_name
        .rsplit('/')
        .next()
        .unwrap_or(entry_name)
        .to_ascii_lowercase();
    base.starts_with("config.")
        || base.starts_with("split_")
        || base.starts_with("split-")
        || base.contains(".config.")
}

fn extract_xapk_base_filename(manifest_json: &[u8]) -> Option<String> {
    let value: serde_json::Value = serde_json::from_slice(manifest_json).ok()?;
    let splits = value.get("split_apks")?.as_array()?;
    for item in splits {
        if item.get("id").and_then(|v| v.as_str()) == Some("base") {
            if let Some(file) = item.get("file").and_then(|v| v.as_str()) {
                return Some(file.to_string());
            }
        }
    }
    None
}

fn choose_base_apk_index(apk_entries: &[(String, Vec<u8>)], xapk_base_hint: Option<&str>) -> usize {
    if let Some(hint) = xapk_base_hint {
        let hint_lower = hint.to_ascii_lowercase();
        if let Some(idx) = apk_entries.iter().position(|(name, _)| {
            let n = name.to_ascii_lowercase();
            n == hint_lower || n.rsplit('/').next() == Some(hint_lower.as_str())
        }) {
            return idx;
        }
    }

    // Prefer explicit `base.apk` or `base-master.apk`.
    if let Some(idx) = apk_entries.iter().position(|(name, _)| {
        let base = name.rsplit('/').next().unwrap_or(name).to_ascii_lowercase();
        base == "base.apk" || base == "base-master.apk"
    }) {
        return idx;
    }

    // Otherwise prefer the largest non-config APK that does not look like a config split.
    if let Some((idx, _)) = apk_entries
        .iter()
        .enumerate()
        .filter(|(_, (name, _))| !is_split_config_apk_name(name))
        .max_by_key(|(_, (_, bytes))| bytes.len())
    {
        return idx;
    }

    0
}

fn should_store_uncompressed(name: &str, original: CompressionMethod) -> bool {
    let lower = name.to_ascii_lowercase();
    lower.ends_with(".arsc")
        || lower.ends_with(".so")
        || matches!(original, CompressionMethod::Stored)
}

/// Merges a `.xapk` or `.apks` split APK bundle into a single standalone APK,
/// optionally signing (v1 + v2) and zipaligning it.
pub fn merge_split_apk(
    bundle_path: &str,
    output_apk_path: &str,
    auto_sign: bool,
) -> Result<ApkSignResult, CoreError> {
    let bundle_src = Path::new(bundle_path);
    let bundle_bytes = std::fs::read(bundle_src).map_err(|e| map_io_err(e, bundle_src))?;

    let mut bundle_zip = ZipArchive::new(Cursor::new(&bundle_bytes))
        .map_err(|e| CoreError::Archive(format!("Failed to open split APK bundle: {e}")))?;

    let mut xapk_base_hint: Option<String> = None;
    let mut apk_entries: Vec<(String, Vec<u8>)> = Vec::new();

    for i in 0..bundle_zip.len() {
        let mut entry = bundle_zip.by_index(i).map_err(|e| {
            CoreError::Archive(format!("Failed to read bundle entry #{i}: {e}"))
        })?;
        let name = entry.name().to_string();
        if entry.is_dir() || name.ends_with('/') || name.starts_with("__MACOSX/") {
            continue;
        }
        let lower = name.to_ascii_lowercase();
        if lower == "manifest.json" {
            let mut buf = Vec::new();
            if entry.read_to_end(&mut buf).is_ok() {
                xapk_base_hint = extract_xapk_base_filename(&buf);
            }
            continue;
        }
        if lower.ends_with(".apk") {
            let mut buf = Vec::with_capacity(entry.size() as usize);
            entry.read_to_end(&mut buf).map_err(|e| {
                CoreError::Archive(format!("Failed to read inner APK '{name}': {e}"))
            })?;
            apk_entries.push((name, buf));
        }
    }

    if apk_entries.is_empty() {
        return Err(CoreError::Archive(
            "No .apk files found inside split bundle".to_string(),
        ));
    }

    apk_entries.sort_by(|a, b| a.0.cmp(&b.0));
    let base_idx = choose_base_apk_index(&apk_entries, xapk_base_hint.as_deref());

    let mut ordered_apks: Vec<(bool, &str, &[u8])> = Vec::with_capacity(apk_entries.len());
    ordered_apks.push((true, &apk_entries[base_idx].0, &apk_entries[base_idx].1));
    for (idx, (name, bytes)) in apk_entries.iter().enumerate() {
        if idx != base_idx {
            ordered_apks.push((false, name, bytes));
        }
    }

    let mut merged_cursor = Cursor::new(Vec::new());
    let mut writer = ZipWriter::new(&mut merged_cursor);
    let mut seen: HashSet<String> = HashSet::new();

    for (is_base, apk_name, apk_bytes) in ordered_apks {
        let mut inner = ZipArchive::new(Cursor::new(apk_bytes)).map_err(|e| {
            CoreError::Archive(format!("Failed to open split APK '{apk_name}': {e}"))
        })?;
        for i in 0..inner.len() {
            let mut entry = inner.by_index(i).map_err(|e| {
                CoreError::Archive(format!("Failed to read '{apk_name}' entry #{i}: {e}"))
            })?;
            let entry_name = entry.name().to_string();

            // Always drop old signatures; in splits also drop duplicate manifest/resources/META-INF.
            if is_v1_signature_entry(&entry_name) {
                continue;
            }
            if !is_base {
                let upper = entry_name.to_ascii_uppercase();
                if upper == "ANDROIDMANIFEST.XML"
                    || upper == "RESOURCES.ARSC"
                    || upper.starts_with("META-INF/")
                    || upper == "STAMP-CERT-SHA256"
                {
                    continue;
                }
            }

            if !seen.insert(entry_name.clone()) {
                continue;
            }

            if entry.is_dir() || entry_name.ends_with('/') {
                let dir_opts =
                    SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
                writer.add_directory(&entry_name, dir_opts).map_err(|e| {
                    CoreError::Archive(format!("Failed to write dir '{entry_name}': {e}"))
                })?;
                continue;
            }

            let mut data = Vec::with_capacity(entry.size() as usize);
            entry.read_to_end(&mut data).map_err(|e| {
                CoreError::Archive(format!("Failed to read '{entry_name}' from '{apk_name}': {e}"))
            })?;

            let method = if should_store_uncompressed(&entry_name, entry.compression()) {
                CompressionMethod::Stored
            } else {
                CompressionMethod::Deflated
            };
            let opts = SimpleFileOptions::default().compression_method(method);
            writer.start_file(&entry_name, opts).map_err(|e| {
                CoreError::Archive(format!("Failed to write '{entry_name}' to merged APK: {e}"))
            })?;
            writer.write_all(&data).map_err(|e| {
                CoreError::Archive(format!("Failed to write '{entry_name}' bytes: {e}"))
            })?;
        }
    }

    writer
        .finish()
        .map_err(|e| CoreError::Archive(format!("Failed to finalize merged APK: {e}")))?;

    let merged_bytes = merged_cursor.into_inner();
    let out_path = Path::new(output_apk_path);
    if let Some(parent) = out_path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent).map_err(|e| map_io_err(e, parent))?;
        }
    }

    if auto_sign {
        std::fs::write(out_path, &merged_bytes).map_err(|e| map_io_err(e, out_path))?;
        sign_and_align_apk(output_apk_path, Some(output_apk_path), None, None)
    } else {
        let aligned = zipalign_zip_bytes(&merged_bytes)?;
        std::fs::write(out_path, &aligned).map_err(|e| map_io_err(e, out_path))?;
        Ok(ApkSignResult {
            output_path: output_apk_path.to_string(),
            aligned: true,
            v1_signed: false,
            v2_signed: false,
            cert_sha256: String::new(),
        })
    }
}

fn is_system_apk_path(apk_path: &str) -> bool {
    apk_path.starts_with("/system/")
        || apk_path.starts_with("/product/")
        || apk_path.starts_with("/apex/")
        || apk_path.starts_with("/vendor/")
        || apk_path.starts_with("/system_ext/")
}

fn parse_pm_packages_output(stdout: &str) -> Vec<InstalledAppEntry> {
    let mut apps = Vec::new();
    for raw_line in stdout.lines() {
        let line = raw_line.trim();
        let Some(rest) = line.strip_prefix("package:") else {
            continue;
        };
        // Use rsplit_once because Android 11+ paths contain base64 `==` directory segments.
        let Some((apk_path_raw, pkg_raw)) = rest.rsplit_once('=') else {
            continue;
        };
        let apk_path = apk_path_raw.trim();
        let package_name = pkg_raw.trim();
        if apk_path.is_empty() || package_name.is_empty() {
            continue;
        }
        let size = std::fs::metadata(apk_path).map(|m| m.len()).unwrap_or(0);
        apps.push(InstalledAppEntry {
            package_name: package_name.to_string(),
            label: None,
            apk_path: apk_path.to_string(),
            size,
            is_system: is_system_apk_path(apk_path),
        });
    }
    apps.sort_by(|a, b| {
        a.package_name
            .to_ascii_lowercase()
            .cmp(&b.package_name.to_ascii_lowercase())
    });
    apps
}

/// Lists installed Android packages via `pm list packages -f`.
/// On non-Android / desktop environments where `pm` is unavailable, gracefully returns `Ok(Vec::new())`.
pub fn list_installed_apks() -> Result<Vec<InstalledAppEntry>, CoreError> {
    let output = Command::new("pm")
        .args(["list", "packages", "-f"])
        .output()
        .or_else(|_| {
            Command::new("/system/bin/pm")
                .args(["list", "packages", "-f"])
                .output()
        });

    let Ok(output) = output else {
        return Ok(Vec::new());
    };
    if !output.status.success() {
        return Ok(Vec::new());
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    Ok(parse_pm_packages_output(&stdout))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_pm_packages_output_handles_android_11_paths_and_system_flags() {
        let sample = "\
package:/data/app/~~abc123==/com.example.userapp-def456==/base.apk=com.example.userapp
package:/system/priv-app/Settings/Settings.apk=com.android.settings
package:/product/app/Calendar/Calendar.apk=com.google.android.calendar
package:/apex/com.android.art/priv-app/Art.apk=com.android.art
malformed_line_without_prefix
package:/incomplete_line_without_equals
";
        let apps = parse_pm_packages_output(sample);
        assert_eq!(apps.len(), 4);

        let art = apps.iter().find(|a| a.package_name == "com.android.art").unwrap();
        assert!(art.is_system);
        assert_eq!(art.apk_path, "/apex/com.android.art/priv-app/Art.apk");

        let settings = apps
            .iter()
            .find(|a| a.package_name == "com.android.settings")
            .unwrap();
        assert!(settings.is_system);

        let cal = apps
            .iter()
            .find(|a| a.package_name == "com.google.android.calendar")
            .unwrap();
        assert!(cal.is_system);

        let user = apps
            .iter()
            .find(|a| a.package_name == "com.example.userapp")
            .unwrap();
        assert!(!user.is_system);
        assert_eq!(
            user.apk_path,
            "/data/app/~~abc123==/com.example.userapp-def456==/base.apk"
        );
    }

    #[test]
    fn test_append_jar_attr_wraps_long_utf8_lines_under_72_bytes() {
        let mut out = String::new();
        let long_name = "res/drawable-xxhdpi-v4/very_long_resource_filename_for_testing_jar_manifest_line_wrapping_compliance.png";
        append_jar_attr(&mut out, "Name", long_name);
        assert!(out.ends_with("\r\n"));
        for line in out.split("\r\n").filter(|l| !l.is_empty()) {
            assert!(
                line.len() <= 72,
                "JAR manifest line exceeded 72 bytes: {} ({})",
                line.len(),
                line
            );
        }
        let unfolded = out.replace("\r\n ", "").replace("\r\n", "");
        assert_eq!(unfolded, format!("Name: {long_name}"));
    }
}

