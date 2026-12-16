use std::fs;
use std::io::{Cursor, Read, Write};

use sha1::{Digest, Sha1};
use tempfile::tempdir;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

use rs_core::apk::dex;
use rs_core::{error, models};

const NO_INDEX: u32 = 0xFFFF_FFFF;

fn adler32_ref(data: &[u8]) -> u32 {
    let mut a: u32 = 1;
    let mut b: u32 = 0;
    for &byte in data {
        a = (a + u32::from(byte)) % 65_521;
        b = (b + a) % 65_521;
    }
    (b << 16) | a
}

fn sha1_ref(data: &[u8]) -> [u8; 20] {
    let mut h = Sha1::new();
    h.update(data);
    h.finalize().into()
}

fn verify_dex_header_integrity(dex_bytes: &[u8]) {
    assert!(dex_bytes.len() >= 112, "DEX shorter than 112-byte header");
    let file_size = u32::from_le_bytes(dex_bytes[32..36].try_into().unwrap()) as usize;
    assert_eq!(file_size, dex_bytes.len(), "DEX file_size mismatch");

    let expected_sha1 = sha1_ref(&dex_bytes[32..]);
    assert_eq!(
        &dex_bytes[12..32],
        &expected_sha1[..],
        "DEX SHA-1 signature mismatch"
    );

    let expected_adler = adler32_ref(&dex_bytes[12..]);
    let stored_adler = u32::from_le_bytes(dex_bytes[8..12].try_into().unwrap());
    assert_eq!(stored_adler, expected_adler, "DEX Adler-32 checksum mismatch");
}

fn push_uleb128(buf: &mut Vec<u8>, mut v: u32) {
    loop {
        let mut b = (v & 0x7f) as u8;
        v >>= 7;
        if v != 0 {
            b |= 0x80;
        }
        buf.push(b);
        if v == 0 {
            break;
        }
    }
}

fn encode_mutf8_item(buf: &mut Vec<u8>, s: &str) {
    let units: Vec<u16> = s.encode_utf16().collect();
    push_uleb128(buf, units.len() as u32);
    for u in units {
        if u == 0 {
            buf.extend_from_slice(&[0xc0, 0x80]);
        } else if u < 0x80 {
            buf.push(u as u8);
        } else if u < 0x0800 {
            buf.push(0xc0 | ((u >> 6) as u8));
            buf.push(0x80 | ((u & 0x3f) as u8));
        } else {
            buf.push(0xe0 | ((u >> 12) as u8));
            buf.push(0x80 | (((u >> 6) & 0x3f) as u8));
            buf.push(0x80 | ((u & 0x3f) as u8));
        }
    }
    buf.push(0);
}

fn align4(buf: &mut Vec<u8>) {
    while !buf.len().is_multiple_of(4) {
        buf.push(0);
    }
}

/// Builds a spec-compliant synthetic DEX file containing `class_desc` (`Ldev/rsmanager/Demo;` by
/// default), fields, direct + virtual methods with rich Dalvik bytecode, valid SHA-1 & Adler-32.
fn build_synthetic_dex(version: &[u8; 3], class_desc: &str, greeting: &str) -> Vec<u8> {
    // String pool (indices 0..=14)
    let strings: Vec<&str> = vec![
        "Demo.java",                     // 0
        "I",                             // 1
        "Ljava/io/PrintStream;",         // 2
        "Ljava/io/Serializable;",        // 3
        "Ljava/lang/Object;",            // 4
        "Ljava/lang/String;",            // 5
        class_desc,                      // 6
        "TAG",                           // 7
        "V",                             // 8
        "VL",                            // 9  (shorty for (Ljava/lang/String;)V)
        "<init>",                        // 10
        "count",                         // 11
        greeting,                        // 12
        "println",                       // 13
        "run",                           // 14
        "out",                           // 15
        "fallbackTest",                  // 16
        "Hello 🚀 World",                // 17
    ];

    // Type IDs -> string indices
    let types: Vec<u32> = vec![
        1, // 0: I
        2, // 1: Ljava/io/PrintStream;
        3, // 2: Ljava/io/Serializable;
        4, // 3: Ljava/lang/Object;
        5, // 4: Ljava/lang/String;
        6, // 5: class_desc (Ldev/rsmanager/Demo;)
        8, // 6: V
    ];

    // Proto IDs: (shorty_idx, return_type_idx, param_type_indices)
    let protos: Vec<(u32, u32, Vec<u16>)> = vec![
        (8, 6, vec![]),     // 0: ()V
        (9, 6, vec![4]),    // 1: (Ljava/lang/String;)V
    ];

    // Field IDs: (class_type_idx, type_idx, name_str_idx)
    let fields: Vec<(u16, u16, u32)> = vec![
        (5, 4, 7),  // 0: Ldev/rsmanager/Demo;->TAG:Ljava/lang/String;
        (5, 0, 11), // 1: Ldev/rsmanager/Demo;->count:I
        (1, 1, 15), // 2: Ljava/io/PrintStream;->out:Ljava/io/PrintStream;
    ];

    // Method IDs: (class_type_idx, proto_idx, name_str_idx)
    let methods: Vec<(u16, u16, u32)> = vec![
        (3, 0, 10), // 0: Ljava/lang/Object;-><init>()V
        (5, 0, 10), // 1: Ldev/rsmanager/Demo;-><init>()V
        (5, 0, 14), // 2: Ldev/rsmanager/Demo;->run()V
        (1, 1, 13), // 3: Ljava/io/PrintStream;->println(Ljava/lang/String;)V
        (5, 0, 16), // 4: Ldev/rsmanager/Demo;->fallbackTest()V
    ];

    // Layout calculation
    let header_size = 112usize;
    let string_ids_off = header_size;
    let type_ids_off = string_ids_off + strings.len() * 4;
    let proto_ids_off = type_ids_off + types.len() * 4;
    let field_ids_off = proto_ids_off + protos.len() * 12;
    let method_ids_off = field_ids_off + fields.len() * 8;
    let class_defs_off = method_ids_off + methods.len() * 8;
    let data_off = class_defs_off + 32; // 1 class_def

    let mut buf = vec![0u8; data_off];

    // 1. Write type_list for proto #1: (Ljava/lang/String;)
    align4(&mut buf);
    let proto1_params_off = buf.len() as u32;
    buf.extend_from_slice(&1u32.to_le_bytes());
    buf.extend_from_slice(&4u16.to_le_bytes()); // Ljava/lang/String;

    // 2. Write interfaces type_list: [Ljava/io/Serializable;]
    align4(&mut buf);
    let interfaces_off = buf.len() as u32;
    buf.extend_from_slice(&1u32.to_le_bytes());
    buf.extend_from_slice(&2u16.to_le_bytes()); // Ljava/io/Serializable;

    // 3. Write string_data_items and record offsets
    let mut string_offs = Vec::with_capacity(strings.len());
    for s in &strings {
        string_offs.push(buf.len() as u32);
        encode_mutf8_item(&mut buf, s);
    }

    // 4. Write code_items
    // 4a. <init>()V: invoke-direct {v0}, Ljava/lang/Object;-><init>()V ; return-void
    align4(&mut buf);
    let init_code_off = buf.len() as u32;
    let init_insns: Vec<u16> = vec![
        0x1070, // invoke-direct count=1 (A=1, G=0, op=0x70)
        0x0000, // method_idx 0: Object.<init>()V
        0x0000, // C=v0
        0x000e, // return-void
    ];
    write_code_item(&mut buf, 1, 1, 1, &init_insns);

    // 4b. run()V:
    //   0: const/4 v0, 0x1             (0x1012)
    //   1: const-string v1, greeting   (0x011a, 0x000c)
    //   3: sget-object v2, out         (0x0262, 0x0002)
    //   5: iget v3, v0, count          (0x0352, 0x0001)
    //   7: add-int/lit8 v3, v3, 0x1    (0x03d8, 0x0103)
    //   9: if-eqz v3, +5 (-> 14)       (0x0338, 0x0005)
    //  11: invoke-virtual {v2, v1}, println (0x206e, 0x0003, 0x0012)
    //  14: invoke-virtual/range {v2 .. v3}, println (0x0274, 0x0003, 0x0002)
    //  17: const-string/jumbo v1, "Hello 🚀 World" (0x011b, 0x0011, 0x0000)
    //  20: return-void                 (0x000e)
    align4(&mut buf);
    let run_code_off = buf.len() as u32;
    let run_insns: Vec<u16> = vec![
        0x1012, // const/4 v0, 0x1
        0x011a, 12, // const-string v1, string@12 (greeting)
        0x0262, 2, // sget-object v2, field@2 (out)
        0x0352, 1, // iget v3, v0, field@1 (count)
        0x03d8, 0x0103, // add-int/lit8 v3, v3, 0x1
        0x0338, 0x0005, // if-eqz v3, +5 (target pc=14)
        0x206e, 3, 0x0012, // invoke-virtual {v2, v1}, method@3 (println)
        0x0274, 3, 0x0002, // invoke-virtual/range {v2 .. v3}, method@3
        0x011b, 17, 0x0000, // const-string/jumbo v1, string@17
        0x000e, // return-void
    ];
    write_code_item(&mut buf, 4, 1, 2, &run_insns);

    // 4c. fallbackTest()V: unknown opcode 0x00e3 followed by return-void
    align4(&mut buf);
    let fallback_code_off = buf.len() as u32;
    let fallback_insns: Vec<u16> = vec![
        0x12e3, // unknown/reserved opcode 0xe3 -> .word 0x12e3
        0x000e, // return-void
    ];
    write_code_item(&mut buf, 1, 1, 0, &fallback_insns);

    // 5. Write class_data_item
    let class_data_off = buf.len() as u32;
    push_uleb128(&mut buf, 1); // static_fields_size
    push_uleb128(&mut buf, 1); // instance_fields_size
    push_uleb128(&mut buf, 1); // direct_methods_size
    push_uleb128(&mut buf, 2); // virtual_methods_size

    // static field: idx 0 (TAG), public static final (0x0019)
    push_uleb128(&mut buf, 0);
    push_uleb128(&mut buf, 0x0019);

    // instance field: idx 1 (count), private (0x0002)
    push_uleb128(&mut buf, 1);
    push_uleb128(&mut buf, 0x0002);

    // direct method: idx 1 (<init>), public constructor (0x10001)
    push_uleb128(&mut buf, 1);
    push_uleb128(&mut buf, 0x0001_0001);
    push_uleb128(&mut buf, init_code_off);

    // virtual method #1: idx 2 (run), public (0x0001)
    push_uleb128(&mut buf, 2);
    push_uleb128(&mut buf, 0x0001);
    push_uleb128(&mut buf, run_code_off);

    // virtual method #2: idx 4 (fallbackTest), diff = 4 - 2 = 2, public (0x0001)
    push_uleb128(&mut buf, 2);
    push_uleb128(&mut buf, 0x0001);
    push_uleb128(&mut buf, fallback_code_off);

    align4(&mut buf);

    // 6. Populate ID tables
    for (i, &off) in string_offs.iter().enumerate() {
        let p = string_ids_off + i * 4;
        buf[p..p + 4].copy_from_slice(&off.to_le_bytes());
    }
    for (i, &str_idx) in types.iter().enumerate() {
        let p = type_ids_off + i * 4;
        buf[p..p + 4].copy_from_slice(&str_idx.to_le_bytes());
    }
    for (i, (shorty, ret, params)) in protos.iter().enumerate() {
        let p = proto_ids_off + i * 12;
        buf[p..p + 4].copy_from_slice(&shorty.to_le_bytes());
        buf[p + 4..p + 8].copy_from_slice(&ret.to_le_bytes());
        let p_off = if params.is_empty() { 0 } else { proto1_params_off };
        buf[p + 8..p + 12].copy_from_slice(&p_off.to_le_bytes());
    }
    for (i, &(cls, ty, name)) in fields.iter().enumerate() {
        let p = field_ids_off + i * 8;
        buf[p..p + 2].copy_from_slice(&cls.to_le_bytes());
        buf[p + 2..p + 4].copy_from_slice(&ty.to_le_bytes());
        buf[p + 4..p + 8].copy_from_slice(&name.to_le_bytes());
    }
    for (i, &(cls, proto, name)) in methods.iter().enumerate() {
        let p = method_ids_off + i * 8;
        buf[p..p + 2].copy_from_slice(&cls.to_le_bytes());
        buf[p + 2..p + 4].copy_from_slice(&proto.to_le_bytes());
        buf[p + 4..p + 8].copy_from_slice(&name.to_le_bytes());
    }

    // 7. Populate class_def #0
    let cd = class_defs_off;
    buf[cd..cd + 4].copy_from_slice(&5u32.to_le_bytes()); // class_idx = 5 (Ldev/rsmanager/Demo;)
    buf[cd + 4..cd + 8].copy_from_slice(&0x0011u32.to_le_bytes()); // public final
    buf[cd + 8..cd + 12].copy_from_slice(&3u32.to_le_bytes()); // superclass_idx = 3 (Object)
    buf[cd + 12..cd + 16].copy_from_slice(&interfaces_off.to_le_bytes());
    buf[cd + 16..cd + 20].copy_from_slice(&0u32.to_le_bytes()); // source_file_idx = 0 ("Demo.java")
    buf[cd + 20..cd + 24].copy_from_slice(&0u32.to_le_bytes()); // annotations_off
    buf[cd + 24..cd + 28].copy_from_slice(&class_data_off.to_le_bytes());
    buf[cd + 28..cd + 32].copy_from_slice(&0u32.to_le_bytes()); // static_values_off

    // 8. Populate DEX header
    let file_size = buf.len() as u32;
    let data_size = file_size - (data_off as u32);
    buf[0..4].copy_from_slice(b"dex\n");
    buf[4..7].copy_from_slice(version);
    buf[7] = 0;
    buf[32..36].copy_from_slice(&file_size.to_le_bytes());
    buf[36..40].copy_from_slice(&112u32.to_le_bytes());
    buf[40..44].copy_from_slice(&0x1234_5678u32.to_le_bytes());
    buf[56..60].copy_from_slice(&(strings.len() as u32).to_le_bytes());
    buf[60..64].copy_from_slice(&(string_ids_off as u32).to_le_bytes());
    buf[64..68].copy_from_slice(&(types.len() as u32).to_le_bytes());
    buf[68..72].copy_from_slice(&(type_ids_off as u32).to_le_bytes());
    buf[72..76].copy_from_slice(&(protos.len() as u32).to_le_bytes());
    buf[76..80].copy_from_slice(&(proto_ids_off as u32).to_le_bytes());
    buf[80..84].copy_from_slice(&(fields.len() as u32).to_le_bytes());
    buf[84..88].copy_from_slice(&(field_ids_off as u32).to_le_bytes());
    buf[88..92].copy_from_slice(&(methods.len() as u32).to_le_bytes());
    buf[92..96].copy_from_slice(&(method_ids_off as u32).to_le_bytes());
    buf[96..100].copy_from_slice(&1u32.to_le_bytes());
    buf[100..104].copy_from_slice(&(class_defs_off as u32).to_le_bytes());
    buf[104..108].copy_from_slice(&data_size.to_le_bytes());
    buf[108..112].copy_from_slice(&(data_off as u32).to_le_bytes());

    let sig = sha1_ref(&buf[32..]);
    buf[12..32].copy_from_slice(&sig);
    let csum = adler32_ref(&buf[12..]);
    buf[8..12].copy_from_slice(&csum.to_le_bytes());

    // Sanity check our own test builder
    verify_dex_header_integrity(&buf);
    let _ = NO_INDEX;
    buf
}

fn write_code_item(buf: &mut Vec<u8>, regs: u16, ins: u16, outs: u16, insns: &[u16]) {
    buf.extend_from_slice(&regs.to_le_bytes());
    buf.extend_from_slice(&ins.to_le_bytes());
    buf.extend_from_slice(&outs.to_le_bytes());
    buf.extend_from_slice(&0u16.to_le_bytes()); // tries_size
    buf.extend_from_slice(&0u32.to_le_bytes()); // debug_info_off
    buf.extend_from_slice(&(insns.len() as u32).to_le_bytes());
    for &unit in insns {
        buf.extend_from_slice(&unit.to_le_bytes());
    }
}

fn build_synthetic_apk(entries: &[(&str, &[u8])]) -> Vec<u8> {
    let mut cursor = Cursor::new(Vec::new());
    {
        let mut writer = ZipWriter::new(&mut cursor);
        let opts = SimpleFileOptions::default().compression_method(CompressionMethod::Deflated);
        for &(name, data) in entries {
            writer.start_file(name, opts).unwrap();
            writer.write_all(data).unwrap();
        }
        writer.finish().unwrap();
    }
    cursor.into_inner()
}

#[test]
fn standalone_dex_list_disassemble_search_and_patch() {
    let dir = tempdir().unwrap();
    let dex_path = dir.path().join("classes.dex");
    let dex_bytes = build_synthetic_dex(b"039", "Ldev/rsmanager/Demo;", "hello-token");
    fs::write(&dex_path, &dex_bytes).unwrap();
    let path_str = dex_path.to_str().unwrap();

    // 1. list_dex_classes (unfiltered & filtered)
    let all_classes = dex::list_dex_classes(path_str, None).unwrap();
    assert_eq!(all_classes.len(), 1);
    let cls = &all_classes[0];
    assert_eq!(cls.dex_name, "classes.dex");
    assert_eq!(cls.class_descriptor, "Ldev/rsmanager/Demo;");
    assert_eq!(cls.package_name, "dev.rsmanager");
    assert_eq!(cls.simple_name, "Demo");
    assert_eq!(cls.superclass.as_deref(), Some("Ljava/lang/Object;"));
    assert_eq!(cls.access_flags, "public final");
    assert_eq!(cls.field_count, 2);
    assert_eq!(cls.method_count, 3);

    let filtered = dex::list_dex_classes(path_str, Some("RSMANAGER.demo")).unwrap();
    assert_eq!(filtered.len(), 1);
    let empty_filter = dex::list_dex_classes(path_str, Some("nonexistent")).unwrap();
    assert!(empty_filter.is_empty());

    // 2. disassemble_dex_class
    let smali = dex::disassemble_dex_class(path_str, None, "Ldev/rsmanager/Demo;").unwrap();
    assert!(smali.contains(".class public final Ldev/rsmanager/Demo;"));
    assert!(smali.contains(".super Ljava/lang/Object;"));
    assert!(smali.contains(".source \"Demo.java\""));
    assert!(smali.contains(".implements Ljava/io/Serializable;"));
    assert!(smali.contains(".field public static final TAG:Ljava/lang/String;"));
    assert!(smali.contains(".field private count:I"));
    assert!(smali.contains(".method public constructor <init>()V"));
    assert!(smali.contains(".method public run()V"));
    assert!(smali.contains(".registers 4"));
    assert!(smali.contains("const/4 v0, 0x1"));
    assert!(smali.contains("const-string v1, \"hello-token\""));
    assert!(smali.contains("sget-object v2, Ljava/io/PrintStream;->out:Ljava/io/PrintStream;"));
    assert!(smali.contains("iget v3, v0, Ldev/rsmanager/Demo;->count:I"));
    assert!(smali.contains("add-int/lit8 v3, v3, 0x1"));
    assert!(smali.contains("if-eqz v3, :L000e"));
    assert!(smali.contains(":L000e"));
    assert!(smali.contains("invoke-virtual {v2, v1}, Ljava/io/PrintStream;->println(Ljava/lang/String;)V"));
    assert!(smali.contains("invoke-virtual/range {v2 .. v3}, Ljava/io/PrintStream;->println(Ljava/lang/String;)V"));
    assert!(smali.contains("const-string/jumbo v1, \"Hello 🚀 World\""));
    assert!(smali.contains("return-void"));
    assert!(smali.contains(".word 0x12e3"));
    assert!(smali.contains(".end method"));

    // 3. search_dex_strings (plain & regex)
    let plain_hits = dex::search_dex_strings(path_str, "HELLO-TOKEN", false).unwrap();
    assert_eq!(plain_hits.len(), 1);
    assert_eq!(plain_hits[0].dex_name, "classes.dex");
    assert_eq!(plain_hits[0].value, "hello-token");

    let regex_hits = dex::search_dex_strings(path_str, r"^Ldev/.*/Demo;$", true).unwrap();
    assert_eq!(regex_hits.len(), 1);
    assert_eq!(regex_hits[0].value, "Ldev/rsmanager/Demo;");

    let emoji_hits = dex::search_dex_strings(path_str, "🚀", false).unwrap();
    assert_eq!(emoji_hits.len(), 1);
    assert_eq!(emoji_hits[0].value, "Hello 🚀 World");

    // 4. replace_dex_strings with a LONGER string
    let long_replacement = "replaced-with-a-much-longer-string-payload-from-rust-dex-patcher-🚀";
    let stats = dex::replace_dex_strings(
        path_str,
        None,
        "hello-token",
        long_replacement,
        false,
    )
    .unwrap();
    assert_eq!(stats.processed_files, 1);
    assert!(stats.total_bytes as usize > dex_bytes.len());

    // Verify Adler-32 + SHA-1 + file_size integrity on disk
    let patched_bytes = fs::read(&dex_path).unwrap();
    verify_dex_header_integrity(&patched_bytes);

    // Re-parse & disassemble after patching
    let post_classes = dex::list_dex_classes(path_str, None).unwrap();
    assert_eq!(post_classes.len(), 1);
    assert_eq!(post_classes[0].class_descriptor, "Ldev/rsmanager/Demo;");

    let post_hits = dex::search_dex_strings(path_str, "rust-dex-patcher-🚀", false).unwrap();
    assert_eq!(post_hits.len(), 1);
    assert_eq!(post_hits[0].value, long_replacement);

    let post_smali = dex::disassemble_dex_class(path_str, None, "Ldev/rsmanager/Demo;").unwrap();
    assert!(post_smali.contains(&format!("const-string v1, \"{long_replacement}\"")));
}

#[test]
fn apk_multidex_list_disassemble_search_and_patch() {
    let dir = tempdir().unwrap();
    let apk_path = dir.path().join("sample.apk");

    let dex1 = build_synthetic_dex(b"035", "Ldev/rsmanager/Demo;", "apk-v1-short");
    let dex2 = build_synthetic_dex(b"041", "Ldev/rsmanager/Second;", "second-dex-marker");
    let manifest_stub = b"MANIFEST-STUB-BYTES";

    let apk_bytes = build_synthetic_apk(&[
        ("AndroidManifest.xml", manifest_stub),
        ("classes2.dex", &dex2),
        ("classes.dex", &dex1),
    ]);
    fs::write(&apk_path, &apk_bytes).unwrap();
    let apk_str = apk_path.to_str().unwrap();

    // 1. list_dex_classes spans both DEX files in natural order (classes.dex then classes2.dex)
    let classes = dex::list_dex_classes(apk_str, None).unwrap();
    assert_eq!(classes.len(), 2);
    assert_eq!(classes[0].dex_name, "classes.dex");
    assert_eq!(classes[0].class_descriptor, "Ldev/rsmanager/Demo;");
    assert_eq!(classes[1].dex_name, "classes2.dex");
    assert_eq!(classes[1].class_descriptor, "Ldev/rsmanager/Second;");

    // 2. disassemble_dex_class works with explicit dex_name and dotted Java class name
    let smali2 =
        dex::disassemble_dex_class(apk_str, Some("classes2.dex"), "dev.rsmanager.Second").unwrap();
    assert!(smali2.contains(".class public final Ldev/rsmanager/Second;"));
    assert!(smali2.contains("const-string v1, \"second-dex-marker\""));
    assert!(smali2.contains("invoke-virtual"));
    assert!(smali2.contains("return-void"));

    // 3. search_dex_strings across all DEX files
    let hits = dex::search_dex_strings(apk_str, r"(apk-v1-short|second-dex-marker)", true).unwrap();
    assert_eq!(hits.len(), 2);
    assert_eq!(hits[0].dex_name, "classes.dex");
    assert_eq!(hits[1].dex_name, "classes2.dex");

    // 4. replace_dex_strings targeting classes.dex with a much longer replacement
    let longer = "apk-v2-extended-replacement-string-for-verified-zip-rewrite";
    let stats = dex::replace_dex_strings(
        apk_str,
        Some("classes.dex"),
        "apk-v1-short",
        longer,
        false,
    )
    .unwrap();
    assert_eq!(stats.processed_files, 1);
    assert!(stats.total_bytes as usize > dex1.len());

    // Inspect the rewritten APK ZIP directly
    let updated_apk = fs::read(&apk_path).unwrap();
    let mut zip = ZipArchive::new(Cursor::new(&updated_apk)).unwrap();

    // Untouched entries remain byte-for-byte identical
    let mut manifest_out = Vec::new();
    zip.by_name("AndroidManifest.xml")
        .unwrap()
        .read_to_end(&mut manifest_out)
        .unwrap();
    assert_eq!(manifest_out, manifest_stub);

    let mut dex2_out = Vec::new();
    zip.by_name("classes2.dex")
        .unwrap()
        .read_to_end(&mut dex2_out)
        .unwrap();
    assert_eq!(dex2_out, dex2);

    // Patched classes.dex passes Adler-32 + SHA-1 verification
    let mut dex1_out = Vec::new();
    zip.by_name("classes.dex")
        .unwrap()
        .read_to_end(&mut dex1_out)
        .unwrap();
    verify_dex_header_integrity(&dex1_out);

    // Re-parse via public API
    let post_smali =
        dex::disassemble_dex_class(apk_str, Some("classes.dex"), "Ldev/rsmanager/Demo;").unwrap();
    assert!(post_smali.contains(&format!("const-string v1, \"{longer}\"")));
}

#[test]
fn handles_errors_and_no_op_replace_gracefully() {
    let dir = tempdir().unwrap();

    // Unsupported DEX version 042
    let mut bad_ver = build_synthetic_dex(b"035", "Ldev/rsmanager/Demo;", "ok");
    bad_ver[4..7].copy_from_slice(b"042");
    let bad_path = dir.path().join("bad.dex");
    fs::write(&bad_path, &bad_ver).unwrap();
    let err = dex::list_dex_classes(bad_path.to_str().unwrap(), None).unwrap_err();
    assert!(matches!(err, error::CoreError::Unsupported(_)));

    // Valid DEX: invalid regex & missing class & no-match replace
    let valid_path = dir.path().join("valid.dex");
    let orig = build_synthetic_dex(b"038", "Ldev/rsmanager/Demo;", "unchanged");
    fs::write(&valid_path, &orig).unwrap();
    let valid_str = valid_path.to_str().unwrap();

    let regex_err = dex::search_dex_strings(valid_str, "[unclosed", true).unwrap_err();
    assert!(matches!(regex_err, error::CoreError::InvalidInput(_)));

    let missing_err = dex::disassemble_dex_class(valid_str, None, "Lno/Such/Class;").unwrap_err();
    assert!(matches!(missing_err, error::CoreError::NotFound(_)));

    let noop = dex::replace_dex_strings(valid_str, None, "not-present", "replacement", false)
        .unwrap();
    assert_eq!(noop, models::OpStats::default());
    assert_eq!(fs::read(&valid_path).unwrap(), orig);
}

#[test]
fn disassembles_all_core_dalvik_formats_and_truncated_insns() {
    let dir = tempdir().unwrap();
    let dex_path = dir.path().join("formats.dex");

    // Minimal DEX with 1 class and 1 method exercising extra formats + truncated tail opcode
    let strings = ["Ldev/rsmanager/Formats;", "Ljava/lang/Object;", "V", "ops"];
    let types = [0u32, 1, 2]; // 0=Formats, 1=Object, 2=V
    let header_size = 112usize;
    let string_ids_off = header_size;
    let type_ids_off = string_ids_off + strings.len() * 4;
    let proto_ids_off = type_ids_off + types.len() * 4;
    let method_ids_off = proto_ids_off + 12; // 1 proto ()V
    let class_defs_off = method_ids_off + 8; // 1 method
    let data_off = class_defs_off + 32;

    let mut buf = vec![0u8; data_off];
    let mut string_offs = Vec::new();
    for s in &strings {
        string_offs.push(buf.len() as u32);
        encode_mutf8_item(&mut buf, s);
    }

    align4(&mut buf);
    let code_off = buf.len() as u32;
    let insns: Vec<u16> = vec![
        0x0000,             // 10x: nop
        0x2101,             // 12x: move v1, v2
        0x0102, 0x0010,     // 22x: move/from16 v1, v16
        0x0113, 0x002a,     // 21s: const/16 v1, 0x2a
        0x0215, 0x3f80,     // 21h: const/high16 v2, 0x3f800000
        0x0314, 0x5678, 0x1234, // 31i: const v3, 0x12345678
        0x0422, 0x0001,     // 21c: new-instance v4, Ljava/lang/Object;
        0x0190, 0x0302,     // 23x: add-int v1, v2, v3
        0x2132, 0x0002,     // 22t: if-eq v1, v2, +2
        0x21d0, 0x0007,     // 22s: add-int/lit16 v1, v2, 0x7
        0x0128,             // 10t: goto +1
        0x0029, 0x0002,     // 20t: goto/16 +2
        0x0411,             // 11x: return-object v4
        0x011a,             // truncated 21c (const-string missing 2nd word) -> .word 0x011a
    ];
    write_code_item(&mut buf, 17, 1, 0, &insns);

    let class_data_off = buf.len() as u32;
    push_uleb128(&mut buf, 0);
    push_uleb128(&mut buf, 0);
    push_uleb128(&mut buf, 0);
    push_uleb128(&mut buf, 1);
    push_uleb128(&mut buf, 0);
    push_uleb128(&mut buf, 0x0001);
    push_uleb128(&mut buf, code_off);
    align4(&mut buf);

    for (i, &off) in string_offs.iter().enumerate() {
        buf[string_ids_off + i * 4..string_ids_off + i * 4 + 4].copy_from_slice(&off.to_le_bytes());
    }
    for (i, &sidx) in types.iter().enumerate() {
        buf[type_ids_off + i * 4..type_ids_off + i * 4 + 4].copy_from_slice(&sidx.to_le_bytes());
    }
    // proto 0: shorty=2 ("V"), return_type=2 (V), params=0
    buf[proto_ids_off..proto_ids_off + 4].copy_from_slice(&2u32.to_le_bytes());
    buf[proto_ids_off + 4..proto_ids_off + 8].copy_from_slice(&2u32.to_le_bytes());
    // method 0: class=0, proto=0, name=3 ("ops")
    buf[method_ids_off + 4..method_ids_off + 8].copy_from_slice(&3u32.to_le_bytes());
    // class_def 0
    buf[class_defs_off + 4..class_defs_off + 8].copy_from_slice(&0x0001u32.to_le_bytes());
    buf[class_defs_off + 8..class_defs_off + 12].copy_from_slice(&1u32.to_le_bytes());
    buf[class_defs_off + 16..class_defs_off + 20].copy_from_slice(&NO_INDEX.to_le_bytes());
    buf[class_defs_off + 24..class_defs_off + 28].copy_from_slice(&class_data_off.to_le_bytes());

    let file_size = buf.len() as u32;
    buf[0..8].copy_from_slice(b"dex\n037\0");
    buf[32..36].copy_from_slice(&file_size.to_le_bytes());
    buf[36..40].copy_from_slice(&112u32.to_le_bytes());
    buf[40..44].copy_from_slice(&0x1234_5678u32.to_le_bytes());
    buf[56..60].copy_from_slice(&(strings.len() as u32).to_le_bytes());
    buf[60..64].copy_from_slice(&(string_ids_off as u32).to_le_bytes());
    buf[64..68].copy_from_slice(&(types.len() as u32).to_le_bytes());
    buf[68..72].copy_from_slice(&(type_ids_off as u32).to_le_bytes());
    buf[72..76].copy_from_slice(&1u32.to_le_bytes());
    buf[76..80].copy_from_slice(&(proto_ids_off as u32).to_le_bytes());
    buf[88..92].copy_from_slice(&1u32.to_le_bytes());
    buf[92..96].copy_from_slice(&(method_ids_off as u32).to_le_bytes());
    buf[96..100].copy_from_slice(&1u32.to_le_bytes());
    buf[100..104].copy_from_slice(&(class_defs_off as u32).to_le_bytes());
    buf[104..108].copy_from_slice(&(file_size - data_off as u32).to_le_bytes());
    buf[108..112].copy_from_slice(&(data_off as u32).to_le_bytes());
    let sig = sha1_ref(&buf[32..]);
    buf[12..32].copy_from_slice(&sig);
    let csum = adler32_ref(&buf[12..]);
    buf[8..12].copy_from_slice(&csum.to_le_bytes());

    fs::write(&dex_path, &buf).unwrap();
    let smali = dex::disassemble_dex_class(
        dex_path.to_str().unwrap(),
        None,
        "Ldev/rsmanager/Formats;",
    )
    .unwrap();

    assert!(smali.contains("nop"));
    assert!(smali.contains("move v1, v2"));
    assert!(smali.contains("move/from16 v1, v16"));
    assert!(smali.contains("const/16 v1, 0x2a"));
    assert!(smali.contains("const/high16 v2, 0x3f800000"));
    assert!(smali.contains("const v3, 0x12345678"));
    assert!(smali.contains("new-instance v4, Ljava/lang/Object;"));
    assert!(smali.contains("add-int v1, v2, v3"));
    assert!(smali.contains("if-eq v1, v2, :L0011"));
    assert!(smali.contains("add-int/lit16 v1, v2, 0x7"));
    assert!(smali.contains("goto :L0014"));
    assert!(smali.contains("goto/16 :L0016"));
    assert!(smali.contains("return-object v4"));
    assert!(smali.contains(".word 0x011a"));
}

#[test]
fn search_dex_strings_enforces_1000_hit_cap() {
    let dir = tempdir().unwrap();
    let dex_path = dir.path().join("many_strings.dex");

    let count = 1050usize;
    let header_size = 112usize;
    let string_ids_off = header_size;
    let data_off = string_ids_off + count * 4;
    let mut buf = vec![0u8; data_off];

    for i in 0..count {
        let off = buf.len() as u32;
        buf[string_ids_off + i * 4..string_ids_off + i * 4 + 4].copy_from_slice(&off.to_le_bytes());
        encode_mutf8_item(&mut buf, &format!("hit_string_{i:04}"));
    }
    align4(&mut buf);

    let file_size = buf.len() as u32;
    buf[0..8].copy_from_slice(b"dex\n039\0");
    buf[32..36].copy_from_slice(&file_size.to_le_bytes());
    buf[36..40].copy_from_slice(&112u32.to_le_bytes());
    buf[40..44].copy_from_slice(&0x1234_5678u32.to_le_bytes());
    buf[56..60].copy_from_slice(&(count as u32).to_le_bytes());
    buf[60..64].copy_from_slice(&(string_ids_off as u32).to_le_bytes());
    buf[104..108].copy_from_slice(&(file_size - data_off as u32).to_le_bytes());
    buf[108..112].copy_from_slice(&(data_off as u32).to_le_bytes());
    let sig = sha1_ref(&buf[32..]);
    buf[12..32].copy_from_slice(&sig);
    let csum = adler32_ref(&buf[12..]);
    buf[8..12].copy_from_slice(&csum.to_le_bytes());

    fs::write(&dex_path, &buf).unwrap();
    let hits = dex::search_dex_strings(dex_path.to_str().unwrap(), "hit_string_", false).unwrap();
    assert_eq!(hits.len(), 1000);
}

