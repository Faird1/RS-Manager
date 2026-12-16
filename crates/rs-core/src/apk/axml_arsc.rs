use std::collections::{BTreeSet, HashMap};
use std::fmt::Write as _;
use std::fs::{self, File, OpenOptions};
use std::io::{ErrorKind, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

use der::Decode;
use sha1::Sha1;
use sha2::{Digest, Sha256};
use x509_cert::Certificate;
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

use crate::error::CoreError;
use crate::models::{
    ApkCertInfo, ApkEditMetaRequest, ApkInfo, ApkSignResult, ArscStringEntry, ArscUpdateItem,
    FileEntry,
};
use crate::security;

const MAX_XML_DEPTH: usize = 256;
const MAX_AXML_BYTES: usize = 16 * 1024 * 1024;
const MAX_ARSC_BYTES: usize = 64 * 1024 * 1024;
const MAX_APK_ZIP_ENTRIES: usize = 100_000;
const MAX_V1_CERT_ENTRY_BYTES: usize = 256 * 1024;
const MAX_DER_FALLBACK_ATTEMPTS: usize = 64;
const MAX_PREALLOC_ITEMS: usize = 4096;
const TEMP_WRITE_ATTEMPTS: usize = 16;

// --- Android Binary Resource Constants (ResourceTypes.h) ---

const RES_STRING_POOL_TYPE: u16 = 0x0001;
const RES_TABLE_TYPE: u16 = 0x0002;
const RES_XML_TYPE: u16 = 0x0003;

const RES_XML_START_NAMESPACE_TYPE: u16 = 0x0100;
const RES_XML_END_NAMESPACE_TYPE: u16 = 0x0101;
const RES_XML_START_ELEMENT_TYPE: u16 = 0x0102;
const RES_XML_END_ELEMENT_TYPE: u16 = 0x0103;
const RES_XML_CDATA_TYPE: u16 = 0x0104;
const RES_XML_RESOURCE_MAP_TYPE: u16 = 0x0180;

const RES_TABLE_PACKAGE_TYPE: u16 = 0x0200;
const RES_TABLE_TYPE_TYPE: u16 = 0x0201;
const RES_TABLE_TYPE_SPEC_TYPE: u16 = 0x0202;

const SORTED_FLAG: u32 = 1 << 0;
const UTF8_FLAG: u32 = 1 << 8;

const TYPE_NULL: u8 = 0x00;
const TYPE_REFERENCE: u8 = 0x01;
const TYPE_ATTRIBUTE: u8 = 0x02;
const TYPE_STRING: u8 = 0x03;
const TYPE_FLOAT: u8 = 0x04;
const TYPE_DIMENSION: u8 = 0x05;
const TYPE_FRACTION: u8 = 0x06;
const TYPE_DYNAMIC_REFERENCE: u8 = 0x07;
const TYPE_DYNAMIC_ATTRIBUTE: u8 = 0x08;
const TYPE_INT_DEC: u8 = 0x10;
const TYPE_INT_HEX: u8 = 0x11;
const TYPE_INT_BOOLEAN: u8 = 0x12;
const TYPE_INT_COLOR_ARGB8: u8 = 0x1c;
const TYPE_INT_COLOR_RGB8: u8 = 0x1d;
const TYPE_INT_COLOR_ARGB4: u8 = 0x1e;
const TYPE_INT_COLOR_RGB4: u8 = 0x1f;

const FLAG_COMPLEX: u16 = 0x0001;
const FLAG_COMPACT: u16 = 0x0008;
const TYPE_FLAG_SPARSE: u8 = 0x01;
const TYPE_FLAG_OFFSET16: u8 = 0x02;
const NO_ENTRY: u32 = 0xffff_ffff;

const ANDROID_NS_URI: &str = "http://schemas.android.com/apk/res/android";

const APK_SIG_BLOCK_MAGIC: &[u8; 16] = b"APK Sig Block 42";
const APK_SIG_SCHEME_V2_ID: u32 = 0x7109_871a;
const APK_SIG_SCHEME_V3_ID: u32 = 0xf053_68c0;
const APK_SIG_SCHEME_V31_ID: u32 = 0x1b93_ad61;
const ZIP_EOCD_SIG: u32 = 0x0605_4b50;

// --- Standard Android attribute resource IDs (android.R.attr) ---

const ANDROID_ATTR_IDS: &[(&str, u32)] = &[
    ("theme", 0x0101_0000),
    ("label", 0x0101_0001),
    ("icon", 0x0101_0002),
    ("name", 0x0101_0003),
    ("manageSpaceActivity", 0x0101_0004),
    ("allowClearUserData", 0x0101_0005),
    ("permission", 0x0101_0006),
    ("readPermission", 0x0101_0007),
    ("writePermission", 0x0101_0008),
    ("protectionLevel", 0x0101_0009),
    ("permissionGroup", 0x0101_000a),
    ("sharedUserId", 0x0101_000b),
    ("hasCode", 0x0101_000c),
    ("persistent", 0x0101_000d),
    ("enabled", 0x0101_000e),
    ("debuggable", 0x0101_000f),
    ("exported", 0x0101_0010),
    ("process", 0x0101_0011),
    ("taskAffinity", 0x0101_0012),
    ("multiprocess", 0x0101_0013),
    ("finishOnTaskLaunch", 0x0101_0014),
    ("clearTaskOnLaunch", 0x0101_0015),
    ("stateNotNeeded", 0x0101_0016),
    ("excludeFromRecents", 0x0101_0017),
    ("authorities", 0x0101_0018),
    ("syncable", 0x0101_0019),
    ("initOrder", 0x0101_001a),
    ("grantUriPermissions", 0x0101_001b),
    ("priority", 0x0101_001c),
    ("launchMode", 0x0101_001d),
    ("screenOrientation", 0x0101_001e),
    ("configChanges", 0x0101_001f),
    ("description", 0x0101_0020),
    ("targetPackage", 0x0101_0021),
    ("handleProfiling", 0x0101_0022),
    ("functionalTest", 0x0101_0023),
    ("value", 0x0101_0024),
    ("resource", 0x0101_0025),
    ("mimeType", 0x0101_0026),
    ("scheme", 0x0101_0027),
    ("host", 0x0101_0028),
    ("port", 0x0101_0029),
    ("path", 0x0101_002a),
    ("pathPrefix", 0x0101_002b),
    ("pathPattern", 0x0101_002c),
    ("textSize", 0x0101_0095),
    ("textColor", 0x0101_0098),
    ("orientation", 0x0101_00c4),
    ("id", 0x0101_00d0),
    ("background", 0x0101_00d4),
    ("padding", 0x0101_00d5),
    ("layout_width", 0x0101_00f4),
    ("layout_height", 0x0101_00f5),
    ("text", 0x0101_014f),
    ("minSdkVersion", 0x0101_020c),
    ("versionCode", 0x0101_021b),
    ("versionName", 0x0101_021c),
    ("windowSoftInputMode", 0x0101_022b),
    ("targetSdkVersion", 0x0101_0270),
    ("maxSdkVersion", 0x0101_0271),
    ("allowBackup", 0x0101_0280),
    ("glEsVersion", 0x0101_0281),
    ("required", 0x0101_028e),
    ("installLocation", 0x0101_02b7),
    ("hardwareAccelerated", 0x0101_02d3),
    ("largeHeap", 0x0101_035a),
    ("parentActivityName", 0x0101_03a7),
    ("supportsRtl", 0x0101_03af),
    ("extractNativeLibs", 0x0101_04ea),
    ("usesCleartextTraffic", 0x0101_04ec),
    ("networkSecurityConfig", 0x0101_0527),
    ("roundIcon", 0x0101_052c),
    ("compileSdkVersion", 0x0101_0572),
    ("compileSdkVersionCodename", 0x0101_0573),
    ("appComponentFactory", 0x0101_057a),
    ("requestLegacyExternalStorage", 0x0101_0603),
];

fn lookup_android_attr_id(name: &str) -> Option<u32> {
    ANDROID_ATTR_IDS
        .iter()
        .find(|(k, _)| *k == name)
        .map(|(_, id)| *id)
}

fn lookup_android_attr_name(res_id: u32) -> Option<&'static str> {
    ANDROID_ATTR_IDS
        .iter()
        .find(|(_, id)| *id == res_id)
        .map(|(k, _)| *k)
}

fn is_known_string_attr(name: &str) -> bool {
    matches!(
        name,
        "package"
            | "versionName"
            | "label"
            | "name"
            | "text"
            | "process"
            | "taskAffinity"
            | "authorities"
            | "permission"
            | "readPermission"
            | "writePermission"
            | "permissionGroup"
            | "sharedUserId"
            | "scheme"
            | "host"
            | "port"
            | "path"
            | "pathPrefix"
            | "pathPattern"
            | "mimeType"
            | "targetPackage"
            | "compileSdkVersionCodename"
            | "appComponentFactory"
            | "parentActivityName"
            | "manageSpaceActivity"
    )
}

fn is_known_bool_attr(name: &str) -> bool {
    matches!(
        name,
        "debuggable"
            | "exported"
            | "enabled"
            | "allowBackup"
            | "supportsRtl"
            | "persistent"
            | "hasCode"
            | "multiprocess"
            | "required"
            | "extractNativeLibs"
            | "usesCleartextTraffic"
            | "hardwareAccelerated"
            | "largeHeap"
            | "grantUriPermissions"
            | "syncable"
            | "finishOnTaskLaunch"
            | "clearTaskOnLaunch"
            | "stateNotNeeded"
            | "excludeFromRecents"
            | "allowClearUserData"
            | "requestLegacyExternalStorage"
            | "handleProfiling"
            | "functionalTest"
    )
}

fn is_known_int_attr(name: &str) -> bool {
    matches!(
        name,
        "versionCode"
            | "minSdkVersion"
            | "targetSdkVersion"
            | "maxSdkVersion"
            | "compileSdkVersion"
            | "priority"
            | "initOrder"
            | "launchMode"
            | "screenOrientation"
            | "configChanges"
            | "protectionLevel"
            | "installLocation"
            | "windowSoftInputMode"
            | "glEsVersion"
            | "orientation"
    )
}

// --- Little-Endian Binary Helpers ---

fn read_u16(buf: &[u8], offset: usize) -> Result<u16, CoreError> {
    let end = offset
        .checked_add(2)
        .ok_or_else(|| CoreError::InvalidInput("Binary offset overflow".to_string()))?;
    if end > buf.len() {
        return Err(CoreError::InvalidInput(format!(
            "Unexpected EOF reading u16 at offset {offset} (len {})",
            buf.len()
        )));
    }
    Ok(u16::from_le_bytes([buf[offset], buf[offset + 1]]))
}

fn read_u32(buf: &[u8], offset: usize) -> Result<u32, CoreError> {
    let end = offset
        .checked_add(4)
        .ok_or_else(|| CoreError::InvalidInput("Binary offset overflow".to_string()))?;
    if end > buf.len() {
        return Err(CoreError::InvalidInput(format!(
            "Unexpected EOF reading u32 at offset {offset} (len {})",
            buf.len()
        )));
    }
    Ok(u32::from_le_bytes([
        buf[offset],
        buf[offset + 1],
        buf[offset + 2],
        buf[offset + 3],
    ]))
}

fn read_i32(buf: &[u8], offset: usize) -> Result<i32, CoreError> {
    read_u32(buf, offset).map(|v| v as i32)
}

fn read_u64(buf: &[u8], offset: usize) -> Result<u64, CoreError> {
    let end = offset
        .checked_add(8)
        .ok_or_else(|| CoreError::InvalidInput("Binary offset overflow".to_string()))?;
    if end > buf.len() {
        return Err(CoreError::InvalidInput(format!(
            "Unexpected EOF reading u64 at offset {offset} (len {})",
            buf.len()
        )));
    }
    Ok(u64::from_le_bytes([
        buf[offset],
        buf[offset + 1],
        buf[offset + 2],
        buf[offset + 3],
        buf[offset + 4],
        buf[offset + 5],
        buf[offset + 6],
        buf[offset + 7],
    ]))
}

fn write_u16(out: &mut Vec<u8>, v: u16) {
    out.extend_from_slice(&v.to_le_bytes());
}

fn write_u32(out: &mut Vec<u8>, v: u32) {
    out.extend_from_slice(&v.to_le_bytes());
}

fn write_i32(out: &mut Vec<u8>, v: i32) {
    out.extend_from_slice(&v.to_le_bytes());
}

fn io_err(err: std::io::Error, path: &Path) -> CoreError {
    match err.kind() {
        ErrorKind::NotFound => CoreError::NotFound(format!("{}: {err}", path.display())),
        ErrorKind::PermissionDenied => {
            CoreError::PermissionDenied(format!("{}: {err}", path.display()))
        }
        ErrorKind::AlreadyExists => CoreError::AlreadyExists(format!("{}: {err}", path.display())),
        _ => CoreError::Io(err),
    }
}

// --- Android String Pool (`RES_STRING_POOL_TYPE`) ---

#[derive(Debug, Clone)]
struct ResStringPool {
    strings: Vec<String>,
    flags: u32,
    style_offsets: Vec<u32>,
    styles_data: Vec<u8>,
}

impl ResStringPool {
    fn parse(chunk: &[u8]) -> Result<Self, CoreError> {
        if chunk.len() < 28 {
            return Err(CoreError::InvalidInput(
                "String pool chunk shorter than 28 bytes".to_string(),
            ));
        }
        let chunk_type = read_u16(chunk, 0)?;
        if chunk_type != RES_STRING_POOL_TYPE {
            return Err(CoreError::InvalidInput(format!(
                "Expected RES_STRING_POOL_TYPE (0x0001), got 0x{chunk_type:04x}"
            )));
        }
        let header_size = usize::from(read_u16(chunk, 2)?);
        let chunk_size = usize::try_from(read_u32(chunk, 4)?)
            .map_err(|_| CoreError::InvalidInput("String pool chunk_size exceeds usize".to_string()))?
            .min(chunk.len());
        let string_count = usize::try_from(read_u32(chunk, 8)?)
            .map_err(|_| CoreError::InvalidInput("String pool string_count exceeds usize".to_string()))?;
        let style_count = read_u32(chunk, 12)?;
        let flags = read_u32(chunk, 16)?;
        let strings_start = usize::try_from(read_u32(chunk, 20)?)
            .map_err(|_| CoreError::InvalidInput("String pool strings_start exceeds usize".to_string()))?;
        let styles_start = usize::try_from(read_u32(chunk, 24)?)
            .map_err(|_| CoreError::InvalidInput("String pool styles_start exceeds usize".to_string()))?;

        if header_size < 28 || header_size > chunk_size {
            return Err(CoreError::InvalidInput(format!(
                "Invalid string pool header size: {header_size}"
            )));
        }

        let string_table_bytes = string_count
            .checked_mul(4)
            .ok_or_else(|| CoreError::InvalidInput("String offset table overflow".to_string()))?;
        let offsets_end = header_size
            .checked_add(string_table_bytes)
            .ok_or_else(|| CoreError::InvalidInput("String offset table overflow".to_string()))?;
        if offsets_end > chunk_size {
            return Err(CoreError::InvalidInput(
                "String pool offset table exceeds chunk bounds".to_string(),
            ));
        }

        let style_count_usize = usize::try_from(style_count)
            .map_err(|_| CoreError::InvalidInput("String pool style_count exceeds usize".to_string()))?;
        let style_table_bytes = style_count_usize
            .checked_mul(4)
            .ok_or_else(|| CoreError::InvalidInput("Style offset table overflow".to_string()))?;
        let style_offsets_end = offsets_end
            .checked_add(style_table_bytes)
            .ok_or_else(|| CoreError::InvalidInput("Style offset table overflow".to_string()))?;
        if style_count_usize > 0 && style_offsets_end > chunk_size {
            return Err(CoreError::InvalidInput(
                "String pool style offset table exceeds chunk bounds".to_string(),
            ));
        }

        let mut string_offsets = Vec::with_capacity(string_count.min(MAX_PREALLOC_ITEMS));
        for i in 0..string_count {
            let off_pos = header_size + i * 4;
            let rel_off = usize::try_from(read_u32(chunk, off_pos)?)
                .map_err(|_| CoreError::InvalidInput("String entry offset exceeds usize".to_string()))?;
            string_offsets.push(rel_off);
        }

        let mut style_offsets = Vec::with_capacity(style_count_usize.min(MAX_PREALLOC_ITEMS));
        if style_count_usize > 0 {
            for i in 0..style_count_usize {
                style_offsets.push(read_u32(chunk, offsets_end + i * 4)?);
            }
        }

        let is_utf8 = (flags & UTF8_FLAG) != 0;
        let mut strings = Vec::with_capacity(string_count.min(MAX_PREALLOC_ITEMS));

        for rel_off in string_offsets {
            let pos = strings_start
                .checked_add(rel_off)
                .ok_or_else(|| CoreError::InvalidInput("String offset overflow".to_string()))?;
            if pos >= chunk_size {
                strings.push(String::new());
                continue;
            }
            if is_utf8 {
                let s = decode_pool_utf8_string(&chunk[..chunk_size], pos)?;
                strings.push(s);
            } else {
                let s = decode_pool_utf16_string(&chunk[..chunk_size], pos)?;
                strings.push(s);
            }
        }

        let styles_data = if style_count > 0 && styles_start > 0 && styles_start < chunk_size {
            chunk[styles_start..chunk_size].to_vec()
        } else {
            Vec::new()
        };

        Ok(Self {
            strings,
            flags,
            style_offsets,
            styles_data,
        })
    }

    fn get(&self, idx: i32) -> Option<&str> {
        if idx < 0 {
            return None;
        }
        self.strings.get(idx as usize).map(String::as_str)
    }

    fn encode(&self, prefer_utf8: bool) -> Vec<u8> {
        let can_use_utf8 = prefer_utf8
            && self
                .strings
                .iter()
                .all(|s| s.len() <= 0x7fff && s.encode_utf16().count() <= 0x7fff);

        let string_count = self.strings.len();
        let style_count = self.style_offsets.len();
        let header_size: u16 = 28;

        let mut string_offsets = Vec::with_capacity(string_count);
        let mut string_data = Vec::new();

        if can_use_utf8 {
            for s in &self.strings {
                string_offsets.push(string_data.len() as u32);
                let utf16_len = s.encode_utf16().count();
                let utf8_bytes = s.as_bytes();
                let utf8_len = utf8_bytes.len();
                encode_utf8_len(&mut string_data, utf16_len);
                encode_utf8_len(&mut string_data, utf8_len);
                string_data.extend_from_slice(utf8_bytes);
                string_data.push(0);
            }
        } else {
            for s in &self.strings {
                string_offsets.push(string_data.len() as u32);
                let units: Vec<u16> = s.encode_utf16().collect();
                encode_utf16_len(&mut string_data, units.len());
                for u in units {
                    write_u16(&mut string_data, u);
                }
                write_u16(&mut string_data, 0);
            }
        }

        // Pad string data to 4-byte boundary.
        while !string_data.len().is_multiple_of(4) {
            string_data.push(0);
        }

        let strings_start = (header_size as usize) + (string_count + style_count) * 4;
        let (styles_start, styles_blob) = if style_count > 0 && !self.styles_data.is_empty() {
            let mut blob = self.styles_data.clone();
            while !blob.len().is_multiple_of(4) {
                blob.push(0);
            }
            ((strings_start + string_data.len()) as u32, blob)
        } else {
            (0u32, Vec::new())
        };

        let chunk_size = strings_start + string_data.len() + styles_blob.len();
        let mut flags = self.flags & !SORTED_FLAG;
        if can_use_utf8 {
            flags |= UTF8_FLAG;
        } else {
            flags &= !UTF8_FLAG;
        }

        let mut out = Vec::with_capacity(chunk_size);
        write_u16(&mut out, RES_STRING_POOL_TYPE);
        write_u16(&mut out, header_size);
        write_u32(&mut out, chunk_size as u32);
        write_u32(&mut out, string_count as u32);
        write_u32(&mut out, style_count as u32);
        write_u32(&mut out, flags);
        write_u32(&mut out, strings_start as u32);
        write_u32(&mut out, styles_start);

        for off in string_offsets {
            write_u32(&mut out, off);
        }
        for off in &self.style_offsets {
            write_u32(&mut out, *off);
        }
        out.extend_from_slice(&string_data);
        out.extend_from_slice(&styles_blob);
        out
    }
}

fn decode_utf8_len(buf: &[u8], pos: &mut usize) -> Result<usize, CoreError> {
    if *pos >= buf.len() {
        return Err(CoreError::InvalidInput(
            "Truncated UTF-8 length in string pool".to_string(),
        ));
    }
    let first = buf[*pos];
    *pos += 1;
    if (first & 0x80) != 0 {
        if *pos >= buf.len() {
            return Err(CoreError::InvalidInput(
                "Truncated 2-byte UTF-8 length in string pool".to_string(),
            ));
        }
        let second = buf[*pos];
        *pos += 1;
        Ok((((first & 0x7f) as usize) << 8) | (second as usize))
    } else {
        Ok(first as usize)
    }
}

fn encode_utf8_len(out: &mut Vec<u8>, len: usize) {
    if len >= 0x80 {
        out.push(((len >> 8) as u8) | 0x80);
        out.push((len & 0xff) as u8);
    } else {
        out.push(len as u8);
    }
}

fn encode_utf16_len(out: &mut Vec<u8>, len: usize) {
    if len >= 0x8000 {
        write_u16(out, ((len >> 16) as u16) | 0x8000);
        write_u16(out, (len & 0xffff) as u16);
    } else {
        write_u16(out, len as u16);
    }
}

fn decode_pool_utf8_string(buf: &[u8], start: usize) -> Result<String, CoreError> {
    let mut pos = start;
    let _utf16_len = decode_utf8_len(buf, &mut pos)?;
    let byte_len = decode_utf8_len(buf, &mut pos)?;
    let end = pos.saturating_add(byte_len).min(buf.len());
    Ok(String::from_utf8_lossy(&buf[pos..end]).into_owned())
}

fn decode_pool_utf16_string(buf: &[u8], start: usize) -> Result<String, CoreError> {
    let mut pos = start;
    if pos + 2 > buf.len() {
        return Ok(String::new());
    }
    let first = read_u16(buf, pos)?;
    pos += 2;
    let char_len = if (first & 0x8000) != 0 {
        if pos + 2 > buf.len() {
            return Ok(String::new());
        }
        let second = read_u16(buf, pos)?;
        pos += 2;
        (((first & 0x7fff) as usize) << 16) | (second as usize)
    } else {
        first as usize
    };

    let mut units = Vec::with_capacity(char_len.min((buf.len().saturating_sub(pos)) / 2));
    for _ in 0..char_len {
        if pos + 2 > buf.len() {
            break;
        }
        units.push(read_u16(buf, pos)?);
        pos += 2;
    }
    Ok(String::from_utf16_lossy(&units))
}

// --- XML DOM AST (shared across AXML decode, XML parse, AXML encode, and APK inspection/editing) ---

#[derive(Debug, Clone)]
struct XmlAttr {
    prefix: Option<String>,
    name: String,
    value: String,
}

#[derive(Debug, Clone)]
enum XmlChild {
    Element(XmlElement),
    Text(String),
}

#[derive(Debug, Clone)]
struct XmlElement {
    prefix: Option<String>,
    name: String,
    namespaces: Vec<(String, String)>, // (prefix, uri)
    attributes: Vec<XmlAttr>,
    children: Vec<XmlChild>,
}

impl XmlElement {
    fn full_name(&self) -> String {
        match &self.prefix {
            Some(p) if !p.is_empty() => format!("{p}:{}", self.name),
            _ => self.name.clone(),
        }
    }

    fn get_attr(&self, prefix: Option<&str>, name: &str) -> Option<&str> {
        self.attributes
            .iter()
            .find(|a| a.name == name && a.prefix.as_deref() == prefix)
            .map(|a| a.value.as_str())
    }

    fn get_android_or_plain_attr(&self, name: &str) -> Option<&str> {
        self.get_attr(Some("android"), name)
            .or_else(|| self.get_attr(None, name))
    }

    fn set_attr(&mut self, prefix: Option<&str>, name: &str, value: String) {
        if let Some(existing) = self
            .attributes
            .iter_mut()
            .find(|a| a.name == name && a.prefix.as_deref() == prefix)
        {
            existing.value = value;
        } else {
            self.attributes.push(XmlAttr {
                prefix: prefix.map(ToString::to_string),
                name: name.to_string(),
                value,
            });
        }
    }

    fn ensure_namespace(&mut self, prefix: &str, uri: &str) {
        if !self.namespaces.iter().any(|(p, _)| p == prefix) {
            self.namespaces.push((prefix.to_string(), uri.to_string()));
        }
    }

    fn child_elements(&self) -> impl Iterator<Item = &XmlElement> {
        self.children.iter().filter_map(|c| match c {
            XmlChild::Element(el) => Some(el),
            XmlChild::Text(_) => None,
        })
    }

    fn find_child_mut(&mut self, name: &str) -> Option<&mut XmlElement> {
        self.children.iter_mut().find_map(|c| match c {
            XmlChild::Element(el) if el.name == name => Some(el),
            _ => None,
        })
    }

    fn render(&self, indent: usize, out: &mut String) {
        if indent > MAX_XML_DEPTH {
            return;
        }
        let pad = "  ".repeat(indent);
        let tag = self.full_name();
        let _ = write!(out, "{pad}<{tag}");

        for (prefix, uri) in &self.namespaces {
            if prefix.is_empty() {
                let _ = write!(out, " xmlns=\"{}\"", escape_xml_attr(uri));
            } else {
                let _ = write!(out, " xmlns:{prefix}=\"{}\"", escape_xml_attr(uri));
            }
        }

        for attr in &self.attributes {
            let escaped = escape_xml_attr(&attr.value);
            match &attr.prefix {
                Some(p) if !p.is_empty() => {
                    let _ = write!(out, " {p}:{}=\"{escaped}\"", attr.name);
                }
                _ => {
                    let _ = write!(out, " {}=\"{escaped}\"", attr.name);
                }
            }
        }

        if self.children.is_empty() {
            out.push_str(" />\n");
            return;
        }

        // Single text-only child renders compactly on one line.
        if self.children.len() == 1 {
            if let XmlChild::Text(ref t) = self.children[0] {
                let _ = writeln!(out, ">{}</{tag}>", escape_xml_text(t));
                return;
            }
        }

        out.push_str(">\n");
        for child in &self.children {
            match child {
                XmlChild::Element(el) => el.render(indent + 1, out),
                XmlChild::Text(text) => {
                    let trimmed = text.trim();
                    if !trimmed.is_empty() {
                        let _ = writeln!(out, "{}  {}", pad, escape_xml_text(trimmed));
                    }
                }
            }
        }
        let _ = writeln!(out, "{pad}</{tag}>");
    }
}

fn escape_xml_attr(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\n' => out.push_str("&#10;"),
            '\r' => out.push_str("&#13;"),
            '\t' => out.push_str("&#9;"),
            _ => out.push(ch),
        }
    }
    out
}

fn escape_xml_text(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            _ => out.push(ch),
        }
    }
    out
}

fn unescape_xml(input: &str) -> String {
    if !input.contains('&') {
        return input.to_string();
    }
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(amp) = rest.find('&') {
        out.push_str(&rest[..amp]);
        rest = &rest[amp + 1..];
        if let Some(semi) = rest.find(';') {
            let entity = &rest[..semi];
            let decoded = match entity {
                "amp" => Some('&'),
                "lt" => Some('<'),
                "gt" => Some('>'),
                "quot" => Some('"'),
                "apos" => Some('\''),
                _ if entity.starts_with("#x") || entity.starts_with("#X") => {
                    u32::from_str_radix(&entity[2..], 16)
                        .ok()
                        .and_then(char::from_u32)
                }
                _ if entity.starts_with('#') => {
                    entity[1..].parse::<u32>().ok().and_then(char::from_u32)
                }
                _ => None,
            };
            if let Some(ch) = decoded {
                out.push(ch);
                rest = &rest[semi + 1..];
            } else {
                out.push('&');
            }
        } else {
            out.push('&');
            break;
        }
    }
    out.push_str(rest);
    out
}

// --- Pure-Rust XML Text Parser ---

struct XmlParser<'a> {
    src: &'a str,
    pos: usize,
}

impl<'a> XmlParser<'a> {
    fn new(src: &'a str) -> Self {
        let trimmed = src.strip_prefix('\u{feff}').unwrap_or(src);
        Self {
            src: trimmed,
            pos: 0,
        }
    }

    fn remaining(&self) -> &'a str {
        &self.src[self.pos..]
    }

    fn skip_ws(&mut self) {
        while let Some(ch) = self.remaining().chars().next() {
            if ch.is_whitespace() {
                self.pos += ch.len_utf8();
            } else {
                break;
            }
        }
    }

    fn skip_misc(&mut self) -> Result<(), CoreError> {
        loop {
            self.skip_ws();
            let rem = self.remaining();
            if rem.starts_with("<!--") {
                if let Some(end) = rem.find("-->") {
                    self.pos += end + 3;
                } else {
                    return Err(CoreError::InvalidInput("Unterminated XML comment".to_string()));
                }
            } else if rem.starts_with("<?") {
                if let Some(end) = rem.find("?>") {
                    self.pos += end + 2;
                } else {
                    return Err(CoreError::InvalidInput(
                        "Unterminated XML processing instruction".to_string(),
                    ));
                }
            } else if rem.starts_with("<!DOCTYPE") || rem.starts_with("<!doctype") {
                if let Some(end) = rem.find('>') {
                    self.pos += end + 1;
                } else {
                    return Err(CoreError::InvalidInput(
                        "Unterminated XML DOCTYPE".to_string(),
                    ));
                }
            } else {
                break;
            }
        }
        Ok(())
    }

    fn parse_document(&mut self) -> Result<XmlElement, CoreError> {
        self.skip_misc()?;
        if !self.remaining().starts_with('<') {
            return Err(CoreError::InvalidInput(
                "Expected root XML element starting with '<'".to_string(),
            ));
        }
        self.parse_element(0)
    }

    fn read_name(&mut self) -> Result<&'a str, CoreError> {
        let start = self.pos;
        for ch in self.remaining().chars() {
            if ch.is_whitespace() || matches!(ch, '=' | '>' | '/' | '<' | '"' | '\'') {
                break;
            }
            self.pos += ch.len_utf8();
        }
        if self.pos == start {
            return Err(CoreError::InvalidInput(format!(
                "Expected XML name at byte offset {start}"
            )));
        }
        Ok(&self.src[start..self.pos])
    }

    fn split_qname(qname: &str) -> (Option<String>, String) {
        if let Some((p, local)) = qname.split_once(':') {
            (Some(p.to_string()), local.to_string())
        } else {
            (None, qname.to_string())
        }
    }

    fn parse_element(&mut self, depth: usize) -> Result<XmlElement, CoreError> {
        if depth >= MAX_XML_DEPTH {
            return Err(CoreError::InvalidInput(format!(
                "XML element nesting exceeds maximum depth ({MAX_XML_DEPTH})"
            )));
        }
        if !self.remaining().starts_with('<') {
            return Err(CoreError::InvalidInput(format!(
                "Expected '<' at offset {}",
                self.pos
            )));
        }
        self.pos += 1;

        let raw_tag = self.read_name()?;
        let (prefix, name) = Self::split_qname(raw_tag);

        let mut namespaces = Vec::new();
        let mut attributes = Vec::new();
        let mut self_closing = false;

        loop {
            self.skip_ws();
            let rem = self.remaining();
            if rem.is_empty() {
                return Err(CoreError::InvalidInput(format!(
                    "Unexpected EOF inside <{raw_tag}>"
                )));
            }
            if rem.starts_with("/>") {
                self.pos += 2;
                self_closing = true;
                break;
            }
            if rem.starts_with('>') {
                self.pos += 1;
                break;
            }

            let attr_qname = self.read_name()?;
            self.skip_ws();
            if !self.remaining().starts_with('=') {
                return Err(CoreError::InvalidInput(format!(
                    "Expected '=' after attribute '{attr_qname}'"
                )));
            }
            self.pos += 1;
            self.skip_ws();

            let quote = self
                .remaining()
                .chars()
                .next()
                .filter(|c| *c == '"' || *c == '\'')
                .ok_or_else(|| {
                    CoreError::InvalidInput(format!(
                        "Expected quoted value for attribute '{attr_qname}'"
                    ))
                })?;
            self.pos += 1;

            let val_start = self.pos;
            let end_rel = self.remaining().find(quote).ok_or_else(|| {
                CoreError::InvalidInput(format!(
                    "Unterminated string literal for attribute '{attr_qname}'"
                ))
            })?;
            let raw_val = &self.src[val_start..val_start + end_rel];
            self.pos += end_rel + 1;
            let val = unescape_xml(raw_val);

            if attr_qname == "xmlns" {
                namespaces.push((String::new(), val));
            } else if let Some(ns_prefix) = attr_qname.strip_prefix("xmlns:") {
                namespaces.push((ns_prefix.to_string(), val));
            } else {
                let (a_prefix, a_local) = Self::split_qname(attr_qname);
                attributes.push(XmlAttr {
                    prefix: a_prefix,
                    name: a_local,
                    value: val,
                });
            }
        }

        let mut children = Vec::new();
        if !self_closing {
            loop {
                let rem = self.remaining();
                if rem.is_empty() {
                    return Err(CoreError::InvalidInput(format!(
                        "Unclosed XML element <{raw_tag}>"
                    )));
                }
                if rem.starts_with("</") {
                    self.pos += 2;
                    self.skip_ws();
                    let close_name = self.read_name()?;
                    self.skip_ws();
                    if !self.remaining().starts_with('>') {
                        return Err(CoreError::InvalidInput(format!(
                            "Expected '>' closing </{close_name}>"
                        )));
                    }
                    self.pos += 1;
                    if close_name != raw_tag {
                        return Err(CoreError::InvalidInput(format!(
                            "Mismatched closing tag </{close_name}> for <{raw_tag}>"
                        )));
                    }
                    break;
                } else if rem.starts_with("<!--") {
                    if let Some(end) = rem.find("-->") {
                        self.pos += end + 3;
                    } else {
                        return Err(CoreError::InvalidInput(
                            "Unterminated XML comment".to_string(),
                        ));
                    }
                } else if rem.starts_with("<![CDATA[") {
                    self.pos += 9;
                    let cdata_rem = self.remaining();
                    let end = cdata_rem.find("]]>").ok_or_else(|| {
                        CoreError::InvalidInput("Unterminated CDATA section".to_string())
                    })?;
                    let text = cdata_rem[..end].to_string();
                    self.pos += end + 3;
                    if !text.is_empty() {
                        children.push(XmlChild::Text(text));
                    }
                } else if rem.starts_with("<?") {
                    if let Some(end) = rem.find("?>") {
                        self.pos += end + 2;
                    } else {
                        return Err(CoreError::InvalidInput(
                            "Unterminated XML processing instruction".to_string(),
                        ));
                    }
                } else if rem.starts_with('<') {
                    let child = self.parse_element(depth + 1)?;
                    children.push(XmlChild::Element(child));
                } else {
                    let next_lt = rem.find('<').unwrap_or(rem.len());
                    let raw_text = &rem[..next_lt];
                    self.pos += next_lt;
                    let text = unescape_xml(raw_text);
                    if !text.trim().is_empty() {
                        children.push(XmlChild::Text(text));
                    }
                }
            }
        }

        Ok(XmlElement {
            prefix,
            name,
            namespaces,
            attributes,
            children,
        })
    }
}

fn parse_xml_text(xml_text: &str) -> Result<XmlElement, CoreError> {
    XmlParser::new(xml_text).parse_document()
}

// --- 1. Binary Android XML (`ResXMLTree` / AXML) Decompiler & Compiler ---

fn looks_like_plain_xml(data: &[u8]) -> Option<String> {
    let trimmed = data.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(data);
    let first_non_ws = trimmed.iter().position(|b| !b.is_ascii_whitespace())?;
    if trimmed[first_non_ws] == b'<' {
        std::str::from_utf8(trimmed).ok().map(ToString::to_string)
    } else {
        None
    }
}

fn format_float(v: f32) -> String {
    if v.fract() == 0.0 && v.abs() < 1e7 {
        format!("{:.1}", v)
    } else {
        let s = format!("{v}");
        s
    }
}

fn decode_complex_float(data: u32) -> f32 {
    let mantissa = ((data as i32) & !0xff) as f32;
    let radix = (data >> 4) & 0x3;
    let mult: f32 = match radix {
        0 => 1.0 / 256.0,                 // 23p0
        1 => 1.0 / (128.0 * 256.0),       // 16p7
        2 => 1.0 / (32768.0 * 256.0),     // 8p15
        _ => 1.0 / (8_388_608.0 * 256.0), // 0p23
    };
    mantissa * mult
}

fn format_compact_f32(v: f32) -> String {
    let rounded = (v * 1000.0).round() / 1000.0;
    if (rounded - rounded.round()).abs() < 1e-4 {
        format!("{}", rounded.round() as i64)
    } else {
        let s = format!("{rounded:.3}");
        s.trim_end_matches('0').trim_end_matches('.').to_string()
    }
}

fn decode_typed_value(
    value_type: u8,
    value_data: u32,
    raw_value_idx: i32,
    pool: &ResStringPool,
) -> String {
    match value_type {
        TYPE_STRING => pool
            .get(value_data as i32)
            .or_else(|| pool.get(raw_value_idx))
            .unwrap_or("")
            .to_string(),
        TYPE_REFERENCE | TYPE_DYNAMIC_REFERENCE => {
            if value_data == 0 {
                "@null".to_string()
            } else {
                format!("@0x{value_data:08x}")
            }
        }
        TYPE_ATTRIBUTE | TYPE_DYNAMIC_ATTRIBUTE => format!("?0x{value_data:08x}"),
        TYPE_INT_BOOLEAN => {
            if value_data != 0 {
                "true".to_string()
            } else {
                "false".to_string()
            }
        }
        TYPE_INT_DEC => format!("{}", value_data as i32),
        TYPE_INT_HEX => format!("0x{value_data:x}"),
        TYPE_FLOAT => format_float(f32::from_bits(value_data)),
        TYPE_DIMENSION => {
            let val = decode_complex_float(value_data);
            let unit = match value_data & 0x0f {
                0 => "px",
                1 => "dp",
                2 => "sp",
                3 => "pt",
                4 => "in",
                5 => "mm",
                _ => "px",
            };
            format!("{}{unit}", format_compact_f32(val))
        }
        TYPE_FRACTION => {
            let val = decode_complex_float(value_data) * 100.0;
            let unit = match value_data & 0x0f {
                1 => "%p",
                _ => "%",
            };
            format!("{}{unit}", format_compact_f32(val))
        }
        TYPE_INT_COLOR_ARGB8 | TYPE_INT_COLOR_ARGB4 => format!("#{value_data:08x}"),
        TYPE_INT_COLOR_RGB8 | TYPE_INT_COLOR_RGB4 => {
            format!("#{:06x}", value_data & 0x00ff_ffff)
        }
        TYPE_NULL => {
            if value_data == 1 {
                "@empty".to_string()
            } else {
                "@null".to_string()
            }
        }
        _ => pool
            .get(raw_value_idx)
            .map(ToString::to_string)
            .unwrap_or_else(|| format!("0x{value_data:08x}")),
    }
}

fn decode_axml_to_element(data: &[u8]) -> Result<XmlElement, CoreError> {
    if let Some(plain) = looks_like_plain_xml(data) {
        return parse_xml_text(&plain);
    }

    if data.len() < 8 {
        return Err(CoreError::InvalidInput(
            "AXML data is too short (fewer than 8 bytes)".to_string(),
        ));
    }

    let root_type = read_u16(data, 0)?;
    if root_type != RES_XML_TYPE {
        return Err(CoreError::InvalidInput(format!(
            "Not a valid binary Android XML: expected 0x0003, got 0x{root_type:04x}"
        )));
    }
    let root_header_size = usize::from(read_u16(data, 2)?);
    let root_size = usize::try_from(read_u32(data, 4)?)
        .map_err(|_| CoreError::InvalidInput("AXML root_size exceeds usize".to_string()))?
        .min(data.len());
    if root_header_size < 8 || root_header_size > root_size {
        return Err(CoreError::InvalidInput(format!(
            "Invalid AXML root header size: {root_header_size}"
        )));
    }

    let mut string_pool: Option<ResStringPool> = None;
    let mut resource_map: Vec<u32> = Vec::new();
    let mut ns_stack: Vec<(String, String)> = Vec::new(); // (prefix, uri)
    let mut pending_ns: Vec<(String, String)> = Vec::new();
    let mut elem_stack: Vec<XmlElement> = Vec::new();
    let mut root_elem: Option<XmlElement> = None;

    let mut offset = root_header_size;
    while offset.checked_add(8).is_some_and(|end| end <= root_size) {
        let chunk_type = read_u16(data, offset)?;
        let chunk_header_size = usize::from(read_u16(data, offset + 2)?);
        let chunk_size = usize::try_from(read_u32(data, offset + 4)?)
            .map_err(|_| CoreError::InvalidInput("AXML chunk_size exceeds usize".to_string()))?;
        let Some(chunk_end) = offset.checked_add(chunk_size) else {
            break;
        };
        if chunk_size < 8 || chunk_end > root_size {
            break;
        }
        let chunk = &data[offset..chunk_end];

        match chunk_type {
            RES_STRING_POOL_TYPE => {
                string_pool = Some(ResStringPool::parse(chunk)?);
            }
            RES_XML_RESOURCE_MAP_TYPE => {
                resource_map.clear();
                let mut pos = chunk_header_size;
                while pos.checked_add(4).is_some_and(|end| end <= chunk.len()) {
                    resource_map.push(read_u32(chunk, pos)?);
                    pos += 4;
                }
            }
            RES_XML_START_NAMESPACE_TYPE => {
                if let Some(ref pool) = string_pool {
                    if chunk_header_size
                        .checked_add(8)
                        .is_some_and(|end| end <= chunk.len())
                    {
                        let prefix_idx = read_i32(chunk, chunk_header_size)?;
                        let uri_idx = read_i32(chunk, chunk_header_size + 4)?;
                        let prefix = pool.get(prefix_idx).unwrap_or("").to_string();
                        let uri = pool.get(uri_idx).unwrap_or("").to_string();
                        ns_stack.push((prefix.clone(), uri.clone()));
                        pending_ns.push((prefix, uri));
                    }
                }
            }
            RES_XML_END_NAMESPACE_TYPE => {
                if let Some(ref pool) = string_pool {
                    if chunk_header_size
                        .checked_add(8)
                        .is_some_and(|end| end <= chunk.len())
                    {
                        let prefix_idx = read_i32(chunk, chunk_header_size)?;
                        let uri_idx = read_i32(chunk, chunk_header_size + 4)?;
                        let prefix = pool.get(prefix_idx).unwrap_or("");
                        let uri = pool.get(uri_idx).unwrap_or("");
                        if let Some(pos) = ns_stack
                            .iter()
                            .rposition(|(p, u)| p == prefix && u == uri)
                        {
                            ns_stack.remove(pos);
                        }
                    }
                }
            }
            RES_XML_START_ELEMENT_TYPE => {
                if elem_stack.len() >= MAX_XML_DEPTH {
                    return Err(CoreError::InvalidInput(format!(
                        "AXML element nesting exceeds maximum depth ({MAX_XML_DEPTH})"
                    )));
                }
                let pool = string_pool.as_ref().ok_or_else(|| {
                    CoreError::InvalidInput(
                        "AXML START_ELEMENT encountered before string pool".to_string(),
                    )
                })?;
                if chunk_header_size
                    .checked_add(20)
                    .is_none_or(|end| end > chunk.len())
                {
                    return Err(CoreError::InvalidInput(
                        "Truncated AXML START_ELEMENT chunk".to_string(),
                    ));
                }
                let ns_idx = read_i32(chunk, chunk_header_size)?;
                let name_idx = read_i32(chunk, chunk_header_size + 4)?;
                let attr_start = usize::from(read_u16(chunk, chunk_header_size + 8)?);
                let attr_size = usize::from(read_u16(chunk, chunk_header_size + 10)?);
                let attr_count = usize::from(read_u16(chunk, chunk_header_size + 12)?);

                let resolve_prefix = |uri_idx: i32, stack: &[(String, String)]| -> Option<String> {
                    if uri_idx < 0 {
                        return None;
                    }
                    let uri = pool.get(uri_idx)?;
                    if uri.is_empty() {
                        return None;
                    }
                    if let Some((p, _)) = stack.iter().rev().find(|(_, u)| u == uri) {
                        if !p.is_empty() {
                            return Some(p.clone());
                        }
                    }
                    if uri == ANDROID_NS_URI {
                        return Some("android".to_string());
                    }
                    None
                };

                let elem_prefix = resolve_prefix(ns_idx, &ns_stack);
                let elem_name = pool.get(name_idx).unwrap_or("unknown").to_string();
                let mut namespaces = std::mem::take(&mut pending_ns);
                let mut attributes = Vec::with_capacity(attr_count.min(MAX_PREALLOC_ITEMS));

                let attrs_base = chunk_header_size.checked_add(attr_start).ok_or_else(|| {
                    CoreError::InvalidInput("AXML attribute offset overflow".to_string())
                })?;
                if attr_count > 0 && attr_size < 20 {
                    return Err(CoreError::InvalidInput(format!(
                        "Invalid AXML START_ELEMENT attribute size ({attr_size} < 20) for {attr_count} attributes"
                    )));
                }
                if attr_size >= 20 {
                    for i in 0..attr_count {
                        let Some(a_off) = i
                            .checked_mul(attr_size)
                            .and_then(|delta| attrs_base.checked_add(delta))
                        else {
                            break;
                        };
                        if a_off.checked_add(20).is_none_or(|end| end > chunk.len()) {
                            break;
                        }
                        let a_ns_idx = read_i32(chunk, a_off)?;
                        let a_name_idx = read_i32(chunk, a_off + 4)?;
                        let a_raw_idx = read_i32(chunk, a_off + 8)?;
                        // a_off + 12..14 = value_size (8), a_off + 14 = res0
                        let value_type = chunk[a_off + 15];
                        let value_data = read_u32(chunk, a_off + 16)?;

                        let a_prefix = resolve_prefix(a_ns_idx, &ns_stack);
                        if a_prefix.as_deref() == Some("android")
                            && !ns_stack.iter().any(|(_, u)| u == ANDROID_NS_URI)
                            && !namespaces.iter().any(|(p, _)| p == "android")
                        {
                            namespaces.push(("android".to_string(), ANDROID_NS_URI.to_string()));
                        }

                        let mut a_name = pool.get(a_name_idx).unwrap_or("").to_string();
                        if a_name.is_empty() && a_name_idx >= 0 {
                            if let Some(&res_id) = resource_map.get(a_name_idx as usize) {
                                a_name = lookup_android_attr_name(res_id)
                                    .map(ToString::to_string)
                                    .unwrap_or_else(|| format!("attr_0x{res_id:08x}"));
                            }
                        }

                        let a_value = decode_typed_value(value_type, value_data, a_raw_idx, pool);
                        attributes.push(XmlAttr {
                            prefix: a_prefix,
                            name: a_name,
                            value: a_value,
                        });
                    }
                }

                elem_stack.push(XmlElement {
                    prefix: elem_prefix,
                    name: elem_name,
                    namespaces,
                    attributes,
                    children: Vec::new(),
                });
            }
            RES_XML_CDATA_TYPE => {
                if let Some(ref pool) = string_pool {
                    if chunk_header_size
                        .checked_add(4)
                        .is_some_and(|end| end <= chunk.len())
                    {
                        let text_idx = read_i32(chunk, chunk_header_size)?;
                        if let Some(text) = pool.get(text_idx) {
                            if let Some(current) = elem_stack.last_mut() {
                                current.children.push(XmlChild::Text(text.to_string()));
                            }
                        }
                    }
                }
            }
            RES_XML_END_ELEMENT_TYPE => {
                if let Some(finished) = elem_stack.pop() {
                    if let Some(parent) = elem_stack.last_mut() {
                        parent.children.push(XmlChild::Element(finished));
                    } else {
                        root_elem = Some(finished);
                    }
                }
            }
            _ => {}
        }

        offset = chunk_end;
    }

    // Close any unclosed element gracefully if stream ended early.
    while let Some(finished) = elem_stack.pop() {
        if let Some(parent) = elem_stack.last_mut() {
            parent.children.push(XmlChild::Element(finished));
        } else {
            root_elem = Some(finished);
        }
    }

    root_elem.ok_or_else(|| {
        CoreError::InvalidInput("AXML document contained no XML elements".to_string())
    })
}

/// Decodes binary Android XML (`ResXMLTree`) bytes into indented UTF-8 XML text.
/// If `data` already starts with UTF-8 XML (`<`), returns it directly.
pub fn decode_axml_bytes(data: &[u8]) -> Result<String, CoreError> {
    if let Some(plain) = looks_like_plain_xml(data) {
        return Ok(plain);
    }
    let root = decode_axml_to_element(data)?;
    let mut out = String::from("<?xml version=\"1.0\" encoding=\"utf-8\"?>\n");
    root.render(0, &mut out);
    Ok(out)
}

// --- Binary AXML Encoder (`encode_axml_bytes`) ---

struct StringPoolBuilder {
    strings: Vec<String>,
    index: HashMap<String, usize>,
    resource_ids: Vec<u32>,
}

impl StringPoolBuilder {
    fn new() -> Self {
        Self {
            strings: Vec::new(),
            index: HashMap::new(),
            resource_ids: Vec::new(),
        }
    }

    /// Registers an attribute name that carries an Android resource ID.
    /// Must be called for ALL resource-ID attributes before calling `intern` for regular strings.
    fn intern_res_attr(&mut self, name: &str, res_id: u32) -> i32 {
        if let Some(&idx) = self.index.get(name) {
            return idx as i32;
        }
        let idx = self.strings.len();
        self.strings.push(name.to_string());
        self.index.insert(name.to_string(), idx);
        self.resource_ids.push(res_id);
        idx as i32
    }

    fn intern(&mut self, s: &str) -> i32 {
        if let Some(&idx) = self.index.get(s) {
            return idx as i32;
        }
        let idx = self.strings.len();
        self.strings.push(s.to_string());
        self.index.insert(s.to_string(), idx);
        idx as i32
    }

    fn build_pool_chunk(&self) -> Vec<u8> {
        let pool = ResStringPool {
            strings: self.strings.clone(),
            flags: UTF8_FLAG,
            style_offsets: Vec::new(),
            styles_data: Vec::new(),
        };
        pool.encode(true)
    }

    fn build_resource_map_chunk(&self) -> Option<Vec<u8>> {
        if self.resource_ids.is_empty() {
            return None;
        }
        let header_size: u16 = 8;
        let chunk_size = (header_size as usize) + self.resource_ids.len() * 4;
        let mut out = Vec::with_capacity(chunk_size);
        write_u16(&mut out, RES_XML_RESOURCE_MAP_TYPE);
        write_u16(&mut out, header_size);
        write_u32(&mut out, chunk_size as u32);
        for &id in &self.resource_ids {
            write_u32(&mut out, id);
        }
        Some(out)
    }
}

fn encode_complex_value(val: f32, unit: u32) -> Option<u32> {
    if !val.is_finite() {
        return None;
    }
    // Choose radix with best precision that fits in signed 24-bit mantissa.
    let configs: [(u32, f32); 4] = [
        (0, 1.0),
        (1, 128.0),
        (2, 32768.0),
        (3, 8_388_608.0),
    ];
    for &(radix, scale) in &configs {
        let scaled = (val * scale).round();
        if (scaled - val * scale).abs() < 1e-3 && (-8_388_608.0..=8_388_607.0).contains(&scaled) {
            let mantissa = (scaled as i32) << 8;
            return Some((mantissa as u32) | (radix << 4) | (unit & 0x0f));
        }
    }
    let scaled = (val * 128.0).round().clamp(-8_388_608.0, 8_388_607.0) as i32;
    Some(((scaled << 8) as u32) | (1 << 4) | (unit & 0x0f))
}

fn encode_typed_attr_value(
    attr_name: &str,
    value: &str,
    pool: &mut StringPoolBuilder,
) -> (i32, u8, u32) {
    // Resource references & attributes work on any attribute (including android:label="@0x...").
    if value == "@null" {
        return (-1, TYPE_NULL, 0);
    }
    if value == "@empty" {
        return (-1, TYPE_NULL, 1);
    }
    if let Some(hex) = value.strip_prefix("@0x").or_else(|| value.strip_prefix("@0X")) {
        if let Ok(id) = u32::from_str_radix(hex, 16) {
            return (-1, TYPE_REFERENCE, id);
        }
    }
    if let Some(hex) = value.strip_prefix("?0x").or_else(|| value.strip_prefix("?0X")) {
        if let Ok(id) = u32::from_str_radix(hex, 16) {
            return (-1, TYPE_ATTRIBUTE, id);
        }
    }

    // String attributes stay TYPE_STRING even if their text looks like a number or boolean.
    if is_known_string_attr(attr_name) {
        let idx = pool.intern(value);
        return (idx, TYPE_STRING, idx as u32);
    }

    if is_known_bool_attr(attr_name) {
        if value == "true" {
            return (-1, TYPE_INT_BOOLEAN, 0xffff_ffff);
        }
        if value == "false" {
            return (-1, TYPE_INT_BOOLEAN, 0);
        }
    }

    if is_known_int_attr(attr_name) {
        if let Some(hex) = value.strip_prefix("0x").or_else(|| value.strip_prefix("0X")) {
            if let Ok(v) = u32::from_str_radix(hex, 16) {
                return (-1, TYPE_INT_HEX, v);
            }
        }
        if let Ok(v) = value.parse::<i32>() {
            return (-1, TYPE_INT_DEC, v as u32);
        }
    }

    // Generic typed value inference for remaining attributes.
    if value == "true" {
        return (-1, TYPE_INT_BOOLEAN, 0xffff_ffff);
    }
    if value == "false" {
        return (-1, TYPE_INT_BOOLEAN, 0);
    }
    if let Some(hex) = value.strip_prefix('#') {
        if hex.len() == 8 {
            if let Ok(v) = u32::from_str_radix(hex, 16) {
                return (-1, TYPE_INT_COLOR_ARGB8, v);
            }
        } else if hex.len() == 6 {
            if let Ok(v) = u32::from_str_radix(hex, 16) {
                return (-1, TYPE_INT_COLOR_RGB8, 0xff00_0000 | v);
            }
        }
    }
    if let Some(hex) = value.strip_prefix("0x").or_else(|| value.strip_prefix("0X")) {
        if !hex.is_empty() && hex.len() <= 8 {
            if let Ok(v) = u32::from_str_radix(hex, 16) {
                return (-1, TYPE_INT_HEX, v);
            }
        }
    }
    if let Ok(v) = value.parse::<i32>() {
        return (-1, TYPE_INT_DEC, v as u32);
    }
    for (suffix, unit) in [
        ("dp", 1u32),
        ("dip", 1),
        ("sp", 2),
        ("px", 0),
        ("pt", 3),
        ("in", 4),
        ("mm", 5),
    ] {
        if let Some(num_str) = value.strip_suffix(suffix) {
            if let Ok(num) = num_str.parse::<f32>() {
                if let Some(encoded) = encode_complex_value(num, unit) {
                    return (-1, TYPE_DIMENSION, encoded);
                }
            }
        }
    }
    if let Some(num_str) = value.strip_suffix("%p") {
        if let Ok(num) = num_str.parse::<f32>() {
            if let Some(encoded) = encode_complex_value(num / 100.0, 1) {
                return (-1, TYPE_FRACTION, encoded);
            }
        }
    }
    if let Some(num_str) = value.strip_suffix('%') {
        if let Ok(num) = num_str.parse::<f32>() {
            if let Some(encoded) = encode_complex_value(num / 100.0, 0) {
                return (-1, TYPE_FRACTION, encoded);
            }
        }
    }

    let idx = pool.intern(value);
    (idx, TYPE_STRING, idx as u32)
}

fn collect_android_res_attrs(
    el: &XmlElement,
    ns_map: &mut Vec<(String, String)>,
    pool: &mut StringPoolBuilder,
) {
    let added = el.namespaces.len();
    for (p, u) in &el.namespaces {
        ns_map.push((p.clone(), u.clone()));
    }

    for attr in &el.attributes {
        let is_android = match attr.prefix.as_deref() {
            Some(p) => ns_map
                .iter()
                .rev()
                .find(|(np, _)| np == p)
                .map(|(_, uri)| uri == ANDROID_NS_URI)
                .unwrap_or(p == "android"),
            None => false,
        };
        if is_android {
            if let Some(res_id) = lookup_android_attr_id(&attr.name) {
                pool.intern_res_attr(&attr.name, res_id);
            }
        }
    }

    for child in el.child_elements() {
        collect_android_res_attrs(child, ns_map, pool);
    }

    ns_map.truncate(ns_map.len().saturating_sub(added));
}

fn write_namespace_chunk(
    out: &mut Vec<u8>,
    chunk_type: u16,
    line_number: u32,
    prefix_idx: i32,
    uri_idx: i32,
) {
    write_u16(out, chunk_type);
    write_u16(out, 16); // header_size
    write_u32(out, 24); // chunk_size
    write_u32(out, line_number);
    write_i32(out, -1); // comment
    write_i32(out, prefix_idx);
    write_i32(out, uri_idx);
}

fn encode_element_chunks(
    el: &XmlElement,
    ns_stack: &mut Vec<(String, String)>,
    pool: &mut StringPoolBuilder,
    chunks: &mut Vec<u8>,
    line_counter: &mut u32,
) {
    // Ensure android namespace exists if any attribute uses `android:` without explicit declaration.
    let mut local_namespaces = el.namespaces.clone();
    let uses_android_prefix = el.prefix.as_deref() == Some("android")
        || el
            .attributes
            .iter()
            .any(|a| a.prefix.as_deref() == Some("android"));
    if uses_android_prefix
        && !ns_stack.iter().any(|(p, _)| p == "android")
        && !local_namespaces.iter().any(|(p, _)| p == "android")
    {
        local_namespaces.push(("android".to_string(), ANDROID_NS_URI.to_string()));
    }

    let mut started_ns_indices = Vec::with_capacity(local_namespaces.len());
    for (prefix, uri) in &local_namespaces {
        let p_idx = pool.intern(prefix);
        let u_idx = pool.intern(uri);
        ns_stack.push((prefix.clone(), uri.clone()));
        started_ns_indices.push((p_idx, u_idx));
        *line_counter += 1;
        write_namespace_chunk(chunks, RES_XML_START_NAMESPACE_TYPE, *line_counter, p_idx, u_idx);
    }

    let resolve_uri_idx = |prefix: Option<&str>,
                           stack: &[(String, String)],
                           pool: &mut StringPoolBuilder|
     -> i32 {
        match prefix {
            Some(p) if !p.is_empty() => {
                if let Some((_, uri)) = stack.iter().rev().find(|(np, _)| np == p) {
                    pool.intern(uri)
                } else if p == "android" {
                    pool.intern(ANDROID_NS_URI)
                } else {
                    -1
                }
            }
            _ => -1,
        }
    };

    let elem_ns_idx = resolve_uri_idx(el.prefix.as_deref(), ns_stack, pool);
    let elem_name_idx = pool.intern(&el.name);

    // Prepare encoded attributes; sort android resource-ID attributes first by ID (matches aapt).
    struct EncodedAttr {
        ns_idx: i32,
        name_idx: i32,
        raw_idx: i32,
        value_type: u8,
        value_data: u32,
        sort_key: (u8, u32, usize),
        unqualified_name: Option<String>,
    }

    let mut encoded_attrs = Vec::with_capacity(el.attributes.len());
    for (orig_pos, attr) in el.attributes.iter().enumerate() {
        let a_ns_idx = resolve_uri_idx(attr.prefix.as_deref(), ns_stack, pool);
        let a_name_idx = pool.intern(&attr.name);
        let (raw_idx, value_type, value_data) =
            encode_typed_attr_value(&attr.name, &attr.value, pool);

        let res_id = if a_ns_idx >= 0
            && pool
                .strings
                .get(a_ns_idx as usize)
                .is_some_and(|u| u == ANDROID_NS_URI)
        {
            lookup_android_attr_id(&attr.name)
        } else {
            None
        };
        let sort_key = match res_id {
            Some(id) => (0u8, id, orig_pos),
            None => (1u8, 0, orig_pos),
        };
        encoded_attrs.push(EncodedAttr {
            ns_idx: a_ns_idx,
            name_idx: a_name_idx,
            raw_idx,
            value_type,
            value_data,
            sort_key,
            unqualified_name: if attr.prefix.is_none() {
                Some(attr.name.clone())
            } else {
                None
            },
        });
    }
    encoded_attrs.sort_by_key(|a| a.sort_key);

    let mut id_index: u16 = 0;
    let mut class_index: u16 = 0;
    let mut style_index: u16 = 0;
    for (i, a) in encoded_attrs.iter().enumerate() {
        let one_based = (i + 1) as u16;
        match a.unqualified_name.as_deref() {
            Some("id") => id_index = one_based,
            Some("class") => class_index = one_based,
            Some("style") => style_index = one_based,
            _ => {}
        }
    }

    *line_counter += 1;
    let start_chunk_size = 16 + 20 + encoded_attrs.len() * 20;
    write_u16(chunks, RES_XML_START_ELEMENT_TYPE);
    write_u16(chunks, 16); // header_size
    write_u32(chunks, start_chunk_size as u32);
    write_u32(chunks, *line_counter);
    write_i32(chunks, -1); // comment
    write_i32(chunks, elem_ns_idx);
    write_i32(chunks, elem_name_idx);
    write_u16(chunks, 20); // attribute_start
    write_u16(chunks, 20); // attribute_size
    write_u16(chunks, encoded_attrs.len() as u16);
    write_u16(chunks, id_index);
    write_u16(chunks, class_index);
    write_u16(chunks, style_index);

    for a in &encoded_attrs {
        write_i32(chunks, a.ns_idx);
        write_i32(chunks, a.name_idx);
        write_i32(chunks, a.raw_idx);
        write_u16(chunks, 8); // Res_value size
        chunks.push(0); // res0
        chunks.push(a.value_type);
        write_u32(chunks, a.value_data);
    }

    for child in &el.children {
        match child {
            XmlChild::Element(child_el) => {
                encode_element_chunks(child_el, ns_stack, pool, chunks, line_counter);
            }
            XmlChild::Text(text) => {
                let text_idx = pool.intern(text);
                *line_counter += 1;
                write_u16(chunks, RES_XML_CDATA_TYPE);
                write_u16(chunks, 16); // header_size
                write_u32(chunks, 28); // chunk_size
                write_u32(chunks, *line_counter);
                write_i32(chunks, -1); // comment
                write_i32(chunks, text_idx);
                write_u16(chunks, 8); // typed_data size
                chunks.push(0);
                chunks.push(TYPE_NULL);
                write_u32(chunks, 0);
            }
        }
    }

    *line_counter += 1;
    write_u16(chunks, RES_XML_END_ELEMENT_TYPE);
    write_u16(chunks, 16); // header_size
    write_u32(chunks, 24); // chunk_size
    write_u32(chunks, *line_counter);
    write_i32(chunks, -1); // comment
    write_i32(chunks, elem_ns_idx);
    write_i32(chunks, elem_name_idx);

    for (p_idx, u_idx) in started_ns_indices.into_iter().rev() {
        ns_stack.pop();
        *line_counter += 1;
        write_namespace_chunk(chunks, RES_XML_END_NAMESPACE_TYPE, *line_counter, p_idx, u_idx);
    }
}

fn encode_axml_element(root: &XmlElement) -> Vec<u8> {
    let mut pool = StringPoolBuilder::new();
    let mut scan_ns = Vec::new();
    // Phase 1: intern all known android:* attribute names first so indices align with resource map.
    collect_android_res_attrs(root, &mut scan_ns, &mut pool);

    // Phase 2: encode XML tree chunks (which interns remaining strings into the pool).
    let mut body_chunks = Vec::new();
    let mut ns_stack = Vec::new();
    let mut line_counter = 0u32;
    encode_element_chunks(
        root,
        &mut ns_stack,
        &mut pool,
        &mut body_chunks,
        &mut line_counter,
    );

    let pool_chunk = pool.build_pool_chunk();
    let res_map_chunk = pool.build_resource_map_chunk();

    let total_size =
        8 + pool_chunk.len() + res_map_chunk.as_ref().map_or(0, Vec::len) + body_chunks.len();
    let mut out = Vec::with_capacity(total_size);
    write_u16(&mut out, RES_XML_TYPE);
    write_u16(&mut out, 8); // header_size
    write_u32(&mut out, total_size as u32);
    out.extend_from_slice(&pool_chunk);
    if let Some(rm) = res_map_chunk {
        out.extend_from_slice(&rm);
    }
    out.extend_from_slice(&body_chunks);
    out
}

/// Compiles UTF-8 XML text into Android binary AXML (`ResXMLTree`) bytes.
pub fn encode_axml_bytes(xml_text: &str) -> Result<Vec<u8>, CoreError> {
    let root = parse_xml_text(xml_text)?;
    Ok(encode_axml_element(&root))
}

fn validate_apk_entry_name(raw: &str) -> Result<String, CoreError> {
    if raw.is_empty() || raw.trim().is_empty() {
        return Err(CoreError::InvalidInput(
            "APK entry_name cannot be empty".to_string(),
        ));
    }
    if security::contains_control_chars(raw) {
        return Err(CoreError::InvalidInput(format!(
            "APK entry_name contains illegal control characters: {raw:?}"
        )));
    }
    if raw.starts_with('/') || raw.contains('\\') {
        return Err(CoreError::InvalidInput(format!(
            "APK entry_name must be a relative forward-slash path: '{raw}'"
        )));
    }
    let bytes = raw.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return Err(CoreError::InvalidInput(format!(
            "APK entry_name cannot contain a drive prefix: '{raw}'"
        )));
    }
    let mut segments = Vec::new();
    for seg in raw.split('/') {
        if seg.is_empty() || seg == "." || seg == ".." {
            return Err(CoreError::InvalidInput(format!(
                "APK entry_name contains invalid path segment: '{raw}'"
            )));
        }
        segments.push(seg);
    }
    if segments.is_empty() {
        return Err(CoreError::InvalidInput(
            "APK entry_name cannot be empty".to_string(),
        ));
    }
    Ok(segments.join("/"))
}

fn read_regular_file_limited(path: &Path, max_bytes: usize) -> Result<Vec<u8>, CoreError> {
    if path.as_os_str().is_empty() {
        return Err(CoreError::InvalidInput("Path cannot be empty".to_string()));
    }
    if path.to_string_lossy().contains('\0') {
        return Err(CoreError::InvalidInput(
            "Path cannot contain null bytes".to_string(),
        ));
    }
    let meta = fs::metadata(path).map_err(|e| io_err(e, path))?;
    if !meta.is_file() {
        return Err(CoreError::InvalidInput(format!(
            "Expected a regular file: {}",
            path.display()
        )));
    }
    if meta.len() > max_bytes as u64 {
        return Err(CoreError::FileTooLarge {
            size: meta.len(),
            limit: max_bytes,
        });
    }
    let file = File::open(path).map_err(|e| io_err(e, path))?;
    if !file
        .metadata()
        .map_err(|e| io_err(e, path))?
        .is_file()
    {
        return Err(CoreError::InvalidInput(format!(
            "Expected a regular file: {}",
            path.display()
        )));
    }
    security::read_limited(file, max_bytes)
}

/// Decompiles binary Android XML from either an archive VFS path
/// (`"app.apk!/AndroidManifest.xml"`) or a standalone `.xml` file on disk.
pub fn decompile_axml(path_or_vfs: &str) -> Result<String, CoreError> {
    if let Some((apk_path, raw_entry)) = path_or_vfs.split_once("!/") {
        let entry_name = raw_entry.trim_start_matches('/');
        let data = read_zip_entry_limited(Path::new(apk_path), entry_name, MAX_AXML_BYTES)?;
        decode_axml_bytes(&data)
    } else {
        let p = Path::new(path_or_vfs);
        let data = read_regular_file_limited(p, MAX_AXML_BYTES)?;
        decode_axml_bytes(&data)
    }
}

/// Compiles `xml_text` into binary AXML and updates `entry_name` inside `apk_path`.
pub fn save_axml_in_apk(
    apk_path: &str,
    entry_name: &str,
    xml_text: &str,
) -> Result<FileEntry, CoreError> {
    let normalized = validate_apk_entry_name(entry_name)?;
    let compiled = encode_axml_bytes(xml_text)?;
    let path = Path::new(apk_path);
    rewrite_apk_zip(path, path, &[(&normalized, &compiled, None)])?;
    file_entry_from_path(path)
}

// --- ZIP Helpers ---

fn open_regular_apk_file(apk_path: &Path) -> Result<File, CoreError> {
    if apk_path.as_os_str().is_empty() {
        return Err(CoreError::InvalidInput(
            "APK path cannot be empty".to_string(),
        ));
    }
    if apk_path.to_string_lossy().contains('\0') {
        return Err(CoreError::InvalidInput(
            "APK path cannot contain null bytes".to_string(),
        ));
    }
    let meta = fs::metadata(apk_path).map_err(|e| io_err(e, apk_path))?;
    if !meta.is_file() {
        return Err(CoreError::InvalidInput(format!(
            "APK path is not a regular file: {}",
            apk_path.display()
        )));
    }
    let file = File::open(apk_path).map_err(|e| io_err(e, apk_path))?;
    if !file
        .metadata()
        .map_err(|e| io_err(e, apk_path))?
        .is_file()
    {
        return Err(CoreError::InvalidInput(format!(
            "APK path is not a regular file: {}",
            apk_path.display()
        )));
    }
    Ok(file)
}

fn read_zip_entry_limited(
    apk_path: &Path,
    entry_name: &str,
    max_bytes: usize,
) -> Result<Vec<u8>, CoreError> {
    let file = open_regular_apk_file(apk_path)?;
    let mut archive = ZipArchive::new(file)
        .map_err(|e| CoreError::Archive(format!("Failed to open APK {}: {e}", apk_path.display())))?;
    let mut entry = archive.by_name(entry_name).map_err(|_| {
        CoreError::NotFound(format!(
            "Entry '{entry_name}' not found in {}",
            apk_path.display()
        ))
    })?;
    security::read_limited(&mut entry, max_bytes).map_err(|e| match e {
        CoreError::Io(io_err) => CoreError::Archive(format!(
            "Failed to decompress APK entry '{entry_name}': {io_err}"
        )),
        other => other,
    })
}

struct AtomicTempGuard {
    path: Option<PathBuf>,
}

impl AtomicTempGuard {
    fn new(path: PathBuf) -> Self {
        Self { path: Some(path) }
    }

    fn disarm(&mut self) {
        self.path = None;
    }
}

impl Drop for AtomicTempGuard {
    fn drop(&mut self) {
        if let Some(path) = self.path.take() {
            let _ = fs::remove_file(path);
        }
    }
}

fn check_apk_write_dest(dst_apk: &Path) -> Result<(), CoreError> {
    if dst_apk.as_os_str().is_empty() {
        return Err(CoreError::InvalidInput(
            "Destination APK path cannot be empty".to_string(),
        ));
    }
    if dst_apk.to_string_lossy().contains('\0') {
        return Err(CoreError::InvalidInput(
            "Destination APK path cannot contain null bytes".to_string(),
        ));
    }
    match fs::symlink_metadata(dst_apk) {
        Ok(lmeta) => {
            if lmeta.file_type().is_symlink() {
                return Err(CoreError::PermissionDenied(format!(
                    "Refusing to overwrite symbolic link: {}",
                    dst_apk.display()
                )));
            }
            if lmeta.is_dir() {
                return Err(CoreError::InvalidInput(format!(
                    "Destination APK path is a directory: {}",
                    dst_apk.display()
                )));
            }
            Ok(())
        }
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
        Err(e) => Err(io_err(e, dst_apk)),
    }
}

fn rewrite_apk_zip(
    src_apk: &Path,
    dst_apk: &Path,
    replacements: &[(&str, &[u8], Option<CompressionMethod>)],
) -> Result<(), CoreError> {
    let src_file = open_regular_apk_file(src_apk)?;
    let mut archive = ZipArchive::new(src_file)
        .map_err(|e| CoreError::Archive(format!("Failed to open APK {}: {e}", src_apk.display())))?;
    if archive.len() > MAX_APK_ZIP_ENTRIES {
        return Err(CoreError::Archive(format!(
            "APK exceeds maximum entry limit ({MAX_APK_ZIP_ENTRIES})"
        )));
    }

    if let Some(parent) = dst_apk.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent).map_err(|e| io_err(e, parent))?;
        }
    }
    check_apk_write_dest(dst_apk)?;

    let parent = dst_apk
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));

    let mut created: Option<(File, PathBuf)> = None;
    for _ in 0..TEMP_WRITE_ATTEMPTS {
        let token = security::generate_random_token_hex(12);
        let candidate = parent.join(format!(".rs_apk_tmp_{}_{}.apk", std::process::id(), token));
        match OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&candidate)
        {
            Ok(file) => {
                created = Some((file, candidate));
                break;
            }
            Err(e) if e.kind() == ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(io_err(e, &candidate)),
        }
    }

    let (out_file, tmp_path) = created.ok_or_else(|| {
        CoreError::Io(std::io::Error::new(
            ErrorKind::AlreadyExists,
            "Failed to allocate unique temporary APK file",
        ))
    })?;
    let mut guard = AtomicTempGuard::new(tmp_path.clone());

    {
        let mut writer = ZipWriter::new(out_file);
        let mut written_replacements = vec![false; replacements.len()];

        for i in 0..archive.len() {
            let (name, orig_method, unix_mode, is_dir) = {
                let entry = archive.by_index_raw(i).map_err(|e| {
                    CoreError::Archive(format!("ZIP read error at entry {i}: {e}"))
                })?;
                let name = entry
                    .name()
                    .map_err(|e| {
                        CoreError::Archive(format!("Invalid ZIP entry name at index {i}: {e}"))
                    })?
                    .into_owned();
                (name, entry.compression(), entry.unix_mode(), entry.is_dir())
            };

            if let Some(pos) = replacements.iter().position(|(r_name, _, _)| *r_name == name) {
                let (_, new_bytes, forced_method) = replacements[pos];
                let method = if name == "resources.arsc" {
                    CompressionMethod::Stored
                } else {
                    forced_method.unwrap_or(orig_method)
                };
                let mut opts = SimpleFileOptions::default().compression_method(method);
                if let Some(mode) = unix_mode {
                    opts = opts.unix_permissions(mode & 0o777);
                }
                writer
                    .start_file(&name, opts)
                    .map_err(|e| CoreError::Archive(format!("ZIP write error for '{name}': {e}")))?;
                writer.write_all(new_bytes)?;
                written_replacements[pos] = true;
            } else if !is_dir && name == "resources.arsc" && orig_method != CompressionMethod::Stored
            {
                let mut entry = archive.by_index(i).map_err(|e| {
                    CoreError::Archive(format!("ZIP read error at entry {i}: {e}"))
                })?;
                let buf =
                    security::read_limited(&mut entry, MAX_ARSC_BYTES).map_err(|e| match e {
                        CoreError::Io(io_err) => CoreError::Archive(format!(
                            "Failed to decompress resources.arsc: {io_err}"
                        )),
                        other => other,
                    })?;
                let mut opts =
                    SimpleFileOptions::default().compression_method(CompressionMethod::Stored);
                if let Some(mode) = unix_mode {
                    opts = opts.unix_permissions(mode & 0o777);
                }
                writer
                    .start_file(&name, opts)
                    .map_err(|e| CoreError::Archive(format!("ZIP write error for '{name}': {e}")))?;
                writer.write_all(&buf)?;
            } else {
                let raw_entry = archive.by_index_raw(i).map_err(|e| {
                    CoreError::Archive(format!("ZIP read error at entry {i}: {e}"))
                })?;
                writer.raw_copy_file(raw_entry).map_err(|e| {
                    CoreError::Archive(format!("ZIP copy error for '{name}': {e}"))
                })?;
            }
        }

        for (pos, &(r_name, new_bytes, forced_method)) in replacements.iter().enumerate() {
            if !written_replacements[pos] {
                let method = if r_name == "resources.arsc" {
                    CompressionMethod::Stored
                } else {
                    forced_method.unwrap_or(CompressionMethod::Deflated)
                };
                let opts = SimpleFileOptions::default().compression_method(method);
                writer.start_file(r_name, opts).map_err(|e| {
                    CoreError::Archive(format!("ZIP write error for '{r_name}': {e}"))
                })?;
                writer.write_all(new_bytes)?;
            }
        }

        let mut f = writer
            .finish()
            .map_err(|e| CoreError::Archive(format!("Failed to finalize APK ZIP: {e}")))?;
        f.flush()?;
    }

    // Drop reader handle before renaming over src_apk.
    drop(archive);
    check_apk_write_dest(dst_apk)?;
    #[cfg(windows)]
    {
        if fs::symlink_metadata(dst_apk).is_ok() {
            fs::remove_file(dst_apk).map_err(|e| io_err(e, dst_apk))?;
        }
    }
    fs::rename(&tmp_path, dst_apk).map_err(|e| io_err(e, dst_apk))?;
    guard.disarm();
    Ok(())
}

fn file_entry_from_path(path: &Path) -> Result<FileEntry, CoreError> {
    let lmeta = fs::symlink_metadata(path).map_err(|e| io_err(e, path))?;
    let is_symlink = lmeta.file_type().is_symlink();
    let target_meta = if is_symlink {
        fs::metadata(path).ok()
    } else {
        None
    };
    let effective = target_meta.as_ref().unwrap_or(&lmeta);
    let is_dir = effective.is_dir();
    let size = if is_dir { 0 } else { effective.len() };
    let modified_unix = match effective.modified() {
        Ok(t) => match t.duration_since(UNIX_EPOCH) {
            Ok(d) => d.as_secs() as i64,
            Err(e) => -(e.duration().as_secs() as i64),
        },
        Err(_) => 0,
    };
    let permissions = format_permissions(&lmeta);
    let readonly = effective.permissions().readonly();
    let name = path
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| path.to_string_lossy().into_owned());
    let extension = if is_dir {
        None
    } else {
        path.extension().map(|e| e.to_string_lossy().into_owned())
    };

    Ok(FileEntry {
        name,
        path: path.to_string_lossy().into_owned(),
        is_dir,
        is_symlink,
        size,
        modified_unix,
        permissions,
        readonly,
        extension,
    })
}

fn format_permissions(meta: &fs::Metadata) -> String {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = meta.permissions().mode();
        let ft = meta.file_type();
        let lead = if ft.is_symlink() {
            'l'
        } else if ft.is_dir() {
            'd'
        } else {
            '-'
        };
        let mut s = String::with_capacity(10);
        s.push(lead);
        for shift in [6, 3, 0] {
            let bits = (mode >> shift) & 0o7;
            s.push(if bits & 4 != 0 { 'r' } else { '-' });
            s.push(if bits & 2 != 0 { 'w' } else { '-' });
            s.push(if bits & 1 != 0 { 'x' } else { '-' });
        }
        s
    }
    #[cfg(not(unix))]
    {
        if meta.permissions().readonly() {
            "-r--r--r--".to_string()
        } else {
            "-rw-r--r--".to_string()
        }
    }
}

// --- 2. APK Inspector & Signature Inspection ---

fn parse_u64_flexible(s: &str) -> Option<u64> {
    let trimmed = s.trim();
    if let Some(hex) = trimmed.strip_prefix("0x").or_else(|| trimmed.strip_prefix("0X")) {
        u64::from_str_radix(hex, 16).ok()
    } else {
        trimmed.parse::<u64>().ok()
    }
}

fn parse_u32_flexible(s: &str) -> Option<u32> {
    parse_u64_flexible(s).and_then(|v| u32::try_from(v).ok())
}

fn format_colon_hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len().saturating_mul(3));
    for (i, b) in bytes.iter().enumerate() {
        if i > 0 {
            out.push(':');
        }
        let _ = write!(out, "{b:02X}");
    }
    out
}

fn format_plain_hex(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        let _ = write!(out, "{b:02X}");
    }
    out
}

/// Reads an ASN.1 DER TLV header `(tag, content_start, content_len, next_pos)`.
fn read_der_tlv(data: &[u8], offset: usize) -> Option<(u8, usize, usize, usize)> {
    if offset + 2 > data.len() {
        return None;
    }
    let tag = data[offset];
    let len_byte = data[offset + 1];
    let (content_start, content_len) = if (len_byte & 0x80) == 0 {
        (offset + 2, len_byte as usize)
    } else {
        let num_bytes = (len_byte & 0x7f) as usize;
        if num_bytes == 0 || num_bytes > 4 || offset + 2 + num_bytes > data.len() {
            return None;
        }
        let mut len = 0usize;
        for i in 0..num_bytes {
            len = (len << 8) | (data[offset + 2 + i] as usize);
        }
        (offset + 2 + num_bytes, len)
    };
    let next_pos = content_start.checked_add(content_len)?;
    if next_pos > data.len() {
        return None;
    }
    Some((tag, content_start, content_len, next_pos))
}

/// Extracts the first X.509 DER certificate from a PKCS#7 / CMS SignedData blob (`.RSA`/`.DSA`/`.EC`)
/// or directly if `data` is already a raw DER X.509 certificate.
fn extract_cert_der_from_pkcs7(data: &[u8]) -> Option<Vec<u8>> {
    // Direct DER X.509 certificate?
    if Certificate::from_der(data).is_ok() {
        return Some(data.to_vec());
    }

    // ContentInfo ::= SEQUENCE { contentType OID, content [0] EXPLICIT SignedData }
    let (tag, ci_start, _, ci_end) = read_der_tlv(data, 0)?;
    if tag == 0x30 {
        // Skip OID
        if let Some((_, _, _, after_oid)) = read_der_tlv(data, ci_start) {
            if after_oid < ci_end {
                // [0] EXPLICIT (0xA0)
                if let Some((ctag, c_start, _, _)) = read_der_tlv(data, after_oid) {
                    if ctag == 0xa0 {
                        // SignedData SEQUENCE
                        if let Some((sd_tag, sd_start, _, sd_end)) = read_der_tlv(data, c_start) {
                            if sd_tag == 0x30 {
                                let mut cursor = sd_start;
                                while cursor < sd_end {
                                    let (ftag, fstart, _, fnext) = read_der_tlv(data, cursor)?;
                                    if ftag == 0xa0 {
                                        // certificates [0] IMPLICIT CertificateSet
                                        if let Some((_, _, _, cert_end)) =
                                            read_der_tlv(data, fstart)
                                        {
                                            let candidate = &data[fstart..cert_end];
                                            if Certificate::from_der(candidate).is_ok() {
                                                return Some(candidate.to_vec());
                                            }
                                        }
                                    }
                                    cursor = fnext;
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    // Fallback scan: look for embedded DER SEQUENCE that parses as an X.509 Certificate.
    // Bounded to MAX_DER_FALLBACK_ATTEMPTS parses over at most MAX_V1_CERT_ENTRY_BYTES to prevent CPU DoS.
    let bounded = &data[..data.len().min(MAX_V1_CERT_ENTRY_BYTES)];
    let mut attempts = 0usize;
    for i in 0..bounded.len().saturating_sub(32) {
        if bounded[i] == 0x30 {
            if let Some((_, _, _, end)) = read_der_tlv(bounded, i) {
                if end - i >= 64 {
                    attempts += 1;
                    if attempts > MAX_DER_FALLBACK_ATTEMPTS {
                        break;
                    }
                    if Certificate::from_der(&bounded[i..end]).is_ok() {
                        return Some(bounded[i..end].to_vec());
                    }
                }
            }
        }
    }
    None
}

/// Extracts the first X.509 DER certificate from an APK Signature Scheme v2/v3 value block.
fn extract_cert_der_from_v2_block(block: &[u8]) -> Option<Vec<u8>> {
    // signers: uint32 len + signer...
    let signers_len = usize::try_from(read_u32(block, 0).ok()?).ok()?;
    if signers_len < 4 || 4usize.checked_add(signers_len)? > block.len() {
        return None;
    }
    let signer_len = usize::try_from(read_u32(block, 4).ok()?).ok()?;
    let signer_end = 8usize.checked_add(signer_len)?;
    if signer_len < 4 || signer_end > block.len() {
        return None;
    }
    let signer = &block[8..signer_end];
    // signed_data: uint32 len + bytes
    let signed_data_len = usize::try_from(read_u32(signer, 0).ok()?).ok()?;
    let signed_data_end = 4usize.checked_add(signed_data_len)?;
    if signed_data_end > signer.len() {
        return None;
    }
    let signed_data = &signer[4..signed_data_end];
    // digests: uint32 len + bytes
    let digests_len = usize::try_from(read_u32(signed_data, 0).ok()?).ok()?;
    let certs_off = 4usize.checked_add(digests_len)?;
    if certs_off.checked_add(4)? > signed_data.len() {
        return None;
    }
    let certs_len = usize::try_from(read_u32(signed_data, certs_off).ok()?).ok()?;
    let certs_end = certs_off.checked_add(4)?.checked_add(certs_len)?;
    if certs_len < 4 || certs_end > signed_data.len() {
        return None;
    }
    let first_cert_len = usize::try_from(read_u32(signed_data, certs_off + 4).ok()?).ok()?;
    let cert_start = certs_off.checked_add(8)?;
    let cert_end = cert_start.checked_add(first_cert_len)?;
    if cert_end > signed_data.len() {
        return None;
    }
    Some(signed_data[cert_start..cert_end].to_vec())
}

/// Scans an APK file for an APK Signing Block (`"APK Sig Block 42"`) before the Central Directory.
/// Returns `(detected_schemes, first_cert_der)`.
fn inspect_apk_sig_block(apk_path: &Path) -> (Vec<String>, Option<Vec<u8>>) {
    let mut schemes = Vec::new();
    let mut cert_der = None;

    let Ok(mut file) = open_regular_apk_file(apk_path) else {
        return (schemes, cert_der);
    };
    let Ok(file_len) = file.metadata().map(|m| m.len()) else {
        return (schemes, cert_der);
    };
    if file_len < 22 {
        return (schemes, cert_der);
    }

    // Search last min(file_len, 65557) bytes for ZIP EOCD signature 0x06054b50.
    let tail_len = file_len.min(65_557) as usize;
    let tail_start = file_len - (tail_len as u64);
    if file.seek(SeekFrom::Start(tail_start)).is_err() {
        return (schemes, cert_der);
    }
    let mut tail = vec![0u8; tail_len];
    if file.read_exact(&mut tail).is_err() {
        return (schemes, cert_der);
    }

    let mut cd_offset: Option<u64> = None;
    for pos in (0..=tail_len.saturating_sub(22)).rev() {
        if read_u32(&tail, pos).ok() == Some(ZIP_EOCD_SIG) {
            let comment_len = usize::from(read_u16(&tail, pos + 20).unwrap_or(u16::MAX));
            if pos
                .checked_add(22)
                .and_then(|v| v.checked_add(comment_len))
                == Some(tail_len)
            {
                if let Ok(off) = read_u32(&tail, pos + 16) {
                    cd_offset = Some(off as u64);
                    break;
                }
            }
        }
    }

    let Some(cd_off) = cd_offset else {
        return (schemes, cert_der);
    };
    if cd_off < 32 || cd_off > file_len {
        return (schemes, cert_der);
    }

    // Read 24-byte footer immediately preceding the Central Directory:
    // [size_of_block: u64][magic: "APK Sig Block 42" (16 bytes)]
    if file.seek(SeekFrom::Start(cd_off - 24)).is_err() {
        return (schemes, cert_der);
    }
    let mut footer = [0u8; 24];
    if file.read_exact(&mut footer).is_err() {
        return (schemes, cert_der);
    }
    if &footer[8..24] != APK_SIG_BLOCK_MAGIC {
        return (schemes, cert_der);
    }

    let block_size_bottom = match read_u64(&footer, 0) {
        Ok(s) if s >= 24 && s.checked_add(8).is_some_and(|total| total <= cd_off) => s,
        _ => return (schemes, cert_der),
    };
    let block_start = cd_off - block_size_bottom - 8;
    // Cap reading at 16 MiB to avoid excessive memory on corrupted files.
    if block_size_bottom > 16 * 1024 * 1024 {
        return (schemes, cert_der);
    }
    let Ok(block_alloc_len) = usize::try_from(block_size_bottom + 8) else {
        return (schemes, cert_der);
    };

    if file.seek(SeekFrom::Start(block_start)).is_err() {
        return (schemes, cert_der);
    }
    let mut block = vec![0u8; block_alloc_len];
    if file.read_exact(&mut block).is_err() {
        return (schemes, cert_der);
    }
    let Ok(block_size_top) = read_u64(&block, 0) else {
        return (schemes, cert_der);
    };
    if block_size_top != block_size_bottom {
        return (schemes, cert_der);
    }

    // Walk length-prefixed (id, value) pairs inside [8 .. block.len() - 24].
    let pairs_end = block.len().saturating_sub(24);
    let mut pos = 8usize;
    while pos.checked_add(12).is_some_and(|end| end <= pairs_end) {
        let Ok(pair_len) = read_u64(&block, pos) else {
            break;
        };
        pos += 8;
        let Ok(pair_len_usize) = usize::try_from(pair_len) else {
            break;
        };
        if pair_len_usize < 4 || pair_len_usize > pairs_end.saturating_sub(pos) {
            break;
        }
        let Ok(id) = read_u32(&block, pos) else {
            break;
        };
        let Some(value_end) = pos.checked_add(pair_len_usize) else {
            break;
        };
        let value = &block[pos + 4..value_end];
        match id {
            APK_SIG_SCHEME_V2_ID => {
                if !schemes.iter().any(|s| s == "v2") {
                    schemes.push("v2".to_string());
                }
                if cert_der.is_none() {
                    cert_der = extract_cert_der_from_v2_block(value);
                }
            }
            APK_SIG_SCHEME_V3_ID | APK_SIG_SCHEME_V31_ID => {
                if !schemes.iter().any(|s| s == "v3") {
                    schemes.push("v3".to_string());
                }
                if cert_der.is_none() {
                    cert_der = extract_cert_der_from_v2_block(value);
                }
            }
            _ => {}
        }
        pos = value_end;
    }

    (schemes, cert_der)
}

fn build_cert_info(
    cert_der: Option<&[u8]>,
    fallback_raw: Option<&[u8]>,
    signature_schemes: Vec<String>,
) -> ApkCertInfo {
    if let Some(der_bytes) = cert_der {
        let sha256_fingerprint = format_colon_hex(&Sha256::digest(der_bytes));
        let sha1_fingerprint = format_colon_hex(&Sha1::digest(der_bytes));
        if let Ok(cert) = Certificate::from_der(der_bytes) {
            return ApkCertInfo {
                subject: cert.tbs_certificate.subject.to_string(),
                issuer: cert.tbs_certificate.issuer.to_string(),
                serial: format_plain_hex(cert.tbs_certificate.serial_number.as_bytes()),
                sha256_fingerprint,
                sha1_fingerprint,
                signature_schemes,
            };
        }
        return ApkCertInfo {
            subject: "Unknown".to_string(),
            issuer: "Unknown".to_string(),
            serial: String::new(),
            sha256_fingerprint,
            sha1_fingerprint,
            signature_schemes,
        };
    }

    let (sha256_fingerprint, sha1_fingerprint) = if let Some(raw) = fallback_raw {
        (
            format_colon_hex(&Sha256::digest(raw)),
            format_colon_hex(&Sha1::digest(raw)),
        )
    } else {
        (String::new(), String::new())
    };

    ApkCertInfo {
        subject: "Unknown".to_string(),
        issuer: "Unknown".to_string(),
        serial: String::new(),
        sha256_fingerprint,
        sha1_fingerprint,
        signature_schemes,
    }
}

/// Inspects an APK archive: parses `AndroidManifest.xml`, resolves `@0x...` app label via
/// `resources.arsc`, enumerates native ABIs, DEX files, components, and extracts unverified
/// structural signature metadata (v1/v2/v3 presence and certificate fingerprints).
/// Note: Signature inspection reports structural certificate metadata only and does not
/// perform full cryptographic APK verification.
pub fn inspect_apk(apk_path: &str) -> Result<ApkInfo, CoreError> {
    let path = Path::new(apk_path);
    let file = open_regular_apk_file(path)?;
    let size = file.metadata().map_err(|e| io_err(e, path))?.len();

    let mut archive = ZipArchive::new(file)
        .map_err(|e| CoreError::Archive(format!("Failed to open APK {}: {e}", path.display())))?;
    if archive.len() > MAX_APK_ZIP_ENTRIES {
        return Err(CoreError::Archive(format!(
            "APK exceeds maximum entry limit ({MAX_APK_ZIP_ENTRIES})"
        )));
    }

    let mut native_abis_set = BTreeSet::new();
    let mut dex_files = Vec::new();
    let mut has_resources_arsc = false;
    let mut v1_sig_entry_name: Option<String> = None;

    for i in 0..archive.len() {
        let entry = archive
            .by_index_raw(i)
            .map_err(|e| CoreError::Archive(format!("ZIP entry error at index {i}: {e}")))?;
        let name_cow = entry.name().map_err(|e| {
            CoreError::Archive(format!("Invalid ZIP entry name at index {i}: {e}"))
        })?;
        let name = name_cow.as_ref();

        if name == "resources.arsc" {
            has_resources_arsc = true;
        }
        if !name.contains('/') && name.starts_with("classes") && name.ends_with(".dex") {
            dex_files.push(name.to_string());
        }
        if let Some(rest) = name.strip_prefix("lib/") {
            if let Some((abi, file_part)) = rest.split_once('/') {
                if !abi.is_empty() && file_part.ends_with(".so") {
                    native_abis_set.insert(abi.to_string());
                }
            }
        }
        if v1_sig_entry_name.is_none() && name.starts_with("META-INF/") {
            let upper = name.to_ascii_uppercase();
            if upper.ends_with(".RSA") || upper.ends_with(".DSA") || upper.ends_with(".EC") {
                v1_sig_entry_name = Some(name.to_string());
            }
        }
    }

    // Sort dex files naturally: classes.dex, classes2.dex, classes3.dex, ...
    dex_files.sort_by(|a, b| {
        let num = |s: &str| -> u32 {
            let mid = s
                .strip_prefix("classes")
                .and_then(|r| r.strip_suffix(".dex"))
                .unwrap_or("");
            if mid.is_empty() {
                1
            } else {
                mid.parse::<u32>().unwrap_or(u32::MAX)
            }
        };
        num(a).cmp(&num(b)).then_with(|| a.cmp(b))
    });

    let manifest_bytes = {
        let mut entry = archive.by_name("AndroidManifest.xml").map_err(|_| {
            CoreError::Archive(format!(
                "AndroidManifest.xml not found in {}",
                path.display()
            ))
        })?;
        security::read_limited(&mut entry, MAX_AXML_BYTES).map_err(|e| match e {
            CoreError::Io(io_err) => CoreError::Archive(format!(
                "Failed to decompress AndroidManifest.xml: {io_err}"
            )),
            other => other,
        })?
    };

    let arsc_bytes = if has_resources_arsc {
        archive
            .by_name("resources.arsc")
            .ok()
            .and_then(|mut e| security::read_limited(&mut e, MAX_ARSC_BYTES).ok())
    } else {
        None
    };

    let v1_bytes = v1_sig_entry_name.as_deref().and_then(|name| {
        archive
            .by_name(name)
            .ok()
            .and_then(|mut e| security::read_limited(&mut e, MAX_V1_CERT_ENTRY_BYTES).ok())
    });

    drop(archive);

    let manifest = decode_axml_to_element(&manifest_bytes)?;
    let package_name = manifest.get_attr(None, "package").unwrap_or("").to_string();
    let version_name = manifest
        .get_android_or_plain_attr("versionName")
        .map(ToString::to_string);
    let version_code = manifest
        .get_android_or_plain_attr("versionCode")
        .and_then(parse_u64_flexible);

    let mut min_sdk = None;
    let mut target_sdk = None;
    let mut permissions = Vec::new();
    let mut app_label = None;
    let mut activities = Vec::new();
    let mut services = Vec::new();
    let mut receivers = Vec::new();
    let mut providers = Vec::new();

    for child in manifest.child_elements() {
        match child.name.as_str() {
            "uses-sdk" => {
                if min_sdk.is_none() {
                    min_sdk = child
                        .get_android_or_plain_attr("minSdkVersion")
                        .and_then(parse_u32_flexible);
                }
                if target_sdk.is_none() {
                    target_sdk = child
                        .get_android_or_plain_attr("targetSdkVersion")
                        .and_then(parse_u32_flexible);
                }
            }
            "uses-permission" | "uses-permission-sdk-23" => {
                if let Some(perm) = child.get_android_or_plain_attr("name") {
                    if !permissions.iter().any(|p| p == perm) {
                        permissions.push(perm.to_string());
                    }
                }
            }
            "application" => {
                if app_label.is_none() {
                    app_label = child
                        .get_android_or_plain_attr("label")
                        .map(ToString::to_string);
                }
                for comp in child.child_elements() {
                    let Some(name) = comp.get_android_or_plain_attr("name") else {
                        continue;
                    };
                    match comp.name.as_str() {
                        "activity" | "activity-alias" => activities.push(name.to_string()),
                        "service" => services.push(name.to_string()),
                        "receiver" => receivers.push(name.to_string()),
                        "provider" => providers.push(name.to_string()),
                        _ => {}
                    }
                }
            }
            _ => {}
        }
    }

    // Resolve `@0x...` app label from `resources.arsc` if present.
    if let (Some(ref label_val), Some(ref arsc)) = (&app_label, &arsc_bytes) {
        if let Some(hex) = label_val
            .strip_prefix("@0x")
            .or_else(|| label_val.strip_prefix("@0X"))
        {
            if let Ok(res_id) = u32::from_str_radix(hex, 16) {
                if let Ok(Some(s)) = resolve_arsc_string_by_id(arsc, res_id) {
                    app_label = Some(s);
                }
            }
        }
    }

    // Inspect APK signatures (v1 + v2/v3).
    let mut signature_schemes = Vec::new();
    let mut cert_der: Option<Vec<u8>> = None;
    let mut fallback_raw: Option<Vec<u8>> = None;

    if let Some(raw_v1) = v1_bytes {
        signature_schemes.push("v1".to_string());
        cert_der = extract_cert_der_from_pkcs7(&raw_v1);
        fallback_raw = Some(raw_v1);
    }

    let (v2_v3_schemes, v2_cert) = inspect_apk_sig_block(path);
    for s in v2_v3_schemes {
        if !signature_schemes.contains(&s) {
            signature_schemes.push(s);
        }
    }
    if cert_der.is_none() {
        cert_der = v2_cert;
    }

    let signature = if signature_schemes.is_empty() {
        None
    } else {
        Some(build_cert_info(
            cert_der.as_deref(),
            fallback_raw.as_deref(),
            signature_schemes,
        ))
    };

    Ok(ApkInfo {
        path: apk_path.to_string(),
        package_name,
        app_label,
        version_name,
        version_code,
        min_sdk,
        target_sdk,
        permissions,
        activities,
        services,
        receivers,
        providers,
        native_abis: native_abis_set.into_iter().collect(),
        dex_files,
        has_resources_arsc,
        size,
        signature,
    })
}

// --- 3. APK Metadata Editor / Cloner ---

/// Edits `AndroidManifest.xml` metadata (package, label, versionName, versionCode, debuggable),
/// recompiles binary AXML, and writes to `req.output_path` (or in-place `req.apk_path`).
pub fn edit_apk_metadata(req: &ApkEditMetaRequest) -> Result<ApkSignResult, CoreError> {
    let src_path = Path::new(&req.apk_path);
    let manifest_bytes = read_zip_entry_limited(src_path, "AndroidManifest.xml", MAX_AXML_BYTES)?;
    let mut manifest = decode_axml_to_element(&manifest_bytes)?;

    manifest.ensure_namespace("android", ANDROID_NS_URI);

    if let Some(ref new_pkg) = req.new_package_name {
        manifest.set_attr(None, "package", new_pkg.clone());
    }
    if let Some(ref new_vn) = req.new_version_name {
        manifest.set_attr(Some("android"), "versionName", new_vn.clone());
    }
    if let Some(new_vc) = req.new_version_code {
        manifest.set_attr(Some("android"), "versionCode", new_vc.to_string());
    }

    if req.new_app_label.is_some() || req.debuggable.is_some() {
        if manifest.find_child_mut("application").is_none() {
            manifest.children.push(XmlChild::Element(XmlElement {
                prefix: None,
                name: "application".to_string(),
                namespaces: Vec::new(),
                attributes: Vec::new(),
                children: Vec::new(),
            }));
        }
        if let Some(app_el) = manifest.find_child_mut("application") {
            if let Some(ref new_label) = req.new_app_label {
                app_el.set_attr(Some("android"), "label", new_label.clone());
            }
            if let Some(dbg) = req.debuggable {
                app_el.set_attr(
                    Some("android"),
                    "debuggable",
                    if dbg { "true" } else { "false" }.to_string(),
                );
            }
        }
    }

    let compiled_manifest = encode_axml_element(&manifest);
    let dst_str = req.output_path.as_deref().unwrap_or(&req.apk_path);
    let dst_path = Path::new(dst_str);

    rewrite_apk_zip(
        src_path,
        dst_path,
        &[("AndroidManifest.xml", &compiled_manifest, None)],
    )?;

    Ok(ApkSignResult {
        output_path: dst_str.to_string(),
        aligned: false,
        v1_signed: false,
        v2_signed: false,
        cert_sha256: String::new(),
    })
}

// --- 4. `resources.arsc` (`RES_TABLE_TYPE`) String Pool Parser & Editor ---

struct ParsedArsc {
    pool_offset: usize,
    pool_end: usize,
    global_pool: ResStringPool,
    entries: Vec<ArscStringEntry>,
    id_lookup: HashMap<u32, Vec<(String, String)>>,
}

fn decode_locale_code(bytes: [u8; 2], base: u8) -> String {
    if bytes == [0, 0] {
        return String::new();
    }
    if (bytes[0] & 0x80) == 0 {
        let mut s = String::with_capacity(2);
        for b in bytes {
            if b.is_ascii_alphanumeric() {
                s.push(b as char);
            }
        }
        s
    } else {
        // BCP-47 3-character packed format (Android ResTable_config::unpackLanguageOrRegion).
        let first = base + (bytes[1] & 0x1f);
        let second = base + (((bytes[1] & 0xe0) >> 5) | ((bytes[0] & 0x03) << 3));
        let third = base + ((bytes[0] & 0x7c) >> 2);
        let mut s = String::with_capacity(3);
        for b in [first, second, third] {
            if b.is_ascii_alphanumeric() {
                s.push(b as char);
            }
        }
        s
    }
}

fn decode_config_locale(chunk: &[u8], header_size: usize) -> String {
    // ResTable_config starts at byte 20 in RES_TABLE_TYPE_TYPE.
    // config.size: 20..24, mcc/mnc: 24..28, language: 28..30, country: 30..32.
    if header_size < 32 || chunk.len() < 32 {
        return "default".to_string();
    }
    let lang = decode_locale_code([chunk[28], chunk[29]], b'a');
    let country = decode_locale_code([chunk[30], chunk[31]], b'0');
    match (lang.is_empty(), country.is_empty()) {
        (true, true) => "default".to_string(),
        (false, true) => lang,
        (true, false) => country,
        (false, false) => format!("{lang}-{country}"),
    }
}

fn parse_arsc(data: &[u8]) -> Result<ParsedArsc, CoreError> {
    if data.len() < 12 {
        return Err(CoreError::InvalidInput(
            "resources.arsc is too short (fewer than 12 bytes)".to_string(),
        ));
    }
    let root_type = read_u16(data, 0)?;
    if root_type != RES_TABLE_TYPE {
        return Err(CoreError::InvalidInput(format!(
            "Invalid resources.arsc header: expected 0x0002, got 0x{root_type:04x}"
        )));
    }
    let root_header_size = usize::from(read_u16(data, 2)?);
    let root_size = usize::try_from(read_u32(data, 4)?)
        .map_err(|_| CoreError::InvalidInput("resources.arsc root_size exceeds usize".to_string()))?
        .min(data.len());
    if root_header_size < 12 || root_header_size > root_size {
        return Err(CoreError::InvalidInput(format!(
            "Invalid resources.arsc header_size: {root_header_size}"
        )));
    }

    let mut pool_offset = None;
    let mut pool_end = None;
    let mut global_pool: Option<ResStringPool> = None;
    let mut entries = Vec::new();
    let mut id_lookup: HashMap<u32, Vec<(String, String)>> = HashMap::new();

    let mut offset = root_header_size;
    while offset.checked_add(8).is_some_and(|end| end <= root_size) {
        let chunk_type = read_u16(data, offset)?;
        let chunk_size = usize::try_from(read_u32(data, offset + 4)?)
            .map_err(|_| CoreError::InvalidInput("ARSC chunk_size exceeds usize".to_string()))?;
        let Some(chunk_end) = offset.checked_add(chunk_size) else {
            break;
        };
        if chunk_size < 8 || chunk_end > root_size {
            break;
        }
        let chunk = &data[offset..chunk_end];

        match chunk_type {
            RES_STRING_POOL_TYPE if global_pool.is_none() => {
                global_pool = Some(ResStringPool::parse(chunk)?);
                pool_offset = Some(offset);
                pool_end = Some(chunk_end);
            }
            RES_TABLE_PACKAGE_TYPE => {
                if let Some(ref gpool) = global_pool {
                    parse_arsc_package(chunk, gpool, &mut entries, &mut id_lookup)?;
                }
            }
            _ => {}
        }

        offset = chunk_end;
    }

    let global_pool = global_pool.ok_or_else(|| {
        CoreError::InvalidInput(
            "resources.arsc does not contain a global string pool".to_string(),
        )
    })?;
    let pool_offset = pool_offset.unwrap_or(root_header_size);
    let pool_end = pool_end.unwrap_or(root_header_size);

    // Fallback: if package/type tables produced no string entries, list the global string pool.
    if entries.is_empty() {
        for (idx, val) in global_pool.strings.iter().enumerate() {
            entries.push(ArscStringEntry {
                resource_id: format!("pool:{idx}"),
                type_name: "string".to_string(),
                key: format!("str_{idx}"),
                locale: "default".to_string(),
                value: val.clone(),
                pool_index: idx,
            });
        }
    }

    Ok(ParsedArsc {
        pool_offset,
        pool_end,
        global_pool,
        entries,
        id_lookup,
    })
}

fn parse_arsc_package(
    pkg_chunk: &[u8],
    global_pool: &ResStringPool,
    entries: &mut Vec<ArscStringEntry>,
    id_lookup: &mut HashMap<u32, Vec<(String, String)>>,
) -> Result<(), CoreError> {
    if pkg_chunk.len() < 284 {
        return Ok(());
    }
    let pkg_header_size = usize::from(read_u16(pkg_chunk, 2)?);
    let pkg_size = usize::try_from(read_u32(pkg_chunk, 4)?)
        .map_err(|_| CoreError::InvalidInput("ARSC pkg_size exceeds usize".to_string()))?
        .min(pkg_chunk.len());
    let pkg_id = read_u32(pkg_chunk, 8)? & 0xff;
    let type_strings_off = usize::try_from(read_u32(pkg_chunk, 268)?)
        .map_err(|_| CoreError::InvalidInput("ARSC type_strings_off exceeds usize".to_string()))?;
    let key_strings_off = usize::try_from(read_u32(pkg_chunk, 276)?)
        .map_err(|_| CoreError::InvalidInput("ARSC key_strings_off exceeds usize".to_string()))?;
    let type_id_offset = if pkg_header_size >= 288 && pkg_chunk.len() >= 288 {
        usize::try_from(read_u32(pkg_chunk, 284)?)
            .map_err(|_| CoreError::InvalidInput("ARSC type_id_offset exceeds usize".to_string()))?
    } else {
        0
    };

    let type_pool = if type_strings_off > 0
        && type_strings_off
            .checked_add(28)
            .is_some_and(|end| end <= pkg_size)
    {
        let sz = usize::try_from(read_u32(pkg_chunk, type_strings_off + 4)?).unwrap_or(0);
        if sz >= 28
            && type_strings_off
                .checked_add(sz)
                .is_some_and(|end| end <= pkg_size)
        {
            ResStringPool::parse(&pkg_chunk[type_strings_off..type_strings_off + sz]).ok()
        } else {
            None
        }
    } else {
        None
    };

    let key_pool = if key_strings_off > 0
        && key_strings_off
            .checked_add(28)
            .is_some_and(|end| end <= pkg_size)
    {
        let sz = usize::try_from(read_u32(pkg_chunk, key_strings_off + 4)?).unwrap_or(0);
        if sz >= 28
            && key_strings_off
                .checked_add(sz)
                .is_some_and(|end| end <= pkg_size)
        {
            ResStringPool::parse(&pkg_chunk[key_strings_off..key_strings_off + sz]).ok()
        } else {
            None
        }
    } else {
        None
    };

    let mut offset = pkg_header_size;
    while offset.checked_add(8).is_some_and(|end| end <= pkg_size) {
        let sub_type = read_u16(pkg_chunk, offset)?;
        let sub_header_size = usize::from(read_u16(pkg_chunk, offset + 2)?);
        let sub_size = usize::try_from(read_u32(pkg_chunk, offset + 4)?)
            .map_err(|_| CoreError::InvalidInput("ARSC sub_size exceeds usize".to_string()))?;
        let Some(sub_end) = offset.checked_add(sub_size) else {
            break;
        };
        if sub_size < 8 || sub_end > pkg_size {
            break;
        }
        let sub = &pkg_chunk[offset..sub_end];

        match sub_type {
            RES_TABLE_TYPE_SPEC_TYPE | RES_STRING_POOL_TYPE => {}
            RES_TABLE_TYPE_TYPE if sub_header_size >= 20 && sub_header_size <= sub.len() => {
                let type_id = sub[8] as u32;
                let type_flags = sub[9];
                let entry_count = usize::try_from(read_u32(sub, 12)?).unwrap_or(0);
                let entries_start = usize::try_from(read_u32(sub, 16)?).unwrap_or(sub.len());
                let locale = decode_config_locale(sub, sub_header_size);

                let type_name = type_pool
                    .as_ref()
                    .and_then(|tp| {
                        let idx = (type_id as usize)
                            .checked_sub(1)?
                            .checked_add(type_id_offset)?;
                        tp.strings.get(idx).cloned()
                    })
                    .unwrap_or_else(|| format!("type_{type_id:02x}"));

                let is_sparse = (type_flags & TYPE_FLAG_SPARSE) != 0;
                let is_offset16 = (type_flags & TYPE_FLAG_OFFSET16) != 0;

                for i in 0..entry_count {
                    let (entry_id, rel_offset) = if is_sparse {
                        let Some(off_pos) = i
                            .checked_mul(4)
                            .and_then(|d| sub_header_size.checked_add(d))
                        else {
                            break;
                        };
                        if off_pos.checked_add(4).is_none_or(|end| end > sub.len()) {
                            break;
                        }
                        let idx = read_u16(sub, off_pos)? as u32;
                        let off16 = read_u16(sub, off_pos + 2)? as u32;
                        (idx, off16.saturating_mul(4))
                    } else if is_offset16 {
                        let Some(off_pos) = i
                            .checked_mul(2)
                            .and_then(|d| sub_header_size.checked_add(d))
                        else {
                            break;
                        };
                        if off_pos.checked_add(2).is_none_or(|end| end > sub.len()) {
                            break;
                        }
                        let off16 = read_u16(sub, off_pos)?;
                        if off16 == 0xffff {
                            continue;
                        }
                        (i as u32, (off16 as u32).saturating_mul(4))
                    } else {
                        let Some(off_pos) = i
                            .checked_mul(4)
                            .and_then(|d| sub_header_size.checked_add(d))
                        else {
                            break;
                        };
                        if off_pos.checked_add(4).is_none_or(|end| end > sub.len()) {
                            break;
                        }
                        let off32 = read_u32(sub, off_pos)?;
                        if off32 == NO_ENTRY {
                            continue;
                        }
                        (i as u32, off32)
                    };

                    let Ok(rel_usize) = usize::try_from(rel_offset) else {
                        continue;
                    };
                    let entry_pos = match entries_start.checked_add(rel_usize) {
                        Some(p) if p.checked_add(8).is_some_and(|end| end <= sub.len()) => p,
                        _ => continue,
                    };

                    let e_size_or_key = read_u16(sub, entry_pos)?;
                    let e_flags = read_u16(sub, entry_pos + 2)?;

                    let (key_idx, data_type, data_val) = if (e_flags & FLAG_COMPACT) != 0 {
                        let dtype = ((e_flags >> 8) & 0xff) as u8;
                        let dval = read_u32(sub, entry_pos + 4)?;
                        (usize::from(e_size_or_key), dtype, dval)
                    } else {
                        if (e_flags & FLAG_COMPLEX) != 0 {
                            continue;
                        }
                        let Ok(key) = usize::try_from(read_u32(sub, entry_pos + 4)?) else {
                            continue;
                        };
                        let Some(val_pos) = entry_pos.checked_add(usize::from(e_size_or_key))
                        else {
                            continue;
                        };
                        if val_pos.checked_add(8).is_none_or(|end| end > sub.len()) {
                            continue;
                        }
                        let dtype = sub[val_pos + 3];
                        let dval = read_u32(sub, val_pos + 4)?;
                        (key, dtype, dval)
                    };

                    if data_type == TYPE_STRING {
                        let Ok(pool_index) = usize::try_from(data_val) else {
                            continue;
                        };
                        if let Some(val_str) = global_pool.strings.get(pool_index) {
                            let res_id_num =
                                (pkg_id << 24) | ((type_id & 0xff) << 16) | (entry_id & 0xffff);
                            let key_name = key_pool
                                .as_ref()
                                .and_then(|kp| kp.strings.get(key_idx).cloned())
                                .unwrap_or_else(|| format!("res_{entry_id:04x}"));

                            id_lookup
                                .entry(res_id_num)
                                .or_default()
                                .push((locale.clone(), val_str.clone()));

                            entries.push(ArscStringEntry {
                                resource_id: format!("0x{res_id_num:08x}"),
                                type_name: type_name.clone(),
                                key: key_name,
                                locale: locale.clone(),
                                value: val_str.clone(),
                                pool_index,
                            });
                        }
                    }
                }
            }
            _ => {}
        }

        offset = sub_end;
    }

    Ok(())
}

fn resolve_arsc_string_by_id(arsc_bytes: &[u8], res_id: u32) -> Result<Option<String>, CoreError> {
    let parsed = parse_arsc(arsc_bytes)?;
    let Some(candidates) = parsed.id_lookup.get(&res_id) else {
        return Ok(None);
    };
    if let Some((_, val)) = candidates.iter().find(|(loc, _)| loc == "default") {
        return Ok(Some(val.clone()));
    }
    Ok(candidates.first().map(|(_, val)| val.clone()))
}

fn locale_matches(entry_locale: &str, filter: &str) -> bool {
    let f = filter.trim();
    if f.is_empty() {
        return true;
    }
    if f.eq_ignore_ascii_case("default") {
        return entry_locale.eq_ignore_ascii_case("default") || entry_locale.is_empty();
    }
    let e_lower = entry_locale.to_ascii_lowercase();
    let f_lower = f.to_ascii_lowercase();
    e_lower == f_lower
        || e_lower.starts_with(&format!("{f_lower}-"))
        || e_lower.starts_with(&format!("{f_lower}_"))
}

/// Lists strings in an APK's `resources.arsc`, optionally filtering by `locale_filter` and `query`.
pub fn list_arsc_strings(
    apk_path: &str,
    locale_filter: Option<&str>,
    query: Option<&str>,
) -> Result<Vec<ArscStringEntry>, CoreError> {
    let arsc_bytes = read_zip_entry_limited(Path::new(apk_path), "resources.arsc", MAX_ARSC_BYTES)?;
    let parsed = parse_arsc(&arsc_bytes)?;

    let q_lower = query
        .map(str::trim)
        .filter(|q| !q.is_empty())
        .map(str::to_ascii_lowercase);

    let filtered = parsed
        .entries
        .into_iter()
        .filter(|entry| {
            if let Some(lf) = locale_filter {
                if !locale_matches(&entry.locale, lf) {
                    return false;
                }
            }
            if let Some(ref q) = q_lower {
                let matched = entry.value.to_ascii_lowercase().contains(q)
                    || entry.key.to_ascii_lowercase().contains(q)
                    || entry.resource_id.to_ascii_lowercase().contains(q)
                    || entry.type_name.to_ascii_lowercase().contains(q);
                if !matched {
                    return false;
                }
            }
            true
        })
        .collect();

    Ok(filtered)
}

/// Updates strings in the global string pool of `resources.arsc` by `pool_index`,
/// updates the `RES_TABLE_TYPE` chunk size header accurately, and writes `resources.arsc`
/// back into the APK with `CompressionMethod::Stored`.
pub fn update_arsc_strings(
    apk_path: &str,
    updates: &[ArscUpdateItem],
    _auto_sign: bool,
) -> Result<ApkSignResult, CoreError> {
    let path = Path::new(apk_path);
    let arsc_bytes = read_zip_entry_limited(path, "resources.arsc", MAX_ARSC_BYTES)?;
    let mut parsed = parse_arsc(&arsc_bytes)?;

    let pool_len = parsed.global_pool.strings.len();
    for item in updates {
        let slot = parsed
            .global_pool
            .strings
            .get_mut(item.pool_index)
            .ok_or_else(|| {
                CoreError::InvalidInput(format!(
                    "ARSC pool_index {} out of bounds (pool size {pool_len})",
                    item.pool_index,
                ))
            })?;
        *slot = item.new_value.clone();
    }

    let prefer_utf8 = (parsed.global_pool.flags & UTF8_FLAG) != 0;
    let new_pool_bytes = parsed.global_pool.encode(prefer_utf8);

    let prefix = &arsc_bytes[..parsed.pool_offset];
    let suffix = &arsc_bytes[parsed.pool_end..];
    let new_total_size = prefix.len() + new_pool_bytes.len() + suffix.len();

    let mut rebuilt_arsc = Vec::with_capacity(new_total_size);
    rebuilt_arsc.extend_from_slice(prefix);
    rebuilt_arsc.extend_from_slice(&new_pool_bytes);
    rebuilt_arsc.extend_from_slice(suffix);

    // Update root RES_TABLE_TYPE chunk_size header (bytes 4..8).
    let total_u32 = u32::try_from(rebuilt_arsc.len()).map_err(|_| {
        CoreError::InvalidInput("Rebuilt resources.arsc exceeds 4 GiB limit".to_string())
    })?;
    rebuilt_arsc[4..8].copy_from_slice(&total_u32.to_le_bytes());

    rewrite_apk_zip(
        path,
        path,
        &[(
            "resources.arsc",
            &rebuilt_arsc,
            Some(CompressionMethod::Stored),
        )],
    )?;

    Ok(ApkSignResult {
        output_path: apk_path.to_string(),
        aligned: false,
        v1_signed: false,
        v2_signed: false,
        cert_sha256: String::new(),
    })
}
