use rs_core::apk::axml_arsc;
use rs_core::models;

use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::Path;

use der::Encode;
use models::{ApkEditMetaRequest, ArscUpdateItem};
use pkcs8::EncodePublicKey;
use rsa::pkcs1v15::SigningKey;
use rsa::RsaPrivateKey;
use sha2::Sha256;
use tempfile::tempdir;
use x509_cert::builder::{Builder, CertificateBuilder, Profile};
use x509_cert::name::Name;
use x509_cert::serial_number::SerialNumber;
use x509_cert::spki::SubjectPublicKeyInfoOwned;
use x509_cert::time::Validity;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

// --- Binary helpers to construct realistic synthetic `resources.arsc` and AXML ---

fn push_u16(buf: &mut Vec<u8>, v: u16) {
    buf.extend_from_slice(&v.to_le_bytes());
}

fn push_u32(buf: &mut Vec<u8>, v: u32) {
    buf.extend_from_slice(&v.to_le_bytes());
}

fn build_string_pool_utf8(strings: &[&str]) -> Vec<u8> {
    let mut offsets = Vec::with_capacity(strings.len());
    let mut data = Vec::new();
    for s in strings {
        offsets.push(data.len() as u32);
        let u16_len = s.encode_utf16().count();
        let u8_len = s.len();
        if u16_len >= 0x80 {
            data.push(((u16_len >> 8) as u8) | 0x80);
            data.push((u16_len & 0xff) as u8);
        } else {
            data.push(u16_len as u8);
        }
        if u8_len >= 0x80 {
            data.push(((u8_len >> 8) as u8) | 0x80);
            data.push((u8_len & 0xff) as u8);
        } else {
            data.push(u8_len as u8);
        }
        data.extend_from_slice(s.as_bytes());
        data.push(0);
    }
    while data.len() % 4 != 0 {
        data.push(0);
    }
    let strings_start = 28 + strings.len() * 4;
    let chunk_size = strings_start + data.len();
    let mut out = Vec::with_capacity(chunk_size);
    push_u16(&mut out, 0x0001); // RES_STRING_POOL_TYPE
    push_u16(&mut out, 28);
    push_u32(&mut out, chunk_size as u32);
    push_u32(&mut out, strings.len() as u32);
    push_u32(&mut out, 0); // style_count
    push_u32(&mut out, 0x0100); // UTF8_FLAG
    push_u32(&mut out, strings_start as u32);
    push_u32(&mut out, 0); // styles_start
    for off in offsets {
        push_u32(&mut out, off);
    }
    out.extend_from_slice(&data);
    out
}

fn build_string_pool_utf16(strings: &[&str]) -> Vec<u8> {
    let mut offsets = Vec::with_capacity(strings.len());
    let mut data = Vec::new();
    for s in strings {
        offsets.push(data.len() as u32);
        let units: Vec<u16> = s.encode_utf16().collect();
        push_u16(&mut data, units.len() as u16);
        for u in units {
            push_u16(&mut data, u);
        }
        push_u16(&mut data, 0);
    }
    while data.len() % 4 != 0 {
        data.push(0);
    }
    let strings_start = 28 + strings.len() * 4;
    let chunk_size = strings_start + data.len();
    let mut out = Vec::with_capacity(chunk_size);
    push_u16(&mut out, 0x0001);
    push_u16(&mut out, 28);
    push_u32(&mut out, chunk_size as u32);
    push_u32(&mut out, strings.len() as u32);
    push_u32(&mut out, 0);
    push_u32(&mut out, 0); // UTF-16LE (no UTF8_FLAG)
    push_u32(&mut out, strings_start as u32);
    push_u32(&mut out, 0);
    for off in offsets {
        push_u32(&mut out, off);
    }
    out.extend_from_slice(&data);
    out
}

/// Builds a `RES_TABLE_TYPE_TYPE` chunk for string entries `(key_idx, global_pool_idx)`.
fn build_arsc_type_chunk(
    type_id: u8,
    lang: [u8; 2],
    country: [u8; 2],
    entries: &[(u32, u32)],
) -> Vec<u8> {
    let header_size: u16 = 56; // 20-byte type header + 36-byte ResTable_config
    let offsets_size = entries.len() * 4;
    let entries_start = (header_size as usize) + offsets_size;

    let mut entry_offsets = Vec::with_capacity(entries.len());
    let mut entry_data = Vec::new();
    for &(key_idx, pool_idx) in entries {
        entry_offsets.push(entry_data.len() as u32);
        // ResTable_entry (8 bytes)
        push_u16(&mut entry_data, 8);
        push_u16(&mut entry_data, 0);
        push_u32(&mut entry_data, key_idx);
        // Res_value (8 bytes)
        push_u16(&mut entry_data, 8);
        entry_data.push(0);
        entry_data.push(0x03); // TYPE_STRING
        push_u32(&mut entry_data, pool_idx);
    }

    let chunk_size = entries_start + entry_data.len();
    let mut out = Vec::with_capacity(chunk_size);
    push_u16(&mut out, 0x0201); // RES_TABLE_TYPE_TYPE
    push_u16(&mut out, header_size);
    push_u32(&mut out, chunk_size as u32);
    out.push(type_id);
    out.push(0); // flags
    push_u16(&mut out, 0); // reserved
    push_u32(&mut out, entries.len() as u32);
    push_u32(&mut out, entries_start as u32);

    // ResTable_config (36 bytes)
    push_u32(&mut out, 36); // config size
    push_u16(&mut out, 0); // mcc
    push_u16(&mut out, 0); // mnc
    out.extend_from_slice(&lang);
    out.extend_from_slice(&country);
    out.resize(header_size as usize, 0);

    for off in entry_offsets {
        push_u32(&mut out, off);
    }
    out.extend_from_slice(&entry_data);
    out
}

/// Builds a realistic `resources.arsc` with default & `ru` locales.
fn build_synthetic_arsc() -> Vec<u8> {
    // Global string pool:
    // 0: "RS Demo App" (default app_name, 0x7f010000)
    // 1: "Hello World" (default greeting, 0x7f010001)
    // 2: "РС Демо Приложение" (ru app_name, 0x7f010000)
    // 3: "Привет мир" (ru greeting, 0x7f010001)
    let global_pool = build_string_pool_utf8(&[
        "RS Demo App",
        "Hello World",
        "РС Демо Приложение",
        "Привет мир",
    ]);

    let type_strings = build_string_pool_utf8(&["string"]);
    let key_strings = build_string_pool_utf8(&["app_name", "greeting"]);
    let type_default = build_arsc_type_chunk(1, [0, 0], [0, 0], &[(0, 0), (1, 1)]);
    let type_ru = build_arsc_type_chunk(1, *b"ru", [0, 0], &[(0, 2), (1, 3)]);

    let pkg_header_size: u16 = 288;
    let type_strings_off = pkg_header_size as u32;
    let key_strings_off = type_strings_off + (type_strings.len() as u32);
    let pkg_size = (pkg_header_size as usize)
        + type_strings.len()
        + key_strings.len()
        + type_default.len()
        + type_ru.len();

    let mut pkg = Vec::with_capacity(pkg_size);
    push_u16(&mut pkg, 0x0200); // RES_TABLE_PACKAGE_TYPE
    push_u16(&mut pkg, pkg_header_size);
    push_u32(&mut pkg, pkg_size as u32);
    push_u32(&mut pkg, 0x7f); // package id

    // 128 UTF-16LE code units for package name "com.example.demo"
    let pkg_name_units: Vec<u16> = "com.example.demo".encode_utf16().collect();
    for i in 0..128 {
        push_u16(&mut pkg, pkg_name_units.get(i).copied().unwrap_or(0));
    }
    push_u32(&mut pkg, type_strings_off);
    push_u32(&mut pkg, 1); // last_public_type
    push_u32(&mut pkg, key_strings_off);
    push_u32(&mut pkg, 2); // last_public_key
    push_u32(&mut pkg, 0); // type_id_offset

    pkg.extend_from_slice(&type_strings);
    pkg.extend_from_slice(&key_strings);
    pkg.extend_from_slice(&type_default);
    pkg.extend_from_slice(&type_ru);

    let total_size = 12 + global_pool.len() + pkg.len();
    let mut table = Vec::with_capacity(total_size);
    push_u16(&mut table, 0x0002); // RES_TABLE_TYPE
    push_u16(&mut table, 12);
    push_u32(&mut table, total_size as u32);
    push_u32(&mut table, 1); // package_count
    table.extend_from_slice(&global_pool);
    table.extend_from_slice(&pkg);
    table
}

fn create_synthetic_apk(apk_path: &Path, manifest_xml: &str, arsc_bytes: Option<&[u8]>) {
    let manifest_axml = axml_arsc::encode_axml_bytes(manifest_xml).expect("encode manifest");
    let file = File::create(apk_path).expect("create apk");
    let mut zip = ZipWriter::new(file);

    zip.start_file(
        "AndroidManifest.xml",
        SimpleFileOptions::default().compression_method(CompressionMethod::Deflated),
    )
    .unwrap();
    zip.write_all(&manifest_axml).unwrap();

    if let Some(arsc) = arsc_bytes {
        zip.start_file(
            "resources.arsc",
            SimpleFileOptions::default().compression_method(CompressionMethod::Stored),
        )
        .unwrap();
        zip.write_all(arsc).unwrap();
    }

    zip.start_file(
        "classes.dex",
        SimpleFileOptions::default().compression_method(CompressionMethod::Deflated),
    )
    .unwrap();
    zip.write_all(b"dex\n035\0synthetic").unwrap();

    zip.start_file(
        "classes2.dex",
        SimpleFileOptions::default().compression_method(CompressionMethod::Deflated),
    )
    .unwrap();
    zip.write_all(b"dex\n035\0synthetic2").unwrap();

    zip.start_file(
        "lib/arm64-v8a/libtest.so",
        SimpleFileOptions::default().compression_method(CompressionMethod::Stored),
    )
    .unwrap();
    zip.write_all(b"\x7fELFdummy-arm64").unwrap();

    zip.start_file(
        "lib/armeabi-v7a/libtest.so",
        SimpleFileOptions::default().compression_method(CompressionMethod::Stored),
    )
    .unwrap();
    zip.write_all(b"\x7fELFdummy-armv7").unwrap();

    zip.finish().unwrap();
}

fn generate_test_cert_der() -> Vec<u8> {
    let mut rng = rand::thread_rng();
    let priv_key = RsaPrivateKey::new(&mut rng, 2048).expect("rsa keygen");
    let spki_doc = priv_key
        .to_public_key()
        .to_public_key_der()
        .expect("spki der");
    let spki = SubjectPublicKeyInfoOwned::try_from(spki_doc.as_bytes()).expect("spki owned");
    let signer = SigningKey::<Sha256>::new(priv_key);
    let subject: Name = "CN=RS Manager Test,O=RS".parse().expect("parse DN");
    let serial = SerialNumber::from(0x0123_4567_u32);
    let validity = Validity::from_now(std::time::Duration::from_secs(3600 * 24)).expect("validity");
    let builder = CertificateBuilder::new(
        Profile::Root,
        serial,
        validity,
        subject,
        spki,
        &signer,
    )
    .expect("cert builder");
    let cert = builder.build().expect("build cert");
    cert.to_der().expect("cert der")
}

/// Inserts an APK Signing Block (v2 ID `0x7109871a`) right before the ZIP Central Directory
/// and updates the EOCD Central Directory offset.
fn inject_v2_sig_block(apk_path: &Path, cert_der: &[u8]) {
    let bytes = fs::read(apk_path).expect("read apk");
    let eocd_pos = (0..=bytes.len() - 22)
        .rev()
        .find(|&p| &bytes[p..p + 4] == b"PK\x05\x06")
        .expect("find EOCD");
    let cd_offset = u32::from_le_bytes([
        bytes[eocd_pos + 16],
        bytes[eocd_pos + 17],
        bytes[eocd_pos + 18],
        bytes[eocd_pos + 19],
    ]) as usize;

    // Build minimal v2 signer payload holding cert_der:
    // signed_data = [digests(len=0)] [certs(len=4+cert.len(), cert)] [attrs(len=0)]
    let mut signed_data = Vec::new();
    push_u32(&mut signed_data, 0); // digests
    push_u32(&mut signed_data, (4 + cert_der.len()) as u32); // certificates len
    push_u32(&mut signed_data, cert_der.len() as u32);
    signed_data.extend_from_slice(cert_der);
    push_u32(&mut signed_data, 0); // additional attributes

    let mut signer = Vec::new();
    push_u32(&mut signer, signed_data.len() as u32);
    signer.extend_from_slice(&signed_data);
    push_u32(&mut signer, 0); // signatures
    push_u32(&mut signer, 0); // public key

    let mut v2_val = Vec::new();
    push_u32(&mut v2_val, (4 + signer.len()) as u32);
    push_u32(&mut v2_val, signer.len() as u32);
    v2_val.extend_from_slice(&signer);

    let pair_len = (4 + v2_val.len()) as u64;
    let block_size = 8 + pair_len + 8 + 16; // pair + footer_size(8) + magic(16)

    let mut sig_block = Vec::new();
    sig_block.extend_from_slice(&block_size.to_le_bytes());
    sig_block.extend_from_slice(&pair_len.to_le_bytes());
    push_u32(&mut sig_block, 0x7109_871a); // APK_SIG_SCHEME_V2_ID
    sig_block.extend_from_slice(&v2_val);
    sig_block.extend_from_slice(&block_size.to_le_bytes());
    sig_block.extend_from_slice(b"APK Sig Block 42");

    let new_cd_offset = (cd_offset + sig_block.len()) as u32;
    let mut out = Vec::with_capacity(bytes.len() + sig_block.len());
    out.extend_from_slice(&bytes[..cd_offset]);
    out.extend_from_slice(&sig_block);
    out.extend_from_slice(&bytes[cd_offset..]);

    let new_eocd_pos = eocd_pos + sig_block.len();
    out[new_eocd_pos + 16..new_eocd_pos + 20].copy_from_slice(&new_cd_offset.to_le_bytes());
    fs::write(apk_path, out).expect("write v2 signed apk");
}

// --- Tests ---

#[test]
fn axml_roundtrip_cyrillic_and_typed_values() {
    let xml = r##"<?xml version="1.0" encoding="utf-8"?>
<manifest xmlns:android="http://schemas.android.com/apk/res/android"
    package="com.rsmanager.cyrillic"
    android:versionCode="42"
    android:versionName="2.5.0-бета">
  <uses-sdk android:minSdkVersion="24" android:targetSdkVersion="34" />
  <uses-permission android:name="android.permission.INTERNET" />
  <application
      android:label="Менеджер Файлов &amp; APK"
      android:icon="@0x7f020001"
      android:theme="?0x01010030"
      android:debuggable="true"
      android:allowBackup="false">
    <activity android:name=".MainActivity" android:exported="true">
      <meta-data android:name="accent" android:value="#ff112233" />
      <meta-data android:name="padding" android:value="16dp" />
      <meta-data android:name="ratio" android:value="50%" />
      <meta-data android:name="flags" android:value="0x1a" />
    </activity>
    <note>Привет, мир!</note>
  </application>
</manifest>"##;

    let binary = axml_arsc::encode_axml_bytes(xml).expect("encode axml");
    // Verify RES_XML_TYPE header (0x0003) and exact total size.
    assert_eq!(&binary[0..2], &0x0003u16.to_le_bytes());
    let encoded_size = u32::from_le_bytes([binary[4], binary[5], binary[6], binary[7]]) as usize;
    assert_eq!(encoded_size, binary.len());

    let decoded = axml_arsc::decode_axml_bytes(&binary).expect("decode axml");
    assert!(decoded.contains("xmlns:android=\"http://schemas.android.com/apk/res/android\""));
    assert!(decoded.contains("package=\"com.rsmanager.cyrillic\""));
    assert!(decoded.contains("android:versionCode=\"42\""));
    assert!(decoded.contains("android:versionName=\"2.5.0-бета\""));
    assert!(decoded.contains("android:minSdkVersion=\"24\""));
    assert!(decoded.contains("android:targetSdkVersion=\"34\""));
    assert!(decoded.contains("android:label=\"Менеджер Файлов &amp; APK\""));
    assert!(decoded.contains("android:icon=\"@0x7f020001\""));
    assert!(decoded.contains("android:theme=\"?0x01010030\""));
    assert!(decoded.contains("android:debuggable=\"true\""));
    assert!(decoded.contains("android:allowBackup=\"false\""));
    assert!(decoded.contains("android:value=\"#ff112233\""));
    assert!(decoded.contains("android:value=\"16dp\""));
    assert!(decoded.contains("android:value=\"50%\""));
    assert!(decoded.contains("android:value=\"0x1a\""));
    assert!(decoded.contains("<note>Привет, мир!</note>"));

    // Second roundtrip must produce identical decoded output.
    let binary2 = axml_arsc::encode_axml_bytes(&decoded).expect("re-encode axml");
    let decoded2 = axml_arsc::decode_axml_bytes(&binary2).expect("re-decode axml");
    assert_eq!(decoded, decoded2);
}

#[test]
fn decode_axml_plain_xml_passthrough_and_utf16_pool() {
    let plain = "  <?xml version=\"1.0\"?>\n<manifest package=\"com.plain\" />";
    let passthrough = axml_arsc::decode_axml_bytes(plain.as_bytes()).expect("plain passthrough");
    assert_eq!(passthrough, plain);

    // Hand-build minimal AXML using a UTF-16LE string pool (no UTF8_FLAG).
    let pool = build_string_pool_utf16(&["manifest", "package", "com.utf16.тест"]);
    let mut body = Vec::new();
    // START_ELEMENT: <manifest package="com.utf16.тест">
    push_u16(&mut body, 0x0102);
    push_u16(&mut body, 16);
    push_u32(&mut body, 16 + 20 + 20);
    push_u32(&mut body, 1);
    push_u32(&mut body, 0xffff_ffff);
    push_u32(&mut body, 0xffff_ffff); // ns
    push_u32(&mut body, 0); // "manifest"
    push_u16(&mut body, 20);
    push_u16(&mut body, 20);
    push_u16(&mut body, 1);
    push_u16(&mut body, 0);
    push_u16(&mut body, 0);
    push_u16(&mut body, 0);
    // Attribute: package="com.utf16.тест"
    push_u32(&mut body, 0xffff_ffff);
    push_u32(&mut body, 1);
    push_u32(&mut body, 2);
    push_u16(&mut body, 8);
    body.push(0);
    body.push(0x03); // TYPE_STRING
    push_u32(&mut body, 2);
    // END_ELEMENT
    push_u16(&mut body, 0x0103);
    push_u16(&mut body, 16);
    push_u32(&mut body, 24);
    push_u32(&mut body, 2);
    push_u32(&mut body, 0xffff_ffff);
    push_u32(&mut body, 0xffff_ffff);
    push_u32(&mut body, 0);

    let total = 8 + pool.len() + body.len();
    let mut axml = Vec::with_capacity(total);
    push_u16(&mut axml, 0x0003);
    push_u16(&mut axml, 8);
    push_u32(&mut axml, total as u32);
    axml.extend_from_slice(&pool);
    axml.extend_from_slice(&body);

    let decoded = axml_arsc::decode_axml_bytes(&axml).expect("decode utf16 axml");
    assert!(decoded.contains("package=\"com.utf16.тест\""));
}

#[test]
fn decompile_and_save_axml_vfs_and_standalone() {
    let dir = tempdir().unwrap();
    let apk_path = dir.path().join("sample.apk");
    let xml = r#"<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="com.vfs.orig" android:versionCode="1"><application android:label="Orig" /></manifest>"#;
    create_synthetic_apk(&apk_path, xml, None);

    // VFS path decompilation
    let vfs_path = format!("{}!/AndroidManifest.xml", apk_path.display());
    let text = axml_arsc::decompile_axml(&vfs_path).expect("decompile from apk");
    assert!(text.contains("package=\"com.vfs.orig\""));

    // Standalone file decompilation
    let standalone_bin = dir.path().join("layout.xml");
    fs::write(&standalone_bin, axml_arsc::encode_axml_bytes(xml).unwrap()).unwrap();
    let text2 = axml_arsc::decompile_axml(standalone_bin.to_str().unwrap())
        .expect("decompile standalone");
    assert!(text2.contains("package=\"com.vfs.orig\""));

    // Save updated AXML back into APK
    let updated_xml = text.replace("com.vfs.orig", "com.vfs.updated");
    let entry = axml_arsc::save_axml_in_apk(
        apk_path.to_str().unwrap(),
        "AndroidManifest.xml",
        &updated_xml,
    )
    .expect("save axml in apk");
    assert_eq!(entry.name, "sample.apk");
    assert!(entry.size > 0);

    let reloaded = axml_arsc::decompile_axml(&vfs_path).expect("reload updated manifest");
    assert!(reloaded.contains("package=\"com.vfs.updated\""));
}

#[test]
fn inspect_apk_extracts_manifest_arsc_label_abis_dex_and_components() {
    let dir = tempdir().unwrap();
    let apk_path = dir.path().join("inspect.apk");
    let arsc = build_synthetic_arsc();
    let manifest_xml = r#"<manifest xmlns:android="http://schemas.android.com/apk/res/android"
        package="com.example.demo"
        android:versionCode="105"
        android:versionName="1.0.5">
      <uses-sdk android:minSdkVersion="23" android:targetSdkVersion="35" />
      <uses-permission android:name="android.permission.INTERNET" />
      <uses-permission android:name="android.permission.READ_EXTERNAL_STORAGE" />
      <application android:label="@0x7f010000">
        <activity android:name="com.example.demo.MainActivity" />
        <activity android:name="com.example.demo.SettingsActivity" />
        <service android:name="com.example.demo.SyncService" />
        <receiver android:name="com.example.demo.BootReceiver" />
        <provider android:name="com.example.demo.FileProvider" />
      </application>
    </manifest>"#;

    create_synthetic_apk(&apk_path, manifest_xml, Some(&arsc));

    let info = axml_arsc::inspect_apk(apk_path.to_str().unwrap()).expect("inspect apk");
    assert_eq!(info.package_name, "com.example.demo");
    // Resolved from resources.arsc (@0x7f010000 -> default locale "RS Demo App")
    assert_eq!(info.app_label.as_deref(), Some("RS Demo App"));
    assert_eq!(info.version_name.as_deref(), Some("1.0.5"));
    assert_eq!(info.version_code, Some(105));
    assert_eq!(info.min_sdk, Some(23));
    assert_eq!(info.target_sdk, Some(35));
    assert_eq!(
        info.permissions,
        vec![
            "android.permission.INTERNET",
            "android.permission.READ_EXTERNAL_STORAGE"
        ]
    );
    assert_eq!(
        info.activities,
        vec![
            "com.example.demo.MainActivity",
            "com.example.demo.SettingsActivity"
        ]
    );
    assert_eq!(info.services, vec!["com.example.demo.SyncService"]);
    assert_eq!(info.receivers, vec!["com.example.demo.BootReceiver"]);
    assert_eq!(info.providers, vec!["com.example.demo.FileProvider"]);
    assert_eq!(info.native_abis, vec!["arm64-v8a", "armeabi-v7a"]);
    assert_eq!(info.dex_files, vec!["classes.dex", "classes2.dex"]);
    assert!(info.has_resources_arsc);
    assert!(info.size > 0);
    assert!(info.signature.is_none());
}

#[test]
fn inspect_apk_detects_v1_and_v2_signatures_and_cert_fingerprints() {
    let dir = tempdir().unwrap();
    let apk_path = dir.path().join("signed.apk");
    let cert_der = generate_test_cert_der();

    let manifest_axml = axml_arsc::encode_axml_bytes(
        r#"<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="com.signed.app"><application android:label="Signed" /></manifest>"#,
    )
    .unwrap();

    {
        let file = File::create(&apk_path).unwrap();
        let mut zip = ZipWriter::new(file);
        zip.start_file("AndroidManifest.xml", SimpleFileOptions::default())
            .unwrap();
        zip.write_all(&manifest_axml).unwrap();
        zip.start_file("META-INF/CERT.RSA", SimpleFileOptions::default())
            .unwrap();
        zip.write_all(&cert_der).unwrap();
        zip.finish().unwrap();
    }

    inject_v2_sig_block(&apk_path, &cert_der);

    let info = axml_arsc::inspect_apk(apk_path.to_str().unwrap()).expect("inspect signed apk");
    let sig = info.signature.expect("signature should be detected");
    assert!(sig.signature_schemes.contains(&"v1".to_string()));
    assert!(sig.signature_schemes.contains(&"v2".to_string()));
    assert!(sig.subject.contains("RS Manager Test"));
    assert!(sig.issuer.contains("RS Manager Test"));
    assert_eq!(sig.serial, "01234567");
    assert_eq!(sig.sha256_fingerprint.split(':').count(), 32);
    assert_eq!(sig.sha1_fingerprint.split(':').count(), 20);
}

#[test]
fn edit_apk_metadata_updates_package_label_version_and_debuggable() {
    let dir = tempdir().unwrap();
    let src_apk = dir.path().join("orig.apk");
    let cloned_apk = dir.path().join("cloned.apk");
    let arsc = build_synthetic_arsc();

    let manifest_xml = r#"<manifest xmlns:android="http://schemas.android.com/apk/res/android"
        package="com.orig.app"
        android:versionCode="10"
        android:versionName="1.0">
      <application android:label="Orig Label" android:debuggable="false">
        <activity android:name=".MainActivity" />
      </application>
    </manifest>"#;
    create_synthetic_apk(&src_apk, manifest_xml, Some(&arsc));

    let req = ApkEditMetaRequest {
        apk_path: src_apk.to_string_lossy().into_owned(),
        output_path: Some(cloned_apk.to_string_lossy().into_owned()),
        new_package_name: Some("com.cloned.pro".to_string()),
        new_app_label: Some("Клон Приложения".to_string()),
        new_version_name: Some("9.9.9".to_string()),
        new_version_code: Some(999),
        debuggable: Some(true),
        auto_sign: false,
    };

    let res = axml_arsc::edit_apk_metadata(&req).expect("edit metadata");
    assert_eq!(res.output_path, cloned_apk.to_string_lossy());
    assert!(!res.v1_signed);
    assert!(!res.v2_signed);
    assert!(!res.aligned);

    // Original APK remains untouched.
    let orig_info = axml_arsc::inspect_apk(src_apk.to_str().unwrap()).unwrap();
    assert_eq!(orig_info.package_name, "com.orig.app");

    // Cloned APK reflects all edited fields and keeps resources.arsc Stored.
    let cloned_info = axml_arsc::inspect_apk(cloned_apk.to_str().unwrap()).unwrap();
    assert_eq!(cloned_info.package_name, "com.cloned.pro");
    assert_eq!(cloned_info.app_label.as_deref(), Some("Клон Приложения"));
    assert_eq!(cloned_info.version_name.as_deref(), Some("9.9.9"));
    assert_eq!(cloned_info.version_code, Some(999));

    let manifest_text =
        axml_arsc::decompile_axml(&format!("{}!/AndroidManifest.xml", cloned_apk.display()))
            .unwrap();
    assert!(manifest_text.contains("android:debuggable=\"true\""));
}

#[test]
fn list_and_update_arsc_strings_roundtrip_and_preserve_stored_compression() {
    let dir = tempdir().unwrap();
    let apk_path = dir.path().join("arsc_edit.apk");
    let arsc = build_synthetic_arsc();
    let manifest_xml = r#"<manifest xmlns:android="http://schemas.android.com/apk/res/android"
        package="com.example.demo"
        android:versionCode="1"
        android:versionName="1.0">
      <application android:label="@0x7f010000" />
    </manifest>"#;
    create_synthetic_apk(&apk_path, manifest_xml, Some(&arsc));

    let all = axml_arsc::list_arsc_strings(apk_path.to_str().unwrap(), None, None)
        .expect("list all arsc strings");
    assert_eq!(all.len(), 4);

    let ru_only = axml_arsc::list_arsc_strings(apk_path.to_str().unwrap(), Some("ru"), None)
        .expect("filter locale ru");
    assert_eq!(ru_only.len(), 2);
    assert!(ru_only.iter().all(|e| e.locale == "ru"));

    let query_hits = axml_arsc::list_arsc_strings(apk_path.to_str().unwrap(), None, Some("greeting"))
        .expect("filter query greeting");
    assert_eq!(query_hits.len(), 2);

    // Update pool index 0 (default app_name) and pool index 3 (ru greeting) with longer UTF-8 strings.
    let updates = vec![
        ArscUpdateItem {
            pool_index: 0,
            new_value: "RS Manager Ultra Edition".to_string(),
        },
        ArscUpdateItem {
            pool_index: 3,
            new_value: "Добро пожаловать в RS Manager!".to_string(),
        },
    ];
    let sign_res = axml_arsc::update_arsc_strings(apk_path.to_str().unwrap(), &updates, false)
        .expect("update arsc strings");
    assert_eq!(sign_res.output_path, apk_path.to_string_lossy());

    // Verify resources.arsc in ZIP is still CompressionMethod::Stored and header chunk_size is exact.
    {
        let file = File::open(&apk_path).unwrap();
        let mut archive = ZipArchive::new(file).unwrap();
        let mut arsc_entry = archive.by_name("resources.arsc").unwrap();
        assert_eq!(arsc_entry.compression(), CompressionMethod::Stored);
        let mut updated_arsc = Vec::new();
        arsc_entry.read_to_end(&mut updated_arsc).unwrap();
        let header_size = u32::from_le_bytes([
            updated_arsc[4],
            updated_arsc[5],
            updated_arsc[6],
            updated_arsc[7],
        ]) as usize;
        assert_eq!(header_size, updated_arsc.len());
    }

    // Verify updated strings are read back cleanly.
    let after = axml_arsc::list_arsc_strings(apk_path.to_str().unwrap(), None, None).unwrap();
    assert_eq!(after.len(), 4);
    assert_eq!(
        after.iter().find(|e| e.pool_index == 0).unwrap().value,
        "RS Manager Ultra Edition"
    );
    assert_eq!(
        after.iter().find(|e| e.pool_index == 1).unwrap().value,
        "Hello World"
    );
    assert_eq!(
        after.iter().find(|e| e.pool_index == 2).unwrap().value,
        "РС Демо Приложение"
    );
    assert_eq!(
        after.iter().find(|e| e.pool_index == 3).unwrap().value,
        "Добро пожаловать в RS Manager!"
    );

    // inspect_apk should now resolve `@0x7f010000` to the updated app name!
    let info = axml_arsc::inspect_apk(apk_path.to_str().unwrap()).unwrap();
    assert_eq!(info.app_label.as_deref(), Some("RS Manager Ultra Edition"));
}

#[test]
fn arsc_simplified_utf16_pool_fallback_and_update() {
    let dir = tempdir().unwrap();
    let apk_path = dir.path().join("simple_arsc.apk");

    // Simplified resources.arsc with 0 packages and a UTF-16LE global string pool.
    let pool = build_string_pool_utf16(&["Alpha", "Бета"]);
    let total = 12 + pool.len();
    let mut arsc = Vec::with_capacity(total);
    push_u16(&mut arsc, 0x0002);
    push_u16(&mut arsc, 12);
    push_u32(&mut arsc, total as u32);
    push_u32(&mut arsc, 0);
    arsc.extend_from_slice(&pool);

    let manifest = r#"<manifest xmlns:android="http://schemas.android.com/apk/res/android" package="com.simple" />"#;
    create_synthetic_apk(&apk_path, manifest, Some(&arsc));

    let listed = axml_arsc::list_arsc_strings(apk_path.to_str().unwrap(), None, None).unwrap();
    assert_eq!(listed.len(), 2);
    assert_eq!(listed[0].value, "Alpha");
    assert_eq!(listed[1].value, "Бета");

    axml_arsc::update_arsc_strings(
        apk_path.to_str().unwrap(),
        &[ArscUpdateItem {
            pool_index: 1,
            new_value: "Гамма-обновлённая".to_string(),
        }],
        false,
    )
    .unwrap();

    let updated = axml_arsc::list_arsc_strings(apk_path.to_str().unwrap(), None, None).unwrap();
    assert_eq!(updated[0].value, "Alpha");
    assert_eq!(updated[1].value, "Гамма-обновлённая");
}
