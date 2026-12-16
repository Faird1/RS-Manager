use std::io::{Cursor, Read, Write};
use std::str::FromStr;
use std::time::Duration;

use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine as _;
use der::EncodePem;
use pkcs8::EncodePrivateKey;
use rsa::pkcs1v15::{Signature as RsaSignature, SigningKey, VerifyingKey};
use rsa::RsaPrivateKey;
use sha2::{Digest, Sha256};
use signature::Verifier;
use tempfile::tempdir;
use x509_cert::builder::{Builder as _, CertificateBuilder, Profile};
use x509_cert::name::Name;
use x509_cert::serial_number::SerialNumber;
use x509_cert::spki::SubjectPublicKeyInfoOwned;
use x509_cert::time::Validity;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

use rs_core::apk::sign;
use rs_core::error;

const APK_SIG_BLOCK_MAGIC: &[u8; 16] = b"APK Sig Block 42";
const APK_SIGNATURE_SCHEME_V2_BLOCK_ID: u32 = 0x7109_871a;
const SIG_ALGO_RSA_PKCS1_V1_5_WITH_SHA256: u32 = 0x0103;

fn build_zip_bytes(entries: &[(&str, &[u8], CompressionMethod)]) -> Vec<u8> {
    let mut cursor = Cursor::new(Vec::new());
    {
        let mut writer = ZipWriter::new(&mut cursor);
        for (name, data, method) in entries {
            let opts = SimpleFileOptions::default().compression_method(*method);
            writer.start_file(*name, opts).expect("start_file");
            writer.write_all(data).expect("write_all");
        }
        writer.finish().expect("finish zip");
    }
    cursor.into_inner()
}

fn find_eocd_offset(data: &[u8]) -> usize {
    for pos in (0..=data.len() - 22).rev() {
        if data[pos..pos + 4] == [0x50, 0x4b, 0x05, 0x06] {
            let comment_len = u16::from_le_bytes([data[pos + 20], data[pos + 21]]) as usize;
            if pos + 22 + comment_len == data.len() {
                return pos;
            }
        }
    }
    panic!("EOCD not found");
}

fn find_entry_data_offset(zip_bytes: &[u8], target_name: &str) -> (usize, u16) {
    let eocd_pos = find_eocd_offset(zip_bytes);
    let cd_size = u32::from_le_bytes(zip_bytes[eocd_pos + 12..eocd_pos + 16].try_into().unwrap()) as usize;
    let cd_offset = u32::from_le_bytes(zip_bytes[eocd_pos + 16..eocd_pos + 20].try_into().unwrap()) as usize;
    let mut pos = cd_offset;
    let cd_end = cd_offset + cd_size;

    while pos < cd_end {
        assert_eq!(&zip_bytes[pos..pos + 4], &[0x50, 0x4b, 0x01, 0x02]);
        let method = u16::from_le_bytes([zip_bytes[pos + 10], zip_bytes[pos + 11]]);
        let name_len = u16::from_le_bytes([zip_bytes[pos + 28], zip_bytes[pos + 29]]) as usize;
        let extra_len = u16::from_le_bytes([zip_bytes[pos + 30], zip_bytes[pos + 31]]) as usize;
        let comment_len = u16::from_le_bytes([zip_bytes[pos + 32], zip_bytes[pos + 33]]) as usize;
        let lfh_offset = u32::from_le_bytes(zip_bytes[pos + 42..pos + 46].try_into().unwrap()) as usize;
        let name = std::str::from_utf8(&zip_bytes[pos + 46..pos + 46 + name_len]).unwrap();

        if name == target_name {
            assert_eq!(&zip_bytes[lfh_offset..lfh_offset + 4], &[0x50, 0x4b, 0x03, 0x04]);
            let lfh_name_len = u16::from_le_bytes([zip_bytes[lfh_offset + 26], zip_bytes[lfh_offset + 27]]) as usize;
            let lfh_extra_len = u16::from_le_bytes([zip_bytes[lfh_offset + 28], zip_bytes[lfh_offset + 29]]) as usize;
            return (lfh_offset + 30 + lfh_name_len + lfh_extra_len, method);
        }

        pos += 46 + name_len + extra_len + comment_len;
    }
    panic!("Entry '{target_name}' not found in Central Directory");
}

fn read_u32_lp<'a>(buf: &'a [u8], pos: &mut usize) -> &'a [u8] {
    let len = u32::from_le_bytes(buf[*pos..*pos + 4].try_into().unwrap()) as usize;
    *pos += 4;
    let slice = &buf[*pos..*pos + len];
    *pos += len;
    slice
}

fn verify_v2_signing_block(apk_bytes: &[u8]) -> Vec<u8> {
    let eocd_pos = find_eocd_offset(apk_bytes);
    let cd_size = u32::from_le_bytes(apk_bytes[eocd_pos + 12..eocd_pos + 16].try_into().unwrap()) as usize;
    let cd_offset = u32::from_le_bytes(apk_bytes[eocd_pos + 16..eocd_pos + 20].try_into().unwrap()) as usize;
    assert_eq!(cd_offset + cd_size, eocd_pos, "CD must end immediately at EOCD");

    // Verify trailing magic "APK Sig Block 42" right before Central Directory.
    assert!(cd_offset >= 32, "APK Signing Block missing before CD");
    assert_eq!(&apk_bytes[cd_offset - 16..cd_offset], APK_SIG_BLOCK_MAGIC);

    let trailing_size = u64::from_le_bytes(apk_bytes[cd_offset - 24..cd_offset - 16].try_into().unwrap()) as usize;
    let block_total_size = trailing_size + 8;
    assert!(cd_offset >= block_total_size);
    let sig_block_offset = cd_offset - block_total_size;
    let leading_size = u64::from_le_bytes(apk_bytes[sig_block_offset..sig_block_offset + 8].try_into().unwrap()) as usize;
    assert_eq!(leading_size, trailing_size, "Leading and trailing block sizes must match");

    // Scan ID-value pairs for 0x7109871a.
    let mut pair_pos = sig_block_offset + 8;
    let pairs_end = cd_offset - 24;
    let mut v2_value: Option<&[u8]> = None;
    while pair_pos < pairs_end {
        let pair_len = u64::from_le_bytes(apk_bytes[pair_pos..pair_pos + 8].try_into().unwrap()) as usize;
        pair_pos += 8;
        let id = u32::from_le_bytes(apk_bytes[pair_pos..pair_pos + 4].try_into().unwrap());
        let val = &apk_bytes[pair_pos + 4..pair_pos + pair_len];
        if id == APK_SIGNATURE_SCHEME_V2_BLOCK_ID {
            v2_value = Some(val);
        }
        pair_pos += pair_len;
    }
    let v2_block = v2_value.expect("APK Signature Scheme v2 ID 0x7109871a not found");

    // Parse signers -> single signer.
    let mut p = 0usize;
    let signers = read_u32_lp(v2_block, &mut p);
    assert_eq!(p, v2_block.len());
    let mut sp = 0usize;
    let signer = read_u32_lp(signers, &mut sp);
    assert_eq!(sp, signers.len());

    let mut s_pos = 0usize;
    let signed_data = read_u32_lp(signer, &mut s_pos);
    let signatures = read_u32_lp(signer, &mut s_pos);
    let pubkey_spki = read_u32_lp(signer, &mut s_pos);
    assert_eq!(s_pos, signer.len());

    // Parse signature entry.
    let mut sigs_pos = 0usize;
    let sig_entry = read_u32_lp(signatures, &mut sigs_pos);
    let sig_algo = u32::from_le_bytes(sig_entry[0..4].try_into().unwrap());
    assert_eq!(sig_algo, SIG_ALGO_RSA_PKCS1_V1_5_WITH_SHA256);
    let mut se_pos = 4usize;
    let signature_bytes = read_u32_lp(sig_entry, &mut se_pos);

    // Cryptographically verify RSA-PKCS1v15-SHA256 signature over `signed_data`.
    use rsa::pkcs8::DecodePublicKey;
    let rsa_pub = rsa::RsaPublicKey::from_public_key_der(pubkey_spki).expect("valid SPKI DER");
    let verifying_key = VerifyingKey::<Sha256>::new(rsa_pub);
    let rsa_sig = RsaSignature::try_from(signature_bytes).expect("valid RSA sig bytes");
    verifying_key
        .verify(signed_data, &rsa_sig)
        .expect("v2 RSA signature must verify over signed_data");

    // Parse `signed_data`: digests, certificates, additional attributes.
    let mut sd_pos = 0usize;
    let digests = read_u32_lp(signed_data, &mut sd_pos);
    let certs = read_u32_lp(signed_data, &mut sd_pos);
    let _attrs = read_u32_lp(signed_data, &mut sd_pos);
    assert_eq!(sd_pos, signed_data.len());

    let mut d_pos = 0usize;
    let digest_entry = read_u32_lp(digests, &mut d_pos);
    let digest_algo = u32::from_le_bytes(digest_entry[0..4].try_into().unwrap());
    assert_eq!(digest_algo, SIG_ALGO_RSA_PKCS1_V1_5_WITH_SHA256);
    let mut de_pos = 4usize;
    let stored_digest = read_u32_lp(digest_entry, &mut de_pos);

    // Recompute APK v2 chunked SHA-256 digest over section1, section3, and EOCD with CD offset = sig_block_offset.
    let section1 = &apk_bytes[..sig_block_offset];
    let section3 = &apk_bytes[cd_offset..eocd_pos];
    let mut section4 = apk_bytes[eocd_pos..].to_vec();
    section4[16..20].copy_from_slice(&(sig_block_offset as u32).to_le_bytes());

    let mut chunk_digests = Vec::new();
    for sec in [section1, section3, section4.as_slice()] {
        for chunk in sec.chunks(1024 * 1024) {
            let mut h = Sha256::new();
            h.update([0xa5u8]);
            h.update((chunk.len() as u32).to_le_bytes());
            h.update(chunk);
            chunk_digests.push(h.finalize());
        }
    }
    let mut top = Sha256::new();
    top.update([0x5au8]);
    top.update((chunk_digests.len() as u32).to_le_bytes());
    for d in &chunk_digests {
        top.update(d);
    }
    let expected_digest = top.finalize();
    assert_eq!(stored_digest, expected_digest.as_slice(), "v2 content digest must match APK sections");

    // Extract first cert DER and verify its SPKI matches `pubkey_spki`.
    let mut c_pos = 0usize;
    let cert_der = read_u32_lp(certs, &mut c_pos);
    use der::{Decode, Encode};
    let parsed_cert = x509_cert::Certificate::from_der(cert_der).expect("valid DER X.509 cert");
    let cert_spki = parsed_cert.tbs_certificate.subject_public_key_info.to_der().unwrap();
    assert_eq!(cert_spki.as_slice(), pubkey_spki);

    cert_der.to_vec()
}

#[test]
fn test_zipalign_aligns_stored_and_so_entries_idempotently() {
    let raw_zip = build_zip_bytes(&[
        ("AndroidManifest.xml", b"binary-manifest-placeholder", CompressionMethod::Deflated),
        ("a.txt", b"1", CompressionMethod::Stored),
        ("resources.arsc", b"ARSC_TABLE_CONTENT_BYTES", CompressionMethod::Stored),
        ("lib/arm64-v8a/libengine.so", b"\x7fELFnative-shared-library-payload", CompressionMethod::Stored),
        ("classes.dex", b"dex\n035\0bytecode", CompressionMethod::Deflated),
    ]);

    let aligned = sign::zipalign_zip_bytes(&raw_zip).expect("zipalign_zip_bytes");

    let (arsc_off, arsc_method) = find_entry_data_offset(&aligned, "resources.arsc");
    assert_eq!(arsc_method, 0);
    assert_eq!(arsc_off % 4, 0, "resources.arsc must be 4-byte aligned");

    let (so_off, so_method) = find_entry_data_offset(&aligned, "lib/arm64-v8a/libengine.so");
    assert_eq!(so_method, 0);
    assert_eq!(so_off % 4096, 0, "libengine.so must be 4096-byte aligned");

    // Verify readable by zip::ZipArchive and contents intact.
    let mut archive = ZipArchive::new(Cursor::new(&aligned)).expect("ZipArchive open");
    assert_eq!(archive.len(), 5);
    let mut so_bytes = Vec::new();
    archive.by_name("lib/arm64-v8a/libengine.so").unwrap().read_to_end(&mut so_bytes).unwrap();
    assert_eq!(so_bytes, b"\x7fELFnative-shared-library-payload");

    // Re-aligning must be idempotent (size does not grow).
    let aligned_again = sign::zipalign_zip_bytes(&aligned).expect("second zipalign");
    assert_eq!(aligned_again.len(), aligned.len(), "zipalign should be idempotent");
    let (so_off_2, _) = find_entry_data_offset(&aligned_again, "lib/arm64-v8a/libengine.so");
    assert_eq!(so_off_2 % 4096, 0);
}

#[test]
fn test_sign_and_align_apk_v1_v2_and_alignment() {
    let dir = tempdir().unwrap();
    let input_path = dir.path().join("sample.apk");
    let output_path = dir.path().join("sample_out.apk");

    let apk_bytes = build_zip_bytes(&[
        ("AndroidManifest.xml", b"manifest-xml-bytes-v1", CompressionMethod::Deflated),
        ("classes.dex", b"dex\n035\0synthetic-dex-data", CompressionMethod::Deflated),
        ("resources.arsc", b"ARSC_RESOURCES_PAYLOAD", CompressionMethod::Stored),
        ("lib/arm64-v8a/libcore.so", b"\x7fELFarm64-binary-payload", CompressionMethod::Stored),
        ("META-INF/MANIFEST.MF", b"Old-Manifest: stale\r\n\r\n", CompressionMethod::Deflated),
        ("META-INF/OLD.SF", b"Old-SF: stale\r\n\r\n", CompressionMethod::Deflated),
        ("META-INF/OLD.RSA", b"stale-pkcs7", CompressionMethod::Deflated),
    ]);
    std::fs::write(&input_path, &apk_bytes).unwrap();

    let res = sign::sign_and_align_apk(
        input_path.to_str().unwrap(),
        Some(output_path.to_str().unwrap()),
        None,
        None,
    )
    .expect("sign_and_align_apk");

    assert_eq!(res.output_path, output_path.to_str().unwrap());
    assert!(res.aligned);
    assert!(res.v1_signed);
    assert!(res.v2_signed);
    assert_eq!(res.cert_sha256.len(), 64);

    let signed_bytes = std::fs::read(&output_path).unwrap();

    // 1. Verify readable by zip::ZipArchive and v1 signature entries are present (and old ones stripped).
    let mut archive = ZipArchive::new(Cursor::new(&signed_bytes)).expect("valid ZIP");
    assert!(archive.by_name("META-INF/OLD.SF").is_err(), "old SF must be stripped");
    assert!(archive.by_name("META-INF/OLD.RSA").is_err(), "old RSA must be stripped");

    let mut manifest_mf = String::new();
    archive.by_name("META-INF/MANIFEST.MF").unwrap().read_to_string(&mut manifest_mf).unwrap();
    assert!(manifest_mf.contains("Manifest-Version: 1.0\r\n"));
    let expected_dex_digest = BASE64_STANDARD.encode(Sha256::digest(b"dex\n035\0synthetic-dex-data"));
    assert!(manifest_mf.contains("Name: classes.dex\r\n"));
    assert!(manifest_mf.contains(&format!("SHA-256-Digest: {expected_dex_digest}\r\n")));

    let mut sf_text = String::new();
    archive.by_name("META-INF/RSMGR.SF").unwrap().read_to_string(&mut sf_text).unwrap();
    let expected_manifest_digest = BASE64_STANDARD.encode(Sha256::digest(manifest_mf.as_bytes()));
    assert!(sf_text.contains(&format!("SHA-256-Digest-Manifest: {expected_manifest_digest}\r\n")));
    assert!(sf_text.contains("X-Android-APK-Signed: 2\r\n"));

    let mut rsa_der = Vec::new();
    archive.by_name("META-INF/RSMGR.RSA").unwrap().read_to_end(&mut rsa_der).unwrap();
    assert!(rsa_der.len() > 256);
    assert_eq!(rsa_der[0], 0x30, "PKCS#7 ContentInfo must start with ASN.1 SEQUENCE tag 0x30");

    // 2. Verify v2 APK Signing Block structure, content digest, and cryptographic signature!
    let cert_der = verify_v2_signing_block(&signed_bytes);
    let cert_sha256_hex: String = Sha256::digest(&cert_der)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    assert_eq!(res.cert_sha256, cert_sha256_hex);

    // 3. Verify Zipalign alignment for .arsc (4-byte) and .so (4096-byte).
    let (arsc_off, _) = find_entry_data_offset(&signed_bytes, "resources.arsc");
    assert_eq!(arsc_off % 4, 0, "resources.arsc must be 4-byte aligned");
    let (so_off, _) = find_entry_data_offset(&signed_bytes, "lib/arm64-v8a/libcore.so");
    assert_eq!(so_off % 4096, 0, "libcore.so must be 4096-byte aligned");

    // 4. Verify OnceLock caching: signing with default output_path = None reuses the exact same cert!
    let res2 = sign::sign_and_align_apk(input_path.to_str().unwrap(), None, None, None)
        .expect("second sign with default output path");
    assert_eq!(res2.cert_sha256, res.cert_sha256, "default signing cert must be cached");
    assert!(res2.output_path.ends_with("sample_signed.apk"));
    assert!(std::path::Path::new(&res2.output_path).exists());
}

#[test]
fn test_sign_and_align_apk_with_custom_pem_key_and_cert() {
    let dir = tempdir().unwrap();
    let input_path = dir.path().join("custom.apk");
    let output_path = dir.path().join("custom_signed.apk");

    let apk_bytes = build_zip_bytes(&[
        ("AndroidManifest.xml", b"manifest", CompressionMethod::Deflated),
        ("resources.arsc", b"arsc", CompressionMethod::Stored),
    ]);
    std::fs::write(&input_path, &apk_bytes).unwrap();

    // Generate a fresh RSA-2048 key + X.509 cert PEM to pass explicitly.
    let mut rng = rand::rngs::OsRng;
    let key = RsaPrivateKey::new(&mut rng, 2048).unwrap();
    let key_pem = key.to_pkcs8_pem(pkcs8::LineEnding::LF).unwrap();
    let subject = Name::from_str("CN=Custom Test Signer,O=Test,C=US").unwrap();
    let validity = Validity::from_now(Duration::from_secs(60 * 60 * 24 * 365)).unwrap();
    let spki = SubjectPublicKeyInfoOwned::from_key(key.to_public_key()).unwrap();
    let signer = SigningKey::<Sha256>::new(key.clone());
    let cert = CertificateBuilder::new(
        Profile::Root,
        SerialNumber::from(12345u32),
        validity,
        subject,
        spki,
        &signer,
    )
    .unwrap()
    .build::<rsa::pkcs1v15::Signature>()
    .unwrap();
    let cert_pem = cert.to_pem(der::pem::LineEnding::LF).unwrap();

    let res = sign::sign_and_align_apk(
        input_path.to_str().unwrap(),
        Some(output_path.to_str().unwrap()),
        Some(key_pem.as_str()),
        Some(cert_pem.as_str()),
    )
    .expect("custom PEM sign_and_align_apk");

    let signed_bytes = std::fs::read(&output_path).unwrap();
    let embedded_cert_der = verify_v2_signing_block(&signed_bytes);
    let expected_sha256: String = Sha256::digest(&embedded_cert_der)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    assert_eq!(res.cert_sha256, expected_sha256);

    // Providing only key_pem without cert_pem must return InvalidInput.
    let err = sign::sign_and_align_apk(
        input_path.to_str().unwrap(),
        Some(output_path.to_str().unwrap()),
        Some(key_pem.as_str()),
        None,
    )
    .expect_err("mismatched key_pem/cert_pem must error");
    assert!(matches!(err, error::CoreError::InvalidInput(_)));
}

#[test]
fn test_merge_split_apk_apks_signed_and_xapk_unsigned() {
    let dir = tempdir().unwrap();

    let base_apk = build_zip_bytes(&[
        ("AndroidManifest.xml", b"BASE_MANIFEST", CompressionMethod::Deflated),
        ("classes.dex", b"BASE_DEX", CompressionMethod::Deflated),
        ("resources.arsc", b"BASE_ARSC", CompressionMethod::Deflated),
        ("META-INF/OLD.RSA", b"stale", CompressionMethod::Deflated),
    ]);
    let abi_split_apk = build_zip_bytes(&[
        ("AndroidManifest.xml", b"SPLIT_MANIFEST_SHOULD_NOT_OVERWRITE", CompressionMethod::Deflated),
        ("lib/arm64-v8a/libfoo.so", b"\x7fELFsplit-native-lib", CompressionMethod::Deflated),
        ("res/raw/config.json", b"{\"abi\":\"arm64-v8a\"}", CompressionMethod::Deflated),
    ]);
    let lang_split_apk = build_zip_bytes(&[
        ("AndroidManifest.xml", b"LANG_MANIFEST", CompressionMethod::Deflated),
        ("assets/locale_en.txt", b"Hello from split", CompressionMethod::Deflated),
    ]);

    // 1. Test `.apks` bundle with auto_sign = true.
    let apks_path = dir.path().join("bundle.apks");
    let apks_bytes = build_zip_bytes(&[
        ("base.apk", &base_apk, CompressionMethod::Stored),
        ("config.arm64_v8a.apk", &abi_split_apk, CompressionMethod::Stored),
        ("split_config.en.apk", &lang_split_apk, CompressionMethod::Stored),
    ]);
    std::fs::write(&apks_path, &apks_bytes).unwrap();

    let merged_signed_path = dir.path().join("merged_signed.apk");
    let res = sign::merge_split_apk(
        apks_path.to_str().unwrap(),
        merged_signed_path.to_str().unwrap(),
        true,
    )
    .expect("merge_split_apk auto_sign=true");

    assert!(res.aligned);
    assert!(res.v1_signed);
    assert!(res.v2_signed);
    assert_eq!(res.cert_sha256.len(), 64);

    let merged_bytes = std::fs::read(&merged_signed_path).unwrap();
    verify_v2_signing_block(&merged_bytes);

    let mut archive = ZipArchive::new(Cursor::new(&merged_bytes)).expect("open merged APK");
    let mut manifest = Vec::new();
    archive.by_name("AndroidManifest.xml").unwrap().read_to_end(&mut manifest).unwrap();
    assert_eq!(manifest, b"BASE_MANIFEST", "base AndroidManifest.xml must be preserved");

    let mut lib_bytes = Vec::new();
    archive.by_name("lib/arm64-v8a/libfoo.so").unwrap().read_to_end(&mut lib_bytes).unwrap();
    assert_eq!(lib_bytes, b"\x7fELFsplit-native-lib");

    let mut asset_bytes = Vec::new();
    archive.by_name("assets/locale_en.txt").unwrap().read_to_end(&mut asset_bytes).unwrap();
    assert_eq!(asset_bytes, b"Hello from split");

    assert!(archive.by_name("res/raw/config.json").is_ok());
    assert!(archive.by_name("META-INF/MANIFEST.MF").is_ok());
    assert!(archive.by_name("META-INF/RSMGR.SF").is_ok());
    assert!(archive.by_name("META-INF/RSMGR.RSA").is_ok());
    assert!(archive.by_name("META-INF/OLD.RSA").is_err());

    // Ensure .arsc and .so were promoted to Stored and aligned properly!
    let (arsc_off, arsc_method) = find_entry_data_offset(&merged_bytes, "resources.arsc");
    assert_eq!(arsc_method, 0);
    assert_eq!(arsc_off % 4, 0);
    let (so_off, so_method) = find_entry_data_offset(&merged_bytes, "lib/arm64-v8a/libfoo.so");
    assert_eq!(so_method, 0);
    assert_eq!(so_off % 4096, 0);

    // 2. Test `.xapk` bundle with manifest.json and auto_sign = false.
    let xapk_path = dir.path().join("app.xapk");
    let xapk_manifest = br#"{"xapk_version":2,"split_apks":[{"id":"base","file":"com.example.app.apk"},{"id":"config.arm64_v8a","file":"config.arm64_v8a.apk"}]}"#;
    let xapk_bytes = build_zip_bytes(&[
        ("manifest.json", xapk_manifest, CompressionMethod::Deflated),
        ("com.example.app.apk", &base_apk, CompressionMethod::Stored),
        ("config.arm64_v8a.apk", &abi_split_apk, CompressionMethod::Stored),
    ]);
    std::fs::write(&xapk_path, &xapk_bytes).unwrap();

    let merged_unsigned_path = dir.path().join("merged_unsigned.apk");
    let res_unsigned = sign::merge_split_apk(
        xapk_path.to_str().unwrap(),
        merged_unsigned_path.to_str().unwrap(),
        false,
    )
    .expect("merge_split_apk auto_sign=false");
    assert!(res_unsigned.aligned);
    assert!(!res_unsigned.v1_signed);
    assert!(!res_unsigned.v2_signed);
    assert!(res_unsigned.cert_sha256.is_empty());
}

#[test]
fn test_list_installed_apks_graceful_on_linux() {
    let apps = sign::list_installed_apks().expect("list_installed_apks must never error on Linux");
    // On Linux desktop without Android `pm`, returns empty Vec cleanly.
    let _ = apps.len();
}

#[test]
fn test_resign_v1_v2_apk_strips_old_signing_block_and_wraps_long_names() {
    let dir = tempdir().unwrap();
    let orig_path = dir.path().join("orig.apk");
    let signed1_path = dir.path().join("signed1.apk");
    let signed2_path = dir.path().join("signed2.apk");

    let long_entry = "res/drawable-xxxhdpi-v4/super_long_asset_name_that_exceeds_seventy_two_bytes_in_jar_manifest.png";
    let raw = build_zip_bytes(&[
        ("AndroidManifest.xml", b"manifest-bytes", CompressionMethod::Deflated),
        (long_entry, b"png-placeholder-data", CompressionMethod::Deflated),
        ("resources.arsc", b"arsc-data", CompressionMethod::Stored),
        ("lib/arm64-v8a/libtest.so", b"\x7fELFso-data", CompressionMethod::Stored),
    ]);
    std::fs::write(&orig_path, &raw).unwrap();

    // First sign with default cached RS Manager cert.
    let res1 = sign::sign_and_align_apk(
        orig_path.to_str().unwrap(),
        Some(signed1_path.to_str().unwrap()),
        None,
        None,
    )
    .expect("first sign");

    // Re-sign the already v1+v2 signed APK in-place / to signed2_path.
    let res2 = sign::sign_and_align_apk(
        signed1_path.to_str().unwrap(),
        Some(signed2_path.to_str().unwrap()),
        None,
        None,
    )
    .expect("re-sign");

    assert_eq!(res1.cert_sha256, res2.cert_sha256);
    let bytes1 = std::fs::read(&signed1_path).unwrap();
    let bytes2 = std::fs::read(&signed2_path).unwrap();
    // Re-signing must strip the prior APK Signing Block rather than stacking blocks.
    assert_eq!(bytes1.len(), bytes2.len(), "re-signing should not bloat APK with duplicate signing blocks");

    verify_v2_signing_block(&bytes2);
    let mut archive = ZipArchive::new(Cursor::new(&bytes2)).expect("re-signed ZIP valid");
    let mut mf = String::new();
    archive.by_name("META-INF/MANIFEST.MF").unwrap().read_to_string(&mut mf).unwrap();
    assert!(mf.contains("\r\n "), "long entry name must wrap with CRLF+space");
    let (so_off, _) = find_entry_data_offset(&bytes2, "lib/arm64-v8a/libtest.so");
    assert_eq!(so_off % 4096, 0);
}

