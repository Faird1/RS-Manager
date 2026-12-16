use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Write as _;
use std::fs::{self, File, OpenOptions};
use std::io::{Cursor, ErrorKind, Read, Write};
use std::path::{Path, PathBuf};

use regex::Regex;
use sha1::{Digest, Sha1};
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, ZipArchive, ZipWriter};

use crate::error::CoreError;
use crate::models::{DexClassSummary, DexStringHit, OpStats};
use crate::security;

const DEX_HEADER_SIZE: usize = 112;
const ENDIAN_CONSTANT: u32 = 0x1234_5678;
const REVERSE_ENDIAN_CONSTANT: u32 = 0x7856_3412;
const NO_INDEX: u32 = 0xFFFF_FFFF;
const MAX_STRING_HITS: usize = 1000;
const ADLER32_MOD: u32 = 65_521;
const MAX_DEX_FILE_BYTES: usize = 128 * 1024 * 1024;
const MAX_APK_CONTAINER_BYTES: usize = 512 * 1024 * 1024;
const MAX_APK_ZIP_ENTRIES: usize = 100_000;
const MAX_PREALLOC_ITEMS: usize = 4096;
const TEMP_WRITE_ATTEMPTS: usize = 16;

/// Parsed 112-byte DEX header (`dex\n035\0` .. `dex\n041\0`).
#[derive(Debug, Clone)]
struct DexHeader {
    #[allow(dead_code)]
    version: u32,
    #[allow(dead_code)]
    checksum: u32,
    #[allow(dead_code)]
    signature: [u8; 20],
    #[allow(dead_code)]
    file_size: u32,
    string_ids_size: u32,
    string_ids_off: u32,
    type_ids_size: u32,
    type_ids_off: u32,
    proto_ids_size: u32,
    proto_ids_off: u32,
    field_ids_size: u32,
    field_ids_off: u32,
    method_ids_size: u32,
    method_ids_off: u32,
    class_defs_size: u32,
    class_defs_off: u32,
    data_size: u32,
    data_off: u32,
}

#[derive(Debug, Clone, Copy)]
struct ClassDefItem {
    class_idx: u32,
    access_flags: u32,
    superclass_idx: u32,
    interfaces_off: u32,
    source_file_idx: u32,
    class_data_off: u32,
}

#[derive(Debug, Clone, Copy)]
struct EncodedField {
    field_idx: u32,
    access_flags: u32,
}

#[derive(Debug, Clone, Copy)]
struct EncodedMethod {
    method_idx: u32,
    access_flags: u32,
    code_off: u32,
}

#[derive(Debug, Clone, Default)]
struct ClassDataItem {
    static_fields: Vec<EncodedField>,
    instance_fields: Vec<EncodedField>,
    direct_methods: Vec<EncodedMethod>,
    virtual_methods: Vec<EncodedMethod>,
}

#[derive(Debug, Clone)]
struct CodeItem {
    registers_size: u16,
    #[allow(dead_code)]
    ins_size: u16,
    #[allow(dead_code)]
    outs_size: u16,
    insns: Vec<u16>,
}

struct DexFile<'a> {
    data: &'a [u8],
    header: DexHeader,
}

impl<'a> DexFile<'a> {
    fn parse(data: &'a [u8]) -> Result<Self, CoreError> {
        if data.len() < DEX_HEADER_SIZE {
            return Err(CoreError::InvalidInput(format!(
                "DEX buffer too small: {} bytes (minimum {DEX_HEADER_SIZE})",
                data.len()
            )));
        }

        if &data[0..4] != b"dex\n" || data[7] != 0 {
            return Err(CoreError::InvalidInput(
                "Invalid DEX magic header (expected dex\\n035\\0..dex\\n041\\0)".to_string(),
            ));
        }

        let ver_str = std::str::from_utf8(&data[4..7]).map_err(|_| {
            CoreError::InvalidInput("Invalid non-UTF8 DEX version digits".to_string())
        })?;
        let version: u32 = ver_str.parse().map_err(|_| {
            CoreError::InvalidInput(format!("Invalid DEX version '{ver_str}'"))
        })?;
        if !(35..=41).contains(&version) {
            return Err(CoreError::Unsupported(format!(
                "Unsupported DEX version {version:03} (supported: 035..041)"
            )));
        }

        let endian_tag = read_u32(data, 40)?;
        if endian_tag == REVERSE_ENDIAN_CONSTANT {
            return Err(CoreError::Unsupported(
                "Big-endian DEX files are not supported".to_string(),
            ));
        }
        if endian_tag != ENDIAN_CONSTANT {
            return Err(CoreError::InvalidInput(format!(
                "Invalid DEX endian tag: 0x{endian_tag:08x}"
            )));
        }

        let header_size = read_u32(data, 36)? as usize;
        if header_size < DEX_HEADER_SIZE {
            return Err(CoreError::InvalidInput(format!(
                "Invalid DEX header_size: {header_size}"
            )));
        }

        let mut signature = [0u8; 20];
        signature.copy_from_slice(&data[12..32]);

        let header = DexHeader {
            version,
            checksum: read_u32(data, 8)?,
            signature,
            file_size: read_u32(data, 32)?,
            string_ids_size: read_u32(data, 56)?,
            string_ids_off: read_u32(data, 60)?,
            type_ids_size: read_u32(data, 64)?,
            type_ids_off: read_u32(data, 68)?,
            proto_ids_size: read_u32(data, 72)?,
            proto_ids_off: read_u32(data, 76)?,
            field_ids_size: read_u32(data, 80)?,
            field_ids_off: read_u32(data, 84)?,
            method_ids_size: read_u32(data, 88)?,
            method_ids_off: read_u32(data, 92)?,
            class_defs_size: read_u32(data, 96)?,
            class_defs_off: read_u32(data, 100)?,
            data_size: read_u32(data, 104)?,
            data_off: read_u32(data, 108)?,
        };

        validate_dex_section(
            data.len(),
            header.string_ids_size,
            header.string_ids_off,
            4,
            "string_ids",
        )?;
        validate_dex_section(
            data.len(),
            header.type_ids_size,
            header.type_ids_off,
            4,
            "type_ids",
        )?;
        validate_dex_section(
            data.len(),
            header.proto_ids_size,
            header.proto_ids_off,
            12,
            "proto_ids",
        )?;
        validate_dex_section(
            data.len(),
            header.field_ids_size,
            header.field_ids_off,
            8,
            "field_ids",
        )?;
        validate_dex_section(
            data.len(),
            header.method_ids_size,
            header.method_ids_off,
            8,
            "method_ids",
        )?;
        validate_dex_section(
            data.len(),
            header.class_defs_size,
            header.class_defs_off,
            32,
            "class_defs",
        )?;

        Ok(Self { data, header })
    }

    fn string_data_offset(&self, idx: u32) -> Result<usize, CoreError> {
        if idx >= self.header.string_ids_size {
            return Err(CoreError::InvalidInput(format!(
                "string_idx {idx} out of range (size {})",
                self.header.string_ids_size
            )));
        }
        let table_off = usize::try_from(self.header.string_ids_off)
            .map_err(|_| CoreError::InvalidInput("string_ids_off exceeds usize".to_string()))?;
        let idx_usize = usize::try_from(idx)
            .map_err(|_| CoreError::InvalidInput("string_idx exceeds usize".to_string()))?;
        let delta = idx_usize
            .checked_mul(4)
            .ok_or_else(|| CoreError::InvalidInput("string_ids offset overflow".to_string()))?;
        let off = table_off
            .checked_add(delta)
            .ok_or_else(|| CoreError::InvalidInput("string_ids offset overflow".to_string()))?;
        usize::try_from(read_u32(self.data, off)?)
            .map_err(|_| CoreError::InvalidInput("string_data_off exceeds usize".to_string()))
    }

    fn get_string(&self, idx: u32) -> Result<String, CoreError> {
        let data_off = self.string_data_offset(idx)?;
        let (_utf16_len, consumed) = read_uleb128(self.data, data_off)?;
        let str_start = data_off
            .checked_add(consumed)
            .ok_or_else(|| CoreError::InvalidInput("string_data offset overflow".to_string()))?;
        if str_start > self.data.len() {
            return Err(CoreError::InvalidInput(format!(
                "string_data_off 0x{data_off:x} exceeds DEX size"
            )));
        }
        Ok(decode_mutf8(&self.data[str_start..]))
    }

    fn get_type_descriptor(&self, type_idx: u32) -> Result<String, CoreError> {
        if type_idx >= self.header.type_ids_size {
            return Err(CoreError::InvalidInput(format!(
                "type_idx {type_idx} out of range (size {})",
                self.header.type_ids_size
            )));
        }
        let table_off = usize::try_from(self.header.type_ids_off)
            .map_err(|_| CoreError::InvalidInput("type_ids_off exceeds usize".to_string()))?;
        let idx_usize = usize::try_from(type_idx)
            .map_err(|_| CoreError::InvalidInput("type_idx exceeds usize".to_string()))?;
        let delta = idx_usize
            .checked_mul(4)
            .ok_or_else(|| CoreError::InvalidInput("type_ids offset overflow".to_string()))?;
        let off = table_off
            .checked_add(delta)
            .ok_or_else(|| CoreError::InvalidInput("type_ids offset overflow".to_string()))?;
        let descriptor_idx = read_u32(self.data, off)?;
        self.get_string(descriptor_idx)
    }

    fn get_type_list(&self, list_off: u32) -> Result<Vec<String>, CoreError> {
        if list_off == 0 {
            return Ok(Vec::new());
        }
        let base = usize::try_from(list_off)
            .map_err(|_| CoreError::InvalidInput("type_list offset exceeds usize".to_string()))?;
        let count = usize::try_from(read_u32(self.data, base)?)
            .map_err(|_| CoreError::InvalidInput("type_list size exceeds usize".to_string()))?;
        let items_start = base
            .checked_add(4)
            .ok_or_else(|| CoreError::InvalidInput("type_list offset overflow".to_string()))?;
        let items_bytes = count
            .checked_mul(2)
            .ok_or_else(|| CoreError::InvalidInput("type_list size overflow".to_string()))?;
        let items_end = items_start
            .checked_add(items_bytes)
            .ok_or_else(|| CoreError::InvalidInput("type_list range overflow".to_string()))?;
        if items_end > self.data.len() {
            return Err(CoreError::InvalidInput(format!(
                "type_list at 0x{list_off:x} exceeds DEX size ({items_end} > {})",
                self.data.len()
            )));
        }
        let mut out = Vec::with_capacity(count.min(MAX_PREALLOC_ITEMS));
        for i in 0..count {
            let item_off = items_start + i * 2;
            let type_idx = u32::from(read_u16(self.data, item_off)?);
            out.push(self.get_type_descriptor(type_idx)?);
        }
        Ok(out)
    }

    fn format_proto(&self, proto_idx: u32) -> Result<String, CoreError> {
        if proto_idx >= self.header.proto_ids_size {
            return Err(CoreError::InvalidInput(format!(
                "proto_idx {proto_idx} out of range (size {})",
                self.header.proto_ids_size
            )));
        }
        let table_off = usize::try_from(self.header.proto_ids_off)
            .map_err(|_| CoreError::InvalidInput("proto_ids_off exceeds usize".to_string()))?;
        let idx_usize = usize::try_from(proto_idx)
            .map_err(|_| CoreError::InvalidInput("proto_idx exceeds usize".to_string()))?;
        let delta = idx_usize
            .checked_mul(12)
            .ok_or_else(|| CoreError::InvalidInput("proto_ids offset overflow".to_string()))?;
        let off = table_off
            .checked_add(delta)
            .ok_or_else(|| CoreError::InvalidInput("proto_ids offset overflow".to_string()))?;
        let ret_off = off
            .checked_add(4)
            .ok_or_else(|| CoreError::InvalidInput("proto_ids offset overflow".to_string()))?;
        let params_off_pos = off
            .checked_add(8)
            .ok_or_else(|| CoreError::InvalidInput("proto_ids offset overflow".to_string()))?;
        let return_type_idx = read_u32(self.data, ret_off)?;
        let parameters_off = read_u32(self.data, params_off_pos)?;

        let params = self.get_type_list(parameters_off)?;
        let ret = self.get_type_descriptor(return_type_idx)?;

        let mut out = String::from("(");
        for p in params {
            out.push_str(&p);
        }
        out.push(')');
        out.push_str(&ret);
        Ok(out)
    }

    fn get_field_parts(&self, field_idx: u32) -> Result<(String, String, String), CoreError> {
        if field_idx >= self.header.field_ids_size {
            return Err(CoreError::InvalidInput(format!(
                "field_idx {field_idx} out of range (size {})",
                self.header.field_ids_size
            )));
        }
        let table_off = usize::try_from(self.header.field_ids_off)
            .map_err(|_| CoreError::InvalidInput("field_ids_off exceeds usize".to_string()))?;
        let idx_usize = usize::try_from(field_idx)
            .map_err(|_| CoreError::InvalidInput("field_idx exceeds usize".to_string()))?;
        let delta = idx_usize
            .checked_mul(8)
            .ok_or_else(|| CoreError::InvalidInput("field_ids offset overflow".to_string()))?;
        let off = table_off
            .checked_add(delta)
            .ok_or_else(|| CoreError::InvalidInput("field_ids offset overflow".to_string()))?;
        let class_idx = u32::from(read_u16(self.data, off)?);
        let type_idx = u32::from(read_u16(
            self.data,
            off.checked_add(2)
                .ok_or_else(|| CoreError::InvalidInput("field_ids offset overflow".to_string()))?,
        )?);
        let name_idx = read_u32(
            self.data,
            off.checked_add(4)
                .ok_or_else(|| CoreError::InvalidInput("field_ids offset overflow".to_string()))?,
        )?;

        let class_desc = self.get_type_descriptor(class_idx)?;
        let field_type = self.get_type_descriptor(type_idx)?;
        let field_name = self.get_string(name_idx)?;
        Ok((class_desc, field_name, field_type))
    }

    fn format_field_ref(&self, field_idx: u32) -> String {
        match self.get_field_parts(field_idx) {
            Ok((class_desc, name, ty)) => format!("{class_desc}->{name}:{ty}"),
            Err(_) => format!("field@0x{field_idx:x}"),
        }
    }

    fn get_method_parts(&self, method_idx: u32) -> Result<(String, String, String), CoreError> {
        if method_idx >= self.header.method_ids_size {
            return Err(CoreError::InvalidInput(format!(
                "method_idx {method_idx} out of range (size {})",
                self.header.method_ids_size
            )));
        }
        let table_off = usize::try_from(self.header.method_ids_off)
            .map_err(|_| CoreError::InvalidInput("method_ids_off exceeds usize".to_string()))?;
        let idx_usize = usize::try_from(method_idx)
            .map_err(|_| CoreError::InvalidInput("method_idx exceeds usize".to_string()))?;
        let delta = idx_usize
            .checked_mul(8)
            .ok_or_else(|| CoreError::InvalidInput("method_ids offset overflow".to_string()))?;
        let off = table_off
            .checked_add(delta)
            .ok_or_else(|| CoreError::InvalidInput("method_ids offset overflow".to_string()))?;
        let class_idx = u32::from(read_u16(self.data, off)?);
        let proto_idx = u32::from(read_u16(
            self.data,
            off.checked_add(2)
                .ok_or_else(|| CoreError::InvalidInput("method_ids offset overflow".to_string()))?,
        )?);
        let name_idx = read_u32(
            self.data,
            off.checked_add(4)
                .ok_or_else(|| CoreError::InvalidInput("method_ids offset overflow".to_string()))?,
        )?;

        let class_desc = self.get_type_descriptor(class_idx)?;
        let method_name = self.get_string(name_idx)?;
        let proto = self.format_proto(proto_idx)?;
        Ok((class_desc, method_name, proto))
    }

    fn format_method_ref(&self, method_idx: u32) -> String {
        match self.get_method_parts(method_idx) {
            Ok((class_desc, name, proto)) => format!("{class_desc}->{name}{proto}"),
            Err(_) => format!("method@0x{method_idx:x}"),
        }
    }

    fn get_class_def(&self, idx: u32) -> Result<ClassDefItem, CoreError> {
        if idx >= self.header.class_defs_size {
            return Err(CoreError::InvalidInput(format!(
                "class_def idx {idx} out of range (size {})",
                self.header.class_defs_size
            )));
        }
        let table_off = usize::try_from(self.header.class_defs_off)
            .map_err(|_| CoreError::InvalidInput("class_defs_off exceeds usize".to_string()))?;
        let idx_usize = usize::try_from(idx)
            .map_err(|_| CoreError::InvalidInput("class_def idx exceeds usize".to_string()))?;
        let delta = idx_usize
            .checked_mul(32)
            .ok_or_else(|| CoreError::InvalidInput("class_defs offset overflow".to_string()))?;
        let off = table_off
            .checked_add(delta)
            .ok_or_else(|| CoreError::InvalidInput("class_defs offset overflow".to_string()))?;
        Ok(ClassDefItem {
            class_idx: read_u32(self.data, off)?,
            access_flags: read_u32(self.data, off + 4)?,
            superclass_idx: read_u32(self.data, off + 8)?,
            interfaces_off: read_u32(self.data, off + 12)?,
            source_file_idx: read_u32(self.data, off + 16)?,
            class_data_off: read_u32(self.data, off + 24)?,
        })
    }

    fn parse_class_data_counts(&self, class_data_off: u32) -> Result<(usize, usize), CoreError> {
        if class_data_off == 0 {
            return Ok((0, 0));
        }
        let mut pos = usize::try_from(class_data_off)
            .map_err(|_| CoreError::InvalidInput("class_data_off exceeds usize".to_string()))?;
        let (static_fields_size, n) = read_uleb128(self.data, pos)?;
        pos = pos
            .checked_add(n)
            .ok_or_else(|| CoreError::InvalidInput("class_data offset overflow".to_string()))?;
        let (instance_fields_size, n) = read_uleb128(self.data, pos)?;
        pos = pos
            .checked_add(n)
            .ok_or_else(|| CoreError::InvalidInput("class_data offset overflow".to_string()))?;
        let (direct_methods_size, n) = read_uleb128(self.data, pos)?;
        pos = pos
            .checked_add(n)
            .ok_or_else(|| CoreError::InvalidInput("class_data offset overflow".to_string()))?;
        let (virtual_methods_size, n) = read_uleb128(self.data, pos)?;
        pos = pos
            .checked_add(n)
            .ok_or_else(|| CoreError::InvalidInput("class_data offset overflow".to_string()))?;

        validate_class_data_counts(
            self.data.len().saturating_sub(pos),
            static_fields_size,
            instance_fields_size,
            direct_methods_size,
            virtual_methods_size,
        )?;

        let field_count = (static_fields_size as usize).saturating_add(instance_fields_size as usize);
        let method_count =
            (direct_methods_size as usize).saturating_add(virtual_methods_size as usize);
        Ok((field_count, method_count))
    }

    fn parse_class_data(&self, class_data_off: u32) -> Result<ClassDataItem, CoreError> {
        if class_data_off == 0 {
            return Ok(ClassDataItem::default());
        }
        let mut pos = usize::try_from(class_data_off)
            .map_err(|_| CoreError::InvalidInput("class_data_off exceeds usize".to_string()))?;
        let (static_fields_size, n) = read_uleb128(self.data, pos)?;
        pos = pos
            .checked_add(n)
            .ok_or_else(|| CoreError::InvalidInput("class_data offset overflow".to_string()))?;
        let (instance_fields_size, n) = read_uleb128(self.data, pos)?;
        pos = pos
            .checked_add(n)
            .ok_or_else(|| CoreError::InvalidInput("class_data offset overflow".to_string()))?;
        let (direct_methods_size, n) = read_uleb128(self.data, pos)?;
        pos = pos
            .checked_add(n)
            .ok_or_else(|| CoreError::InvalidInput("class_data offset overflow".to_string()))?;
        let (virtual_methods_size, n) = read_uleb128(self.data, pos)?;
        pos = pos
            .checked_add(n)
            .ok_or_else(|| CoreError::InvalidInput("class_data offset overflow".to_string()))?;

        validate_class_data_counts(
            self.data.len().saturating_sub(pos),
            static_fields_size,
            instance_fields_size,
            direct_methods_size,
            virtual_methods_size,
        )?;

        let sf_len = usize::try_from(static_fields_size)
            .map_err(|_| CoreError::InvalidInput("static_fields_size exceeds usize".to_string()))?;
        let if_len = usize::try_from(instance_fields_size)
            .map_err(|_| CoreError::InvalidInput("instance_fields_size exceeds usize".to_string()))?;
        let dm_len = usize::try_from(direct_methods_size)
            .map_err(|_| CoreError::InvalidInput("direct_methods_size exceeds usize".to_string()))?;
        let vm_len = usize::try_from(virtual_methods_size)
            .map_err(|_| CoreError::InvalidInput("virtual_methods_size exceeds usize".to_string()))?;

        let mut static_fields = Vec::with_capacity(sf_len.min(MAX_PREALLOC_ITEMS));
        let mut field_acc = 0u32;
        for _ in 0..sf_len {
            let (diff, n) = read_uleb128(self.data, pos)?;
            pos = pos
                .checked_add(n)
                .ok_or_else(|| CoreError::InvalidInput("class_data offset overflow".to_string()))?;
            let (access_flags, n) = read_uleb128(self.data, pos)?;
            pos = pos
                .checked_add(n)
                .ok_or_else(|| CoreError::InvalidInput("class_data offset overflow".to_string()))?;
            field_acc = field_acc.wrapping_add(diff);
            static_fields.push(EncodedField {
                field_idx: field_acc,
                access_flags,
            });
        }

        let mut instance_fields = Vec::with_capacity(if_len.min(MAX_PREALLOC_ITEMS));
        field_acc = 0;
        for _ in 0..if_len {
            let (diff, n) = read_uleb128(self.data, pos)?;
            pos = pos
                .checked_add(n)
                .ok_or_else(|| CoreError::InvalidInput("class_data offset overflow".to_string()))?;
            let (access_flags, n) = read_uleb128(self.data, pos)?;
            pos = pos
                .checked_add(n)
                .ok_or_else(|| CoreError::InvalidInput("class_data offset overflow".to_string()))?;
            field_acc = field_acc.wrapping_add(diff);
            instance_fields.push(EncodedField {
                field_idx: field_acc,
                access_flags,
            });
        }

        let mut direct_methods = Vec::with_capacity(dm_len.min(MAX_PREALLOC_ITEMS));
        let mut method_acc = 0u32;
        for _ in 0..dm_len {
            let (diff, n) = read_uleb128(self.data, pos)?;
            pos = pos
                .checked_add(n)
                .ok_or_else(|| CoreError::InvalidInput("class_data offset overflow".to_string()))?;
            let (access_flags, n) = read_uleb128(self.data, pos)?;
            pos = pos
                .checked_add(n)
                .ok_or_else(|| CoreError::InvalidInput("class_data offset overflow".to_string()))?;
            let (code_off, n) = read_uleb128(self.data, pos)?;
            pos = pos
                .checked_add(n)
                .ok_or_else(|| CoreError::InvalidInput("class_data offset overflow".to_string()))?;
            method_acc = method_acc.wrapping_add(diff);
            direct_methods.push(EncodedMethod {
                method_idx: method_acc,
                access_flags,
                code_off,
            });
        }

        let mut virtual_methods = Vec::with_capacity(vm_len.min(MAX_PREALLOC_ITEMS));
        method_acc = 0;
        for _ in 0..vm_len {
            let (diff, n) = read_uleb128(self.data, pos)?;
            pos = pos
                .checked_add(n)
                .ok_or_else(|| CoreError::InvalidInput("class_data offset overflow".to_string()))?;
            let (access_flags, n) = read_uleb128(self.data, pos)?;
            pos = pos
                .checked_add(n)
                .ok_or_else(|| CoreError::InvalidInput("class_data offset overflow".to_string()))?;
            let (code_off, n) = read_uleb128(self.data, pos)?;
            pos = pos
                .checked_add(n)
                .ok_or_else(|| CoreError::InvalidInput("class_data offset overflow".to_string()))?;
            method_acc = method_acc.wrapping_add(diff);
            virtual_methods.push(EncodedMethod {
                method_idx: method_acc,
                access_flags,
                code_off,
            });
        }

        Ok(ClassDataItem {
            static_fields,
            instance_fields,
            direct_methods,
            virtual_methods,
        })
    }

    fn parse_code_item(&self, code_off: u32) -> Result<CodeItem, CoreError> {
        let base = usize::try_from(code_off)
            .map_err(|_| CoreError::InvalidInput("code_off exceeds usize".to_string()))?;
        let registers_size = read_u16(self.data, base)?;
        let ins_size = read_u16(
            self.data,
            base.checked_add(2)
                .ok_or_else(|| CoreError::InvalidInput("code_item offset overflow".to_string()))?,
        )?;
        let outs_size = read_u16(
            self.data,
            base.checked_add(4)
                .ok_or_else(|| CoreError::InvalidInput("code_item offset overflow".to_string()))?,
        )?;
        let insns_size = usize::try_from(read_u32(
            self.data,
            base.checked_add(12)
                .ok_or_else(|| CoreError::InvalidInput("code_item offset overflow".to_string()))?,
        )?)
        .map_err(|_| CoreError::InvalidInput("insns_size exceeds usize".to_string()))?;

        let insns_start = base
            .checked_add(16)
            .ok_or_else(|| CoreError::InvalidInput("code_item offset overflow".to_string()))?;
        let insns_bytes = insns_size
            .checked_mul(2)
            .ok_or_else(|| CoreError::InvalidInput("insns_size overflow".to_string()))?;
        let insns_end = insns_start
            .checked_add(insns_bytes)
            .ok_or_else(|| CoreError::InvalidInput("code_item offset overflow".to_string()))?;
        if insns_end > self.data.len() {
            return Err(CoreError::InvalidInput(format!(
                "code_item at 0x{code_off:x} truncated (need {insns_end} bytes, have {})",
                self.data.len()
            )));
        }

        let mut insns = Vec::with_capacity(insns_size.min(MAX_PREALLOC_ITEMS));
        for i in 0..insns_size {
            insns.push(read_u16(self.data, insns_start + i * 2)?);
        }

        Ok(CodeItem {
            registers_size,
            ins_size,
            outs_size,
            insns,
        })
    }
}

fn validate_dex_section(
    data_len: usize,
    size: u32,
    off: u32,
    elem_size: usize,
    name: &str,
) -> Result<(), CoreError> {
    if size == 0 {
        return Ok(());
    }
    let off_usize = usize::try_from(off)
        .map_err(|_| CoreError::InvalidInput(format!("DEX {name} offset exceeds usize")))?;
    let size_usize = usize::try_from(size)
        .map_err(|_| CoreError::InvalidInput(format!("DEX {name} count exceeds usize")))?;
    let byte_len = size_usize
        .checked_mul(elem_size)
        .ok_or_else(|| CoreError::InvalidInput(format!("DEX {name} table size overflow")))?;
    let end = off_usize
        .checked_add(byte_len)
        .ok_or_else(|| CoreError::InvalidInput(format!("DEX {name} table range overflow")))?;
    if end > data_len {
        return Err(CoreError::InvalidInput(format!(
            "DEX {name} table out of bounds ({off_usize}..{end} > {data_len})"
        )));
    }
    Ok(())
}

fn validate_class_data_counts(
    remaining_bytes: usize,
    static_fields_size: u32,
    instance_fields_size: u32,
    direct_methods_size: u32,
    virtual_methods_size: u32,
) -> Result<(), CoreError> {
    let field_count = u64::from(static_fields_size)
        .checked_add(u64::from(instance_fields_size))
        .ok_or_else(|| CoreError::InvalidInput("DEX class_data field count overflow".to_string()))?;
    let method_count = u64::from(direct_methods_size)
        .checked_add(u64::from(virtual_methods_size))
        .ok_or_else(|| CoreError::InvalidInput("DEX class_data method count overflow".to_string()))?;
    let min_bytes = field_count
        .checked_mul(2)
        .and_then(|f| method_count.checked_mul(3).and_then(|m| f.checked_add(m)))
        .ok_or_else(|| CoreError::InvalidInput("DEX class_data size overflow".to_string()))?;
    if min_bytes > remaining_bytes as u64 {
        return Err(CoreError::InvalidInput(format!(
            "DEX class_data declares more fields/methods ({min_bytes} min bytes) than remaining data ({remaining_bytes} bytes)"
        )));
    }
    Ok(())
}

/// Lists all DEX classes across a standalone `.dex` file or all `classes*.dex` entries in an `.apk`/`.zip`.
pub fn list_dex_classes(
    apk_or_dex_path: &str,
    query: Option<&str>,
) -> Result<Vec<DexClassSummary>, CoreError> {
    let entries = load_dex_entries(apk_or_dex_path, None)?;
    let query_lower = query
        .map(str::trim)
        .filter(|q| !q.is_empty())
        .map(str::to_lowercase);

    let mut summaries = Vec::new();
    for (dex_name, bytes) in entries {
        let dex = DexFile::parse(&bytes)?;
        for idx in 0..dex.header.class_defs_size {
            let def = dex.get_class_def(idx)?;
            let class_descriptor = dex.get_type_descriptor(def.class_idx)?;
            let (package_name, simple_name) = split_descriptor(&class_descriptor);
            let superclass = if def.superclass_idx == NO_INDEX {
                None
            } else {
                dex.get_type_descriptor(def.superclass_idx).ok()
            };
            let access_flags = format_class_flags(def.access_flags);
            let (field_count, method_count) = dex
                .parse_class_data_counts(def.class_data_off)
                .unwrap_or((0, 0));

            if let Some(ref q) = query_lower {
                let full_java = if package_name.is_empty() {
                    simple_name.clone()
                } else {
                    format!("{package_name}.{simple_name}")
                };
                let matched = class_descriptor.to_lowercase().contains(q)
                    || package_name.to_lowercase().contains(q)
                    || simple_name.to_lowercase().contains(q)
                    || full_java.to_lowercase().contains(q);
                if !matched {
                    continue;
                }
            }

            summaries.push(DexClassSummary {
                dex_name: dex_name.clone(),
                class_descriptor,
                package_name,
                simple_name,
                superclass,
                access_flags,
                method_count,
                field_count,
            });
        }
    }

    Ok(summaries)
}

/// Disassembles a DEX class into authentic Smali syntax.
pub fn disassemble_dex_class(
    apk_or_dex_path: &str,
    dex_name: Option<&str>,
    class_descriptor: &str,
) -> Result<String, CoreError> {
    let entries = load_dex_entries(apk_or_dex_path, dex_name)?;
    let normalized_target = normalize_class_descriptor(class_descriptor);

    for (_name, bytes) in entries {
        let dex = DexFile::parse(&bytes)?;
        for idx in 0..dex.header.class_defs_size {
            let def = dex.get_class_def(idx)?;
            let desc = dex.get_type_descriptor(def.class_idx)?;
            if desc == class_descriptor || desc == normalized_target {
                return render_class_smali(&dex, &def, &desc);
            }
        }
    }

    Err(CoreError::NotFound(format!(
        "DEX class '{class_descriptor}' not found in '{apk_or_dex_path}'"
    )))
}

/// Searches all strings in `string_ids` across a standalone `.dex` or all `classes*.dex` in an `.apk`/`.zip`
/// (capped at 1000 hits).
pub fn search_dex_strings(
    apk_or_dex_path: &str,
    query: &str,
    use_regex: bool,
) -> Result<Vec<DexStringHit>, CoreError> {
    if query.is_empty() {
        return Err(CoreError::InvalidInput(
            "DEX string search query cannot be empty".to_string(),
        ));
    }

    let compiled_regex = if use_regex {
        Some(
            Regex::new(query)
                .map_err(|e| CoreError::InvalidInput(format!("Invalid regex '{query}': {e}")))?,
        )
    } else {
        None
    };
    let query_lower = if use_regex {
        String::new()
    } else {
        query.to_lowercase()
    };

    let entries = load_dex_entries(apk_or_dex_path, None)?;
    let mut hits = Vec::new();

    for (dex_name, bytes) in entries {
        let dex = DexFile::parse(&bytes)?;
        let max_strings = dex
            .header
            .string_ids_size
            .min((bytes.len() / 4) as u32);
        for idx in 0..max_strings {
            if hits.len() >= MAX_STRING_HITS {
                return Ok(hits);
            }
            if dex.string_data_offset(idx).is_err() {
                break;
            }
            if let Ok(value) = dex.get_string(idx) {
                let matched = match &compiled_regex {
                    Some(re) => re.is_match(&value),
                    None => value.to_lowercase().contains(&query_lower),
                };
                if matched {
                    hits.push(DexStringHit {
                        dex_name: dex_name.clone(),
                        index: idx as usize,
                        value,
                    });
                }
            }
        }
    }

    Ok(hits)
}

/// Replaces matching substrings in the DEX string pool, safely appending modified strings to the end
/// of the DEX buffer, updating `string_ids` offsets, `file_size`, `data_size`, SHA-1 signature, and
/// Adler-32 checksum, then writing back to disk (or updating the entry inside an APK/ZIP).
pub fn replace_dex_strings(
    apk_or_dex_path: &str,
    dex_name: Option<&str>,
    find: &str,
    replace: &str,
    _auto_sign: bool,
) -> Result<OpStats, CoreError> {
    if find.is_empty() {
        return Err(CoreError::InvalidInput(
            "Search string 'find' cannot be empty".to_string(),
        ));
    }

    let path = Path::new(apk_or_dex_path);
    let raw = read_file_bytes(path)?;

    if is_dex_bytes(&raw) {
        if raw.len() > MAX_DEX_FILE_BYTES {
            return Err(CoreError::FileTooLarge {
                size: raw.len() as u64,
                limit: MAX_DEX_FILE_BYTES,
            });
        }
        let standalone_name = path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("classes.dex");
        if let Some(filter) = dex_name {
            if filter != standalone_name {
                return Err(CoreError::NotFound(format!(
                    "DEX entry '{filter}' does not match standalone file '{standalone_name}'"
                )));
            }
        }

        let (patched, replaced_count) = patch_dex_string_pool(raw, find, replace)?;
        if replaced_count == 0 {
            return Ok(OpStats::default());
        }

        let total_bytes = patched.len() as u64;
        write_file_atomic_no_symlink(path, &patched)?;
        return Ok(OpStats {
            processed_files: 1,
            processed_dirs: 0,
            total_bytes,
        });
    }

    if is_zip_bytes(&raw) {
        let mut archive = ZipArchive::new(Cursor::new(&raw))
            .map_err(|e| CoreError::Archive(format!("Failed to open APK/ZIP: {e}")))?;

        let target_names = collect_zip_dex_names(&mut archive, dex_name)?;
        let mut replacements: BTreeMap<String, Vec<u8>> = BTreeMap::new();
        let mut total_bytes = 0u64;

        for name in target_names {
            let mut entry = archive
                .by_name(&name)
                .map_err(|e| CoreError::Archive(format!("Failed to read '{name}': {e}")))?;
            let buf = security::read_limited(&mut entry, MAX_DEX_FILE_BYTES).map_err(|e| match e {
                CoreError::Io(io_err) => {
                    CoreError::Archive(format!("Failed to decompress DEX entry '{name}': {io_err}"))
                }
                other => other,
            })?;
            drop(entry);

            let (patched, replaced_count) = patch_dex_string_pool(buf, find, replace)?;
            if replaced_count > 0 {
                total_bytes = total_bytes.saturating_add(patched.len() as u64);
                replacements.insert(name, patched);
            }
        }

        if replacements.is_empty() {
            return Ok(OpStats::default());
        }

        let processed_files = replacements.len();
        let updated_zip = rewrite_zip_with_replacements(&raw, &replacements)?;
        write_file_atomic_no_symlink(path, &updated_zip)?;

        return Ok(OpStats {
            processed_files,
            processed_dirs: 0,
            total_bytes,
        });
    }

    Err(CoreError::InvalidInput(format!(
        "File '{apk_or_dex_path}' is neither a valid DEX file nor a ZIP/APK archive"
    )))
}

fn patch_dex_string_pool(
    mut buf: Vec<u8>,
    find: &str,
    replace: &str,
) -> Result<(Vec<u8>, usize), CoreError> {
    let header = DexFile::parse(&buf)?.header;
    let string_ids_off = usize::try_from(header.string_ids_off)
        .map_err(|_| CoreError::InvalidInput("string_ids_off exceeds usize".to_string()))?;
    let string_ids_size = usize::try_from(header.string_ids_size)
        .map_err(|_| CoreError::InvalidInput("string_ids_size exceeds usize".to_string()))?;

    let mut replaced_count = 0usize;

    for idx in 0..string_ids_size {
        let delta = idx
            .checked_mul(4)
            .ok_or_else(|| CoreError::InvalidInput("string_ids offset overflow".to_string()))?;
        let entry_off = string_ids_off
            .checked_add(delta)
            .ok_or_else(|| CoreError::InvalidInput("string_ids offset overflow".to_string()))?;
        let data_off = usize::try_from(read_u32(&buf, entry_off)?)
            .map_err(|_| CoreError::InvalidInput("string_data_off exceeds usize".to_string()))?;
        let (_utf16_len, consumed) = read_uleb128(&buf, data_off)?;
        let str_start = data_off
            .checked_add(consumed)
            .ok_or_else(|| CoreError::InvalidInput("string_data offset overflow".to_string()))?;
        if str_start > buf.len() {
            return Err(CoreError::InvalidInput(format!(
                "string_data_off 0x{data_off:x} out of bounds"
            )));
        }

        let current = decode_mutf8(&buf[str_start..]);
        if !current.contains(find) {
            continue;
        }

        let updated = current.replace(find, replace);
        let new_off = u32::try_from(buf.len()).map_err(|_| {
            CoreError::InvalidInput("DEX buffer exceeded 4 GiB limit while patching".to_string())
        })?;
        append_dex_string_item(&mut buf, &updated);
        if buf.len() > MAX_DEX_FILE_BYTES {
            return Err(CoreError::FileTooLarge {
                size: buf.len() as u64,
                limit: MAX_DEX_FILE_BYTES,
            });
        }
        buf[entry_off..entry_off + 4].copy_from_slice(&new_off.to_le_bytes());
        replaced_count += 1;
    }

    if replaced_count > 0 {
        let new_file_size = u32::try_from(buf.len()).map_err(|_| {
            CoreError::InvalidInput("Patched DEX size exceeds u32::MAX".to_string())
        })?;
        buf[32..36].copy_from_slice(&new_file_size.to_le_bytes());

        if header.data_off != 0 && (header.data_off as usize) <= buf.len() {
            let new_data_size = new_file_size.saturating_sub(header.data_off);
            if new_data_size > header.data_size {
                buf[104..108].copy_from_slice(&new_data_size.to_le_bytes());
            }
        }

        let sha1_sig = compute_sha1(&buf[32..]);
        buf[12..32].copy_from_slice(&sha1_sig);

        let checksum = compute_adler32(&buf[12..]);
        buf[8..12].copy_from_slice(&checksum.to_le_bytes());
    }

    Ok((buf, replaced_count))
}

fn rewrite_zip_with_replacements(
    original_zip: &[u8],
    replacements: &BTreeMap<String, Vec<u8>>,
) -> Result<Vec<u8>, CoreError> {
    let mut archive = ZipArchive::new(Cursor::new(original_zip))
        .map_err(|e| CoreError::Archive(format!("Failed to reopen APK/ZIP: {e}")))?;
    if archive.len() > MAX_APK_ZIP_ENTRIES {
        return Err(CoreError::Archive(format!(
            "APK/ZIP exceeds maximum entry count ({MAX_APK_ZIP_ENTRIES})"
        )));
    }

    let mut out_cursor = Cursor::new(Vec::with_capacity(
        original_zip
            .len()
            .saturating_add(4096)
            .min(MAX_APK_CONTAINER_BYTES),
    ));
    {
        let mut writer = ZipWriter::new(&mut out_cursor);
        for i in 0..archive.len() {
            let entry = archive
                .by_index_raw(i)
                .map_err(|e| CoreError::Archive(format!("Failed to read ZIP entry #{i}: {e}")))?;
            let name = entry
                .name()
                .map_err(|e| CoreError::Archive(format!("Invalid ZIP entry name #{i}: {e}")))?
                .into_owned();
            if let Some(new_bytes) = replacements.get(&name) {
                let method = match entry.compression() {
                    CompressionMethod::Stored => CompressionMethod::Stored,
                    _ => CompressionMethod::Deflated,
                };
                let mut opts = SimpleFileOptions::default().compression_method(method);
                if let Some(mode) = entry.unix_mode() {
                    opts = opts.unix_permissions(mode & 0o777);
                }
                drop(entry);
                writer
                    .start_file(&name, opts)
                    .map_err(|e| CoreError::Archive(format!("Failed to write '{name}': {e}")))?;
                writer.write_all(new_bytes)?;
            } else {
                writer.raw_copy_file(entry).map_err(|e| {
                    CoreError::Archive(format!("Failed to copy ZIP entry '{name}': {e}"))
                })?;
            }
        }
        writer
            .finish()
            .map_err(|e| CoreError::Archive(format!("Failed to finalize APK/ZIP: {e}")))?;
    }

    Ok(out_cursor.into_inner())
}

// --- Smali Disassembly ---

fn render_class_smali(
    dex: &DexFile<'_>,
    def: &ClassDefItem,
    class_descriptor: &str,
) -> Result<String, CoreError> {
    let mut out = String::new();

    let class_flags = format_class_flags(def.access_flags);
    if class_flags.is_empty() {
        let _ = writeln!(out, ".class {class_descriptor}");
    } else {
        let _ = writeln!(out, ".class {class_flags} {class_descriptor}");
    }

    if def.superclass_idx != NO_INDEX {
        if let Ok(super_desc) = dex.get_type_descriptor(def.superclass_idx) {
            let _ = writeln!(out, ".super {super_desc}");
        }
    }

    if def.source_file_idx != NO_INDEX {
        if let Ok(src) = dex.get_string(def.source_file_idx) {
            let _ = writeln!(out, ".source \"{}\"", escape_smali_string(&src));
        }
    }

    if def.interfaces_off != 0 {
        if let Ok(ifaces) = dex.get_type_list(def.interfaces_off) {
            if !ifaces.is_empty() {
                out.push('\n');
                for iface in ifaces {
                    let _ = writeln!(out, ".implements {iface}");
                }
            }
        }
    }

    let class_data = dex.parse_class_data(def.class_data_off)?;

    if !class_data.static_fields.is_empty() {
        out.push_str("\n# static fields\n");
        for field in &class_data.static_fields {
            write_field_smali(&mut out, dex, field);
        }
    }

    if !class_data.instance_fields.is_empty() {
        out.push_str("\n# instance fields\n");
        for field in &class_data.instance_fields {
            write_field_smali(&mut out, dex, field);
        }
    }

    if !class_data.direct_methods.is_empty() {
        out.push_str("\n# direct methods\n");
        for method in &class_data.direct_methods {
            write_method_smali(&mut out, dex, method);
        }
    }

    if !class_data.virtual_methods.is_empty() {
        out.push_str("\n# virtual methods\n");
        for method in &class_data.virtual_methods {
            write_method_smali(&mut out, dex, method);
        }
    }

    Ok(out)
}

fn write_field_smali(out: &mut String, dex: &DexFile<'_>, field: &EncodedField) {
    let flags = format_field_flags(field.access_flags);
    let (name, ty) = match dex.get_field_parts(field.field_idx) {
        Ok((_, n, t)) => (n, t),
        Err(_) => (format!("field_{}", field.field_idx), "Ljava/lang/Object;".to_string()),
    };
    if flags.is_empty() {
        let _ = writeln!(out, ".field {name}:{ty}");
    } else {
        let _ = writeln!(out, ".field {flags} {name}:{ty}");
    }
}

fn write_method_smali(out: &mut String, dex: &DexFile<'_>, method: &EncodedMethod) {
    let flags = format_method_flags(method.access_flags);
    let (name, proto) = match dex.get_method_parts(method.method_idx) {
        Ok((_, n, p)) => (n, p),
        Err(_) => (format!("method_{}", method.method_idx), "()V".to_string()),
    };

    if flags.is_empty() {
        let _ = writeln!(out, ".method {name}{proto}");
    } else {
        let _ = writeln!(out, ".method {flags} {name}{proto}");
    }

    if method.code_off != 0 {
        match dex.parse_code_item(method.code_off) {
            Ok(code) => {
                let _ = writeln!(out, "    .registers {}", code.registers_size);
                if !code.insns.is_empty() {
                    out.push('\n');
                    disassemble_insns(out, dex, &code.insns);
                }
            }
            Err(err) => {
                let _ = writeln!(out, "    # unable to decode code_item: {err}");
            }
        }
    }

    out.push_str(".end method\n\n");
}

fn disassemble_insns(out: &mut String, dex: &DexFile<'_>, insns: &[u16]) {
    let labels = collect_branch_targets(insns);

    let mut pc = 0usize;
    while pc < insns.len() {
        if labels.contains(&pc) {
            let _ = writeln!(out, "    :L{pc:04x}");
        }
        let (line, step) = decode_instruction(dex, insns, pc);
        let _ = writeln!(out, "    {line}");
        pc += step.max(1);
    }
}

fn collect_branch_targets(insns: &[u16]) -> BTreeSet<usize> {
    let mut targets = BTreeSet::new();
    let mut pc = 0usize;

    while pc < insns.len() {
        let w0 = insns[pc];
        let op = (w0 & 0x00ff) as u8;

        if op == 0x00 && w0 != 0x0000 {
            let step = payload_length(insns, pc);
            pc += step.max(1);
            continue;
        }

        let step = instruction_length(op);
        if pc + step > insns.len() {
            pc += 1;
            continue;
        }

        let offset_opt: Option<isize> = match op {
            0x28 => Some(((w0 >> 8) as u8) as i8 as isize),
            0x29 | 0x32..=0x3d => Some((insns[pc + 1] as i16) as isize),
            0x2a | 0x26 | 0x2b | 0x2c => {
                let raw = u32::from(insns[pc + 1]) | (u32::from(insns[pc + 2]) << 16);
                Some((raw as i32) as isize)
            }
            _ => None,
        };

        if let Some(rel) = offset_opt {
            if let Some(target) = pc.checked_add_signed(rel) {
                if target < insns.len() {
                    targets.insert(target);
                }
            }
        }

        pc += step.max(1);
    }

    targets
}

fn payload_length(insns: &[u16], pc: usize) -> usize {
    let ident = insns[pc];
    match ident {
        0x0100 => {
            // packed-switch-payload: ident(1) + size(1) + first_key(2) + targets(2 * size)
            if pc + 1 >= insns.len() {
                return 1;
            }
            let size = usize::from(insns[pc + 1]);
            let total = 4usize.saturating_add(size.saturating_mul(2));
            if pc + total <= insns.len() { total } else { 1 }
        }
        0x0200 => {
            // sparse-switch-payload: ident(1) + size(1) + keys(2 * size) + targets(2 * size)
            if pc + 1 >= insns.len() {
                return 1;
            }
            let size = usize::from(insns[pc + 1]);
            let total = 2usize.saturating_add(size.saturating_mul(4));
            if pc + total <= insns.len() { total } else { 1 }
        }
        0x0300 => {
            // fill-array-data-payload: ident(1) + width(1) + size(2) + ceil(size * width / 2)
            if pc + 3 >= insns.len() {
                return 1;
            }
            let width = usize::from(insns[pc + 1]);
            let count = (u32::from(insns[pc + 2]) | (u32::from(insns[pc + 3]) << 16)) as usize;
            let data_units = count.saturating_mul(width).saturating_add(1) / 2;
            let total = 4usize.saturating_add(data_units);
            if pc + total <= insns.len() { total } else { 1 }
        }
        _ => 1,
    }
}

fn instruction_length(op: u8) -> usize {
    match op {
        // 1-unit formats: 10x, 12x, 11n, 11x, 10t
        0x00 | 0x01 | 0x04 | 0x07 | 0x0a..=0x12 | 0x1d | 0x1e | 0x21 | 0x27 | 0x28
        | 0x7b..=0x8f | 0xb0..=0xcf => 1,
        // 2-unit formats: 20t, 22x, 21s, 21h, 21c, 21t, 23x, 22t, 22c, 22s, 22b
        0x02 | 0x05 | 0x08 | 0x13 | 0x15 | 0x16 | 0x19 | 0x1a | 0x1c | 0x1f | 0x20 | 0x22
        | 0x23 | 0x29 | 0x2d..=0x3d | 0x44..=0x6d | 0x90..=0xaf | 0xd0..=0xe2 | 0xfe | 0xff => 2,
        // 3-unit formats: 32x, 30t, 31i, 31c, 31t, 35c, 3rc
        0x03 | 0x06 | 0x09 | 0x14 | 0x17 | 0x1b | 0x24..=0x26 | 0x2a..=0x2c | 0x6e..=0x72
        | 0x74..=0x78 | 0xfc | 0xfd => 3,
        // 4-unit formats: 45cc, 4rcc
        0xfa | 0xfb => 4,
        // 5-unit format: 51l
        0x18 => 5,
        // Unknown / unused opcodes fall back to single .word
        _ => 1,
    }
}

fn decode_instruction(dex: &DexFile<'_>, insns: &[u16], pc: usize) -> (String, usize) {
    let w0 = insns[pc];
    let op = (w0 & 0x00ff) as u8;

    // Handle Dalvik pseudo-instruction payloads cleanly
    if op == 0x00 && w0 != 0x0000 {
        let len = payload_length(insns, pc);
        if len > 1 {
            let label = match w0 {
                0x0100 => format!(".packed-switch-data # {len} units"),
                0x0200 => format!(".sparse-switch-data # {len} units"),
                0x0300 => format!(".array-data # {len} units"),
                _ => format!(".word 0x{w0:04x}"),
            };
            return (label, len);
        }
        return (format!(".word 0x{w0:04x}"), 1);
    }

    let len = instruction_length(op);
    if pc + len > insns.len() {
        return (format!(".word 0x{w0:04x}"), 1);
    }

    let aa = (w0 >> 8) & 0x00ff;
    let a = (w0 >> 8) & 0x000f;
    let b = (w0 >> 12) & 0x000f;

    // Format 10x
    if op == 0x00 {
        return ("nop".to_string(), 1);
    }
    if op == 0x0e {
        return ("return-void".to_string(), 1);
    }

    // Format 12x
    if let Some(mnemonic) = op_12x(op) {
        return (format!("{mnemonic} v{a}, v{b}"), 1);
    }

    // Format 11n
    if op == 0x12 {
        let lit = (((b as u8) << 4) as i8) >> 4;
        return (format!("const/4 v{a}, {}", format_signed_hex(i64::from(lit))), 1);
    }

    // Format 11x
    if let Some(mnemonic) = op_11x(op) {
        return (format!("{mnemonic} v{aa}"), 1);
    }

    // Format 10t
    if op == 0x28 {
        let rel = (aa as u8) as i8 as isize;
        return (format!("goto {}", format_target(pc, rel)), 1);
    }

    // Format 20t
    if op == 0x29 {
        let rel = (insns[pc + 1] as i16) as isize;
        return (format!("goto/16 {}", format_target(pc, rel)), 2);
    }

    // Format 30t
    if op == 0x2a {
        let rel = read_i32_units(insns[pc + 1], insns[pc + 2]) as isize;
        return (format!("goto/32 {}", format_target(pc, rel)), 3);
    }

    // Format 22x
    if let Some(mnemonic) = match op {
        0x02 => Some("move/from16"),
        0x05 => Some("move-wide/from16"),
        0x08 => Some("move-object/from16"),
        _ => None,
    } {
        return (format!("{mnemonic} v{aa}, v{}", insns[pc + 1]), 2);
    }

    // Format 32x
    if let Some(mnemonic) = match op {
        0x03 => Some("move/16"),
        0x06 => Some("move-wide/16"),
        0x09 => Some("move-object/16"),
        _ => None,
    } {
        return (format!("{mnemonic} v{}, v{}", insns[pc + 1], insns[pc + 2]), 3);
    }

    // Format 21s
    if let Some(mnemonic) = match op {
        0x13 => Some("const/16"),
        0x16 => Some("const-wide/16"),
        _ => None,
    } {
        let lit = insns[pc + 1] as i16;
        return (
            format!("{mnemonic} v{aa}, {}", format_signed_hex(i64::from(lit))),
            2,
        );
    }

    // Format 21h
    if op == 0x15 {
        let val = (i32::from(insns[pc + 1] as i16)) << 16;
        return (
            format!("const/high16 v{aa}, {}", format_signed_hex(i64::from(val))),
            2,
        );
    }
    if op == 0x19 {
        let val = (i64::from(insns[pc + 1] as i16)) << 48;
        return (
            format!("const-wide/high16 v{aa}, {}L", format_signed_hex(val)),
            2,
        );
    }

    // Format 31i
    if let Some(mnemonic) = match op {
        0x14 => Some("const"),
        0x17 => Some("const-wide/32"),
        _ => None,
    } {
        let lit = read_i32_units(insns[pc + 1], insns[pc + 2]);
        return (
            format!("{mnemonic} v{aa}, {}", format_signed_hex(i64::from(lit))),
            3,
        );
    }

    // Format 51l
    if op == 0x18 {
        let lo = u64::from(insns[pc + 1]) | (u64::from(insns[pc + 2]) << 16);
        let hi = u64::from(insns[pc + 3]) | (u64::from(insns[pc + 4]) << 16);
        let lit = (lo | (hi << 32)) as i64;
        return (format!("const-wide v{aa}, {}L", format_signed_hex(lit)), 5);
    }

    // Format 21c
    if op == 0x1a {
        let str_idx = u32::from(insns[pc + 1]);
        let rendered = match dex.get_string(str_idx) {
            Ok(s) => format!("\"{}\"", escape_smali_string(&s)),
            Err(_) => format!("string@0x{str_idx:x}"),
        };
        return (format!("const-string v{aa}, {rendered}"), 2);
    }
    if let Some(mnemonic) = match op {
        0x1c => Some("const-class"),
        0x1f => Some("check-cast"),
        0x22 => Some("new-instance"),
        _ => None,
    } {
        let type_idx = u32::from(insns[pc + 1]);
        let ty = dex
            .get_type_descriptor(type_idx)
            .unwrap_or_else(|_| format!("type@0x{type_idx:x}"));
        return (format!("{mnemonic} v{aa}, {ty}"), 2);
    }
    if let Some(mnemonic) = op_21c_field(op) {
        let field_idx = u32::from(insns[pc + 1]);
        return (
            format!("{mnemonic} v{aa}, {}", dex.format_field_ref(field_idx)),
            2,
        );
    }
    if op == 0xfe {
        let idx = u32::from(insns[pc + 1]);
        return (format!("const-method-handle v{aa}, method_handle@0x{idx:x}"), 2);
    }
    if op == 0xff {
        let proto_idx = u32::from(insns[pc + 1]);
        let proto = dex
            .format_proto(proto_idx)
            .unwrap_or_else(|_| format!("proto@0x{proto_idx:x}"));
        return (format!("const-method-type v{aa}, {proto}"), 2);
    }

    // Format 31c
    if op == 0x1b {
        let str_idx = u32::from(insns[pc + 1]) | (u32::from(insns[pc + 2]) << 16);
        let rendered = match dex.get_string(str_idx) {
            Ok(s) => format!("\"{}\"", escape_smali_string(&s)),
            Err(_) => format!("string@0x{str_idx:x}"),
        };
        return (format!("const-string/jumbo v{aa}, {rendered}"), 3);
    }

    // Format 21t
    if let Some(mnemonic) = match op {
        0x38 => Some("if-eqz"),
        0x39 => Some("if-nez"),
        0x3a => Some("if-ltz"),
        0x3b => Some("if-gez"),
        0x3c => Some("if-gtz"),
        0x3d => Some("if-lez"),
        _ => None,
    } {
        let rel = (insns[pc + 1] as i16) as isize;
        return (format!("{mnemonic} v{aa}, {}", format_target(pc, rel)), 2);
    }

    // Format 31t
    if let Some(mnemonic) = match op {
        0x26 => Some("fill-array-data"),
        0x2b => Some("packed-switch"),
        0x2c => Some("sparse-switch"),
        _ => None,
    } {
        let rel = read_i32_units(insns[pc + 1], insns[pc + 2]) as isize;
        return (format!("{mnemonic} v{aa}, {}", format_target(pc, rel)), 3);
    }

    // Format 23x
    if let Some(mnemonic) = op_23x(op) {
        let bb = insns[pc + 1] & 0x00ff;
        let cc = (insns[pc + 1] >> 8) & 0x00ff;
        return (format!("{mnemonic} v{aa}, v{bb}, v{cc}"), 2);
    }

    // Format 22t
    if let Some(mnemonic) = match op {
        0x32 => Some("if-eq"),
        0x33 => Some("if-ne"),
        0x34 => Some("if-lt"),
        0x35 => Some("if-ge"),
        0x36 => Some("if-gt"),
        0x37 => Some("if-le"),
        _ => None,
    } {
        let rel = (insns[pc + 1] as i16) as isize;
        return (format!("{mnemonic} v{a}, v{b}, {}", format_target(pc, rel)), 2);
    }

    // Format 22c
    if let Some(mnemonic) = match op {
        0x20 => Some("instance-of"),
        0x23 => Some("new-array"),
        _ => None,
    } {
        let type_idx = u32::from(insns[pc + 1]);
        let ty = dex
            .get_type_descriptor(type_idx)
            .unwrap_or_else(|_| format!("type@0x{type_idx:x}"));
        return (format!("{mnemonic} v{a}, v{b}, {ty}"), 2);
    }
    if let Some(mnemonic) = op_22c_field(op) {
        let field_idx = u32::from(insns[pc + 1]);
        return (
            format!("{mnemonic} v{a}, v{b}, {}", dex.format_field_ref(field_idx)),
            2,
        );
    }

    // Format 22s
    if let Some(mnemonic) = op_22s(op) {
        let lit = insns[pc + 1] as i16;
        return (
            format!("{mnemonic} v{a}, v{b}, {}", format_signed_hex(i64::from(lit))),
            2,
        );
    }

    // Format 22b
    if let Some(mnemonic) = op_22b(op) {
        let bb = insns[pc + 1] & 0x00ff;
        let cc = ((insns[pc + 1] >> 8) as u8) as i8;
        return (
            format!("{mnemonic} v{aa}, v{bb}, {}", format_signed_hex(i64::from(cc))),
            2,
        );
    }

    // Format 35c
    if op == 0x24 || (0x6e..=0x72).contains(&op) || op == 0xfc {
        let count = ((w0 >> 12) & 0x0f) as usize;
        let g = (w0 >> 8) & 0x0f;
        let ref_idx = u32::from(insns[pc + 1]);
        let w2 = insns[pc + 2];
        let regs = format_35c_regs(count, w2, g);

        let line = match op {
            0x24 => {
                let ty = dex
                    .get_type_descriptor(ref_idx)
                    .unwrap_or_else(|_| format!("type@0x{ref_idx:x}"));
                format!("filled-new-array {regs}, {ty}")
            }
            0x6e => format!("invoke-virtual {regs}, {}", dex.format_method_ref(ref_idx)),
            0x6f => format!("invoke-super {regs}, {}", dex.format_method_ref(ref_idx)),
            0x70 => format!("invoke-direct {regs}, {}", dex.format_method_ref(ref_idx)),
            0x71 => format!("invoke-static {regs}, {}", dex.format_method_ref(ref_idx)),
            0x72 => format!("invoke-interface {regs}, {}", dex.format_method_ref(ref_idx)),
            0xfc => format!("invoke-custom {regs}, call_site@0x{ref_idx:x}"),
            _ => unreachable!(),
        };
        return (line, 3);
    }

    // Format 3rc
    if op == 0x25 || (0x74..=0x78).contains(&op) || op == 0xfd {
        let count = usize::from(aa);
        let ref_idx = u32::from(insns[pc + 1]);
        let start_reg = usize::from(insns[pc + 2]);
        let regs = format_3rc_regs(start_reg, count);

        let line = match op {
            0x25 => {
                let ty = dex
                    .get_type_descriptor(ref_idx)
                    .unwrap_or_else(|_| format!("type@0x{ref_idx:x}"));
                format!("filled-new-array/range {regs}, {ty}")
            }
            0x74 => format!("invoke-virtual/range {regs}, {}", dex.format_method_ref(ref_idx)),
            0x75 => format!("invoke-super/range {regs}, {}", dex.format_method_ref(ref_idx)),
            0x76 => format!("invoke-direct/range {regs}, {}", dex.format_method_ref(ref_idx)),
            0x77 => format!("invoke-static/range {regs}, {}", dex.format_method_ref(ref_idx)),
            0x78 => format!("invoke-interface/range {regs}, {}", dex.format_method_ref(ref_idx)),
            0xfd => format!("invoke-custom/range {regs}, call_site@0x{ref_idx:x}"),
            _ => unreachable!(),
        };
        return (line, 3);
    }

    // Format 45cc
    if op == 0xfa {
        let count = ((w0 >> 12) & 0x0f) as usize;
        let g = (w0 >> 8) & 0x0f;
        let meth_idx = u32::from(insns[pc + 1]);
        let w2 = insns[pc + 2];
        let proto_idx = u32::from(insns[pc + 3]);
        let regs = format_35c_regs(count, w2, g);
        let proto = dex
            .format_proto(proto_idx)
            .unwrap_or_else(|_| format!("proto@0x{proto_idx:x}"));
        return (
            format!(
                "invoke-polymorphic {regs}, {}, {proto}",
                dex.format_method_ref(meth_idx)
            ),
            4,
        );
    }

    // Format 4rcc
    if op == 0xfb {
        let count = usize::from(aa);
        let meth_idx = u32::from(insns[pc + 1]);
        let start_reg = usize::from(insns[pc + 2]);
        let proto_idx = u32::from(insns[pc + 3]);
        let regs = format_3rc_regs(start_reg, count);
        let proto = dex
            .format_proto(proto_idx)
            .unwrap_or_else(|_| format!("proto@0x{proto_idx:x}"));
        return (
            format!(
                "invoke-polymorphic/range {regs}, {}, {proto}",
                dex.format_method_ref(meth_idx)
            ),
            4,
        );
    }

    // Graceful fallback for unknown opcodes
    (format!(".word 0x{w0:04x}"), 1)
}

fn format_35c_regs(count: usize, w2: u16, g: u16) -> String {
    let all = [
        w2 & 0x0f,
        (w2 >> 4) & 0x0f,
        (w2 >> 8) & 0x0f,
        (w2 >> 12) & 0x0f,
        g & 0x0f,
    ];
    let n = count.min(5);
    let mut out = String::from("{");
    for (i, &r) in all.iter().take(n).enumerate() {
        if i > 0 {
            out.push_str(", ");
        }
        let _ = write!(out, "v{r}");
    }
    out.push('}');
    out
}

fn format_3rc_regs(start_reg: usize, count: usize) -> String {
    if count == 0 {
        "{}".to_string()
    } else if count == 1 {
        format!("{{v{start_reg}}}")
    } else {
        let end_reg = start_reg + count - 1;
        format!("{{v{start_reg} .. v{end_reg}}}")
    }
}

fn format_target(pc: usize, rel: isize) -> String {
    match pc.checked_add_signed(rel) {
        Some(target) => format!(":L{target:04x}"),
        None => format!("{rel:+}"),
    }
}

fn format_signed_hex(val: i64) -> String {
    if val < 0 {
        format!("-0x{:x}", val.unsigned_abs())
    } else {
        format!("0x{val:x}")
    }
}

fn read_i32_units(lo: u16, hi: u16) -> i32 {
    (u32::from(lo) | (u32::from(hi) << 16)) as i32
}

fn op_12x(op: u8) -> Option<&'static str> {
    Some(match op {
        0x01 => "move",
        0x04 => "move-wide",
        0x07 => "move-object",
        0x21 => "array-length",
        0x7b => "neg-int",
        0x7c => "not-int",
        0x7d => "neg-long",
        0x7e => "not-long",
        0x7f => "neg-float",
        0x80 => "neg-double",
        0x81 => "int-to-long",
        0x82 => "int-to-float",
        0x83 => "int-to-double",
        0x84 => "long-to-int",
        0x85 => "long-to-float",
        0x86 => "long-to-double",
        0x87 => "float-to-int",
        0x88 => "float-to-long",
        0x89 => "float-to-double",
        0x8a => "double-to-int",
        0x8b => "double-to-long",
        0x8c => "double-to-float",
        0x8d => "int-to-byte",
        0x8e => "int-to-char",
        0x8f => "int-to-short",
        0xb0 => "add-int/2addr",
        0xb1 => "sub-int/2addr",
        0xb2 => "mul-int/2addr",
        0xb3 => "div-int/2addr",
        0xb4 => "rem-int/2addr",
        0xb5 => "and-int/2addr",
        0xb6 => "or-int/2addr",
        0xb7 => "xor-int/2addr",
        0xb8 => "shl-int/2addr",
        0xb9 => "shr-int/2addr",
        0xba => "ushr-int/2addr",
        0xbb => "add-long/2addr",
        0xbc => "sub-long/2addr",
        0xbd => "mul-long/2addr",
        0xbe => "div-long/2addr",
        0xbf => "rem-long/2addr",
        0xc0 => "and-long/2addr",
        0xc1 => "or-long/2addr",
        0xc2 => "xor-long/2addr",
        0xc3 => "shl-long/2addr",
        0xc4 => "shr-long/2addr",
        0xc5 => "ushr-long/2addr",
        0xc6 => "add-float/2addr",
        0xc7 => "sub-float/2addr",
        0xc8 => "mul-float/2addr",
        0xc9 => "div-float/2addr",
        0xca => "rem-float/2addr",
        0xcb => "add-double/2addr",
        0xcc => "sub-double/2addr",
        0xcd => "mul-double/2addr",
        0xce => "div-double/2addr",
        0xcf => "rem-double/2addr",
        _ => return None,
    })
}

fn op_11x(op: u8) -> Option<&'static str> {
    Some(match op {
        0x0a => "move-result",
        0x0b => "move-result-wide",
        0x0c => "move-result-object",
        0x0d => "move-exception",
        0x0f => "return",
        0x10 => "return-wide",
        0x11 => "return-object",
        0x1d => "monitor-enter",
        0x1e => "monitor-exit",
        0x27 => "throw",
        _ => return None,
    })
}

fn op_21c_field(op: u8) -> Option<&'static str> {
    Some(match op {
        0x60 => "sget",
        0x61 => "sget-wide",
        0x62 => "sget-object",
        0x63 => "sget-boolean",
        0x64 => "sget-byte",
        0x65 => "sget-char",
        0x66 => "sget-short",
        0x67 => "sput",
        0x68 => "sput-wide",
        0x69 => "sput-object",
        0x6a => "sput-boolean",
        0x6b => "sput-byte",
        0x6c => "sput-char",
        0x6d => "sput-short",
        _ => return None,
    })
}

fn op_22c_field(op: u8) -> Option<&'static str> {
    Some(match op {
        0x52 => "iget",
        0x53 => "iget-wide",
        0x54 => "iget-object",
        0x55 => "iget-boolean",
        0x56 => "iget-byte",
        0x57 => "iget-char",
        0x58 => "iget-short",
        0x59 => "iput",
        0x5a => "iput-wide",
        0x5b => "iput-object",
        0x5c => "iput-boolean",
        0x5d => "iput-byte",
        0x5e => "iput-char",
        0x5f => "iput-short",
        _ => return None,
    })
}

fn op_23x(op: u8) -> Option<&'static str> {
    Some(match op {
        0x2d => "cmpl-float",
        0x2e => "cmpg-float",
        0x2f => "cmpl-double",
        0x30 => "cmpg-double",
        0x31 => "cmp-long",
        0x44 => "aget",
        0x45 => "aget-wide",
        0x46 => "aget-object",
        0x47 => "aget-boolean",
        0x48 => "aget-byte",
        0x49 => "aget-char",
        0x4a => "aget-short",
        0x4b => "aput",
        0x4c => "aput-wide",
        0x4d => "aput-object",
        0x4e => "aput-boolean",
        0x4f => "aput-byte",
        0x50 => "aput-char",
        0x51 => "aput-short",
        0x90 => "add-int",
        0x91 => "sub-int",
        0x92 => "mul-int",
        0x93 => "div-int",
        0x94 => "rem-int",
        0x95 => "and-int",
        0x96 => "or-int",
        0x97 => "xor-int",
        0x98 => "shl-int",
        0x99 => "shr-int",
        0x9a => "ushr-int",
        0x9b => "add-long",
        0x9c => "sub-long",
        0x9d => "mul-long",
        0x9e => "div-long",
        0x9f => "rem-long",
        0xa0 => "and-long",
        0xa1 => "or-long",
        0xa2 => "xor-long",
        0xa3 => "shl-long",
        0xa4 => "shr-long",
        0xa5 => "ushr-long",
        0xa6 => "add-float",
        0xa7 => "sub-float",
        0xa8 => "mul-float",
        0xa9 => "div-float",
        0xaa => "rem-float",
        0xab => "add-double",
        0xac => "sub-double",
        0xad => "mul-double",
        0xae => "div-double",
        0xaf => "rem-double",
        _ => return None,
    })
}

fn op_22s(op: u8) -> Option<&'static str> {
    Some(match op {
        0xd0 => "add-int/lit16",
        0xd1 => "rsub-int",
        0xd2 => "mul-int/lit16",
        0xd3 => "div-int/lit16",
        0xd4 => "rem-int/lit16",
        0xd5 => "and-int/lit16",
        0xd6 => "or-int/lit16",
        0xd7 => "xor-int/lit16",
        _ => return None,
    })
}

fn op_22b(op: u8) -> Option<&'static str> {
    Some(match op {
        0xd8 => "add-int/lit8",
        0xd9 => "rsub-int/lit8",
        0xda => "mul-int/lit8",
        0xdb => "div-int/lit8",
        0xdc => "rem-int/lit8",
        0xdd => "and-int/lit8",
        0xde => "or-int/lit8",
        0xdf => "xor-int/lit8",
        0xe0 => "shl-int/lit8",
        0xe1 => "shr-int/lit8",
        0xe2 => "ushr-int/lit8",
        _ => return None,
    })
}

// --- Access Flags, Descriptors & String Escaping ---

fn format_class_flags(flags: u32) -> String {
    let mut parts = Vec::new();
    if flags & 0x0001 != 0 {
        parts.push("public");
    }
    if flags & 0x0002 != 0 {
        parts.push("private");
    }
    if flags & 0x0004 != 0 {
        parts.push("protected");
    }
    if flags & 0x0008 != 0 {
        parts.push("static");
    }
    if flags & 0x0010 != 0 {
        parts.push("final");
    }
    if flags & 0x0200 != 0 {
        parts.push("interface");
    }
    if flags & 0x0400 != 0 {
        parts.push("abstract");
    }
    if flags & 0x1000 != 0 {
        parts.push("synthetic");
    }
    if flags & 0x2000 != 0 {
        parts.push("annotation");
    }
    if flags & 0x4000 != 0 {
        parts.push("enum");
    }
    parts.join(" ")
}

fn format_field_flags(flags: u32) -> String {
    let mut parts = Vec::new();
    if flags & 0x0001 != 0 {
        parts.push("public");
    }
    if flags & 0x0002 != 0 {
        parts.push("private");
    }
    if flags & 0x0004 != 0 {
        parts.push("protected");
    }
    if flags & 0x0008 != 0 {
        parts.push("static");
    }
    if flags & 0x0010 != 0 {
        parts.push("final");
    }
    if flags & 0x0040 != 0 {
        parts.push("volatile");
    }
    if flags & 0x0080 != 0 {
        parts.push("transient");
    }
    if flags & 0x1000 != 0 {
        parts.push("synthetic");
    }
    if flags & 0x4000 != 0 {
        parts.push("enum");
    }
    parts.join(" ")
}

fn format_method_flags(flags: u32) -> String {
    let mut parts = Vec::new();
    if flags & 0x0001 != 0 {
        parts.push("public");
    }
    if flags & 0x0002 != 0 {
        parts.push("private");
    }
    if flags & 0x0004 != 0 {
        parts.push("protected");
    }
    if flags & 0x0008 != 0 {
        parts.push("static");
    }
    if flags & 0x0010 != 0 {
        parts.push("final");
    }
    if flags & 0x0020 != 0 {
        parts.push("synchronized");
    }
    if flags & 0x0040 != 0 {
        parts.push("bridge");
    }
    if flags & 0x0080 != 0 {
        parts.push("varargs");
    }
    if flags & 0x0100 != 0 {
        parts.push("native");
    }
    if flags & 0x0400 != 0 {
        parts.push("abstract");
    }
    if flags & 0x0800 != 0 {
        parts.push("strictfp");
    }
    if flags & 0x1000 != 0 {
        parts.push("synthetic");
    }
    if flags & 0x0001_0000 != 0 {
        parts.push("constructor");
    }
    if flags & 0x0002_0000 != 0 {
        parts.push("declared-synchronized");
    }
    parts.join(" ")
}

fn split_descriptor(descriptor: &str) -> (String, String) {
    let trimmed = descriptor
        .strip_prefix('L')
        .unwrap_or(descriptor)
        .strip_suffix(';')
        .unwrap_or(descriptor);

    match trimmed.rsplit_once('/') {
        Some((pkg, simple)) => (pkg.replace('/', "."), simple.to_string()),
        None => (String::new(), trimmed.to_string()),
    }
}

fn normalize_class_descriptor(input: &str) -> String {
    let trimmed = input.trim();
    if trimmed.starts_with('L') && trimmed.ends_with(';') {
        trimmed.to_string()
    } else {
        format!("L{};", trimmed.replace('.', "/"))
    }
}

fn escape_smali_string(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for ch in s.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 || c == '\x7f' => {
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out
}

// --- Container Loading (Standalone .dex or .apk/.zip) ---

fn load_dex_entries(
    apk_or_dex_path: &str,
    dex_name_filter: Option<&str>,
) -> Result<Vec<(String, Vec<u8>)>, CoreError> {
    let path = Path::new(apk_or_dex_path);
    let raw = read_file_bytes(path)?;

    if is_dex_bytes(&raw) {
        if raw.len() > MAX_DEX_FILE_BYTES {
            return Err(CoreError::FileTooLarge {
                size: raw.len() as u64,
                limit: MAX_DEX_FILE_BYTES,
            });
        }
        let name = path
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("classes.dex")
            .to_string();
        if let Some(filter) = dex_name_filter {
            if filter != name {
                return Err(CoreError::NotFound(format!(
                    "DEX entry '{filter}' does not match standalone file '{name}'"
                )));
            }
        }
        return Ok(vec![(name, raw)]);
    }

    if is_zip_bytes(&raw) {
        let mut archive = ZipArchive::new(Cursor::new(&raw))
            .map_err(|e| CoreError::Archive(format!("Failed to open APK/ZIP: {e}")))?;
        let names = collect_zip_dex_names(&mut archive, dex_name_filter)?;
        let mut out = Vec::with_capacity(names.len().min(MAX_PREALLOC_ITEMS));
        for name in names {
            let mut entry = archive
                .by_name(&name)
                .map_err(|e| CoreError::Archive(format!("Failed to read '{name}': {e}")))?;
            let bytes =
                security::read_limited(&mut entry, MAX_DEX_FILE_BYTES).map_err(|e| match e {
                    CoreError::Io(io_err) => CoreError::Archive(format!(
                        "Failed to decompress DEX entry '{name}': {io_err}"
                    )),
                    other => other,
                })?;
            out.push((name, bytes));
        }
        return Ok(out);
    }

    Err(CoreError::InvalidInput(format!(
        "File '{apk_or_dex_path}' is neither a valid DEX file nor a ZIP/APK archive"
    )))
}

fn collect_zip_dex_names<R: Read + std::io::Seek>(
    archive: &mut ZipArchive<R>,
    dex_name_filter: Option<&str>,
) -> Result<Vec<String>, CoreError> {
    if archive.len() > MAX_APK_ZIP_ENTRIES {
        return Err(CoreError::Archive(format!(
            "APK/ZIP exceeds maximum entry count ({MAX_APK_ZIP_ENTRIES})"
        )));
    }
    let mut names = Vec::new();
    for i in 0..archive.len() {
        let entry = archive
            .by_index_raw(i)
            .map_err(|e| CoreError::Archive(format!("Failed to inspect ZIP entry #{i}: {e}")))?;
        if entry.is_dir() {
            continue;
        }
        let name = entry
            .name()
            .map_err(|e| CoreError::Archive(format!("Invalid ZIP entry name #{i}: {e}")))?
            .into_owned();
        if let Some(filter) = dex_name_filter {
            if name == filter {
                names.push(name);
            }
        } else if is_classes_dex_entry(&name) {
            names.push(name);
        }
    }

    if names.is_empty() {
        return match dex_name_filter {
            Some(filter) => Err(CoreError::NotFound(format!(
                "DEX entry '{filter}' not found in archive"
            ))),
            None => Err(CoreError::NotFound(
                "No classes*.dex entries found in APK/ZIP archive".to_string(),
            )),
        };
    }

    names.sort_by(|a, b| dex_sort_key(a).cmp(&dex_sort_key(b)));
    Ok(names)
}

fn is_classes_dex_entry(name: &str) -> bool {
    !name.contains('/') && name.starts_with("classes") && name.ends_with(".dex")
}

fn dex_sort_key(name: &str) -> (u32, &str) {
    if name == "classes.dex" {
        return (1, name);
    }
    if let Some(mid) = name
        .strip_prefix("classes")
        .and_then(|s| s.strip_suffix(".dex"))
    {
        if let Ok(n) = mid.parse::<u32>() {
            return (n, name);
        }
    }
    (u32::MAX, name)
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

fn read_file_bytes(path: &Path) -> Result<Vec<u8>, CoreError> {
    if path.as_os_str().is_empty() {
        return Err(CoreError::InvalidInput("Path cannot be empty".to_string()));
    }
    if path.to_string_lossy().contains('\0') {
        return Err(CoreError::InvalidInput(
            "Path cannot contain null bytes".to_string(),
        ));
    }
    let meta = fs::metadata(path).map_err(|e| map_io_err(e, path))?;
    if !meta.is_file() {
        return Err(CoreError::InvalidInput(format!(
            "Expected a regular file: {}",
            path.display()
        )));
    }
    if meta.len() > MAX_APK_CONTAINER_BYTES as u64 {
        return Err(CoreError::FileTooLarge {
            size: meta.len(),
            limit: MAX_APK_CONTAINER_BYTES,
        });
    }
    let file = File::open(path).map_err(|e| map_io_err(e, path))?;
    if !file
        .metadata()
        .map_err(|e| map_io_err(e, path))?
        .is_file()
    {
        return Err(CoreError::InvalidInput(format!(
            "Expected a regular file: {}",
            path.display()
        )));
    }
    security::read_limited(file, MAX_APK_CONTAINER_BYTES)
}

fn check_regular_write_dest(path: &Path) -> Result<Option<fs::Permissions>, CoreError> {
    match fs::symlink_metadata(path) {
        Ok(lmeta) => {
            if lmeta.file_type().is_symlink() {
                return Err(CoreError::PermissionDenied(format!(
                    "Refusing to overwrite symbolic link: {}",
                    path.display()
                )));
            }
            if lmeta.is_dir() {
                return Err(CoreError::InvalidInput(format!(
                    "Target path is a directory: {}",
                    path.display()
                )));
            }
            Ok(Some(lmeta.permissions()))
        }
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(map_io_err(e, path)),
    }
}

fn write_file_atomic_no_symlink(dest_path: &Path, bytes: &[u8]) -> Result<(), CoreError> {
    let existing_perms = check_regular_write_dest(dest_path)?;
    let parent = dest_path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let file_name = dest_path
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|n| !n.is_empty())
        .unwrap_or("output.dex");

    let mut created: Option<(File, PathBuf)> = None;
    for _ in 0..TEMP_WRITE_ATTEMPTS {
        let token = security::generate_random_token_hex(12);
        let candidate = parent.join(format!(".{file_name}.rs_tmp_{token}"));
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
            Err(e) => return Err(map_io_err(e, &candidate)),
        }
    }

    let (mut tmp_file, tmp_path) = created.ok_or_else(|| {
        CoreError::Io(std::io::Error::new(
            ErrorKind::AlreadyExists,
            "Failed to allocate unique temporary DEX file",
        ))
    })?;
    let mut guard = AtomicTempGuard::new(tmp_path.clone());

    tmp_file
        .write_all(bytes)
        .map_err(|e| map_io_err(e, &tmp_path))?;
    tmp_file.flush().map_err(|e| map_io_err(e, &tmp_path))?;
    if let Some(perms) = existing_perms {
        let _ = tmp_file.set_permissions(perms);
    }
    drop(tmp_file);

    check_regular_write_dest(dest_path)?;
    #[cfg(windows)]
    {
        if fs::symlink_metadata(dest_path).is_ok() {
            fs::remove_file(dest_path).map_err(|e| map_io_err(e, dest_path))?;
        }
    }
    fs::rename(&tmp_path, dest_path).map_err(|e| map_io_err(e, dest_path))?;
    guard.disarm();
    Ok(())
}

fn is_dex_bytes(data: &[u8]) -> bool {
    data.len() >= 8 && &data[0..4] == b"dex\n" && data[7] == 0
}

fn is_zip_bytes(data: &[u8]) -> bool {
    data.len() >= 4
        && (&data[0..4] == b"PK\x03\x04"
            || &data[0..4] == b"PK\x05\x06"
            || &data[0..4] == b"PK\x07\x08")
}

// --- Low-Level Binary, LEB128, MUTF-8 & Checksum Helpers ---

fn read_u16(data: &[u8], offset: usize) -> Result<u16, CoreError> {
    let end = offset
        .checked_add(2)
        .ok_or_else(|| CoreError::InvalidInput("DEX offset overflow".to_string()))?;
    let slice = data.get(offset..end).ok_or_else(|| {
        CoreError::InvalidInput(format!(
            "Unexpected EOF reading u16 at offset 0x{offset:x} (len {})",
            data.len()
        ))
    })?;
    Ok(u16::from_le_bytes([slice[0], slice[1]]))
}

fn read_u32(data: &[u8], offset: usize) -> Result<u32, CoreError> {
    let end = offset
        .checked_add(4)
        .ok_or_else(|| CoreError::InvalidInput("DEX offset overflow".to_string()))?;
    let slice = data.get(offset..end).ok_or_else(|| {
        CoreError::InvalidInput(format!(
            "Unexpected EOF reading u32 at offset 0x{offset:x} (len {})",
            data.len()
        ))
    })?;
    Ok(u32::from_le_bytes([slice[0], slice[1], slice[2], slice[3]]))
}

fn read_uleb128(data: &[u8], offset: usize) -> Result<(u32, usize), CoreError> {
    let mut result = 0u32;
    for i in 0..5 {
        let pos = offset
            .checked_add(i)
            .ok_or_else(|| CoreError::InvalidInput("ULEB128 offset overflow".to_string()))?;
        let byte = *data.get(pos).ok_or_else(|| {
            CoreError::InvalidInput(format!("Truncated ULEB128 at offset 0x{pos:x}"))
        })?;
        result |= u32::from(byte & 0x7f) << (i * 7);
        if byte & 0x80 == 0 {
            return Ok((result, i + 1));
        }
    }
    Err(CoreError::InvalidInput(format!(
        "ULEB128 exceeds 5 bytes at offset 0x{offset:x}"
    )))
}

#[allow(dead_code)]
fn read_sleb128(data: &[u8], offset: usize) -> Result<(i32, usize), CoreError> {
    let mut result = 0i32;
    for i in 0..5 {
        let pos = offset
            .checked_add(i)
            .ok_or_else(|| CoreError::InvalidInput("SLEB128 offset overflow".to_string()))?;
        let byte = *data.get(pos).ok_or_else(|| {
            CoreError::InvalidInput(format!("Truncated SLEB128 at offset 0x{pos:x}"))
        })?;
        let shift = i * 7;
        result |= i32::from(byte & 0x7f) << shift;
        if byte & 0x80 == 0 {
            let total_bits = shift + 7;
            if total_bits < 32 && (byte & 0x40) != 0 {
                result |= !0i32 << total_bits;
            }
            return Ok((result, i + 1));
        }
    }
    Err(CoreError::InvalidInput(format!(
        "SLEB128 exceeds 5 bytes at offset 0x{offset:x}"
    )))
}

fn write_uleb128(out: &mut Vec<u8>, mut value: u32) {
    loop {
        let mut byte = (value & 0x7f) as u8;
        value >>= 7;
        if value != 0 {
            byte |= 0x80;
        }
        out.push(byte);
        if value == 0 {
            break;
        }
    }
}

fn decode_mutf8(bytes: &[u8]) -> String {
    let end = bytes.iter().position(|&b| b == 0).unwrap_or(bytes.len());
    let raw = &bytes[..end];

    // Fast path for pure ASCII
    if raw.iter().all(|&b| b < 0x80) {
        return String::from_utf8_lossy(raw).into_owned();
    }

    let mut units: Vec<u16> = Vec::with_capacity(raw.len());
    let mut i = 0;
    while i < raw.len() {
        let b0 = raw[i];
        if b0 < 0x80 {
            units.push(u16::from(b0));
            i += 1;
        } else if (b0 & 0xe0) == 0xc0 && i + 1 < raw.len() {
            let b1 = raw[i + 1];
            let unit = (u16::from(b0 & 0x1f) << 6) | u16::from(b1 & 0x3f);
            units.push(unit);
            i += 2;
        } else if (b0 & 0xf0) == 0xe0 && i + 2 < raw.len() {
            let b1 = raw[i + 1];
            let b2 = raw[i + 2];
            let unit = (u16::from(b0 & 0x0f) << 12)
                | (u16::from(b1 & 0x3f) << 6)
                | u16::from(b2 & 0x3f);
            units.push(unit);
            i += 3;
        } else if (b0 & 0xf8) == 0xf0 && i + 3 < raw.len() {
            // Tolerate standard 4-byte UTF-8 if encountered in non-strict DEX writers
            let cp = (u32::from(b0 & 0x07) << 18)
                | (u32::from(raw[i + 1] & 0x3f) << 12)
                | (u32::from(raw[i + 2] & 0x3f) << 6)
                | u32::from(raw[i + 3] & 0x3f);
            if let Some(ch) = char::from_u32(cp) {
                let mut tmp = [0u16; 2];
                units.extend_from_slice(ch.encode_utf16(&mut tmp));
            } else {
                units.push(0xfffd);
            }
            i += 4;
        } else {
            units.push(0xfffd);
            i += 1;
        }
    }

    String::from_utf16_lossy(&units)
}

fn append_dex_string_item(out: &mut Vec<u8>, s: &str) {
    let utf16_units: Vec<u16> = s.encode_utf16().collect();
    write_uleb128(out, utf16_units.len() as u32);
    for unit in utf16_units {
        if unit == 0 {
            out.push(0xc0);
            out.push(0x80);
        } else if unit < 0x80 {
            out.push(unit as u8);
        } else if unit < 0x0800 {
            out.push(0xc0 | ((unit >> 6) as u8));
            out.push(0x80 | ((unit & 0x3f) as u8));
        } else {
            out.push(0xe0 | ((unit >> 12) as u8));
            out.push(0x80 | (((unit >> 6) & 0x3f) as u8));
            out.push(0x80 | ((unit & 0x3f) as u8));
        }
    }
    out.push(0x00);
}

fn compute_sha1(data: &[u8]) -> [u8; 20] {
    let mut hasher = Sha1::new();
    hasher.update(data);
    hasher.finalize().into()
}

fn compute_adler32(data: &[u8]) -> u32 {
    let mut a: u32 = 1;
    let mut b: u32 = 0;
    for chunk in data.chunks(5552) {
        for &byte in chunk {
            a += u32::from(byte);
            b += a;
        }
        a %= ADLER32_MOD;
        b %= ADLER32_MOD;
    }
    (b << 16) | a
}
