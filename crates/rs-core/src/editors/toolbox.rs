use std::fmt::Write as _;

use base64::engine::general_purpose::{
    STANDARD as BASE64_STANDARD, STANDARD_NO_PAD as BASE64_STANDARD_NO_PAD,
    URL_SAFE as BASE64_URL_SAFE, URL_SAFE_NO_PAD as BASE64_URL_SAFE_NO_PAD,
};
use base64::Engine as _;
use md5::Md5;
use sha1::Sha1;
use sha2::{Digest, Sha256};

use crate::error::CoreError;
use crate::models::TextTransformResult;

fn hex_lower(bytes: &[u8]) -> String {
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        let _ = write!(&mut s, "{b:02x}");
    }
    s
}

fn decode_base64_str(input: &str) -> Result<String, CoreError> {
    let cleaned: String = input.chars().filter(|c| !c.is_ascii_whitespace()).collect();
    let bytes = BASE64_STANDARD
        .decode(&cleaned)
        .or_else(|_| BASE64_STANDARD_NO_PAD.decode(&cleaned))
        .or_else(|_| BASE64_URL_SAFE.decode(&cleaned))
        .or_else(|_| BASE64_URL_SAFE_NO_PAD.decode(&cleaned))
        .map_err(|e| CoreError::InvalidInput(format!("Invalid Base64 input: {e}")))?;
    String::from_utf8(bytes)
        .map_err(|e| CoreError::InvalidInput(format!("Decoded Base64 bytes are not valid UTF-8: {e}")))
}

fn decode_hex_str(input: &str) -> Result<String, CoreError> {
    let trimmed = input.trim();
    let without_prefix = trimmed
        .strip_prefix("0x")
        .or_else(|| trimmed.strip_prefix("0X"))
        .unwrap_or(trimmed);
    let cleaned: String = without_prefix
        .chars()
        .filter(|c| !c.is_ascii_whitespace() && *c != ':')
        .collect();
    let raw = cleaned.as_bytes();
    let mut bytes = Vec::with_capacity(raw.len() / 2);
    let mut i = 0;
    while i < raw.len() {
        let Some(&hi_b) = raw.get(i) else {
            break;
        };
        let Some(&lo_b) = raw.get(i + 1) else {
            return Err(CoreError::InvalidInput(
                "Hex input must have an even number of hex digits".to_string(),
            ));
        };
        let hi = hex_nibble(hi_b).ok_or_else(|| {
            CoreError::InvalidInput(format!("Invalid hex digit '{}'", hi_b as char))
        })?;
        let lo = hex_nibble(lo_b).ok_or_else(|| {
            CoreError::InvalidInput(format!("Invalid hex digit '{}'", lo_b as char))
        })?;
        bytes.push((hi << 4) | lo);
        i += 2;
    }
    String::from_utf8(bytes)
        .map_err(|e| CoreError::InvalidInput(format!("Decoded hex bytes are not valid UTF-8: {e}")))
}

fn url_encode_str(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for &b in input.as_bytes() {
        let is_unreserved =
            b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~');
        if is_unreserved {
            out.push(b as char);
        } else {
            let _ = write!(&mut out, "%{b:02X}");
        }
    }
    out
}

fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn url_decode_str(input: &str) -> Result<String, CoreError> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return Err(CoreError::InvalidInput(
                    "Incomplete percent-encoding sequence in URL input".to_string(),
                ));
            }
            let hi = hex_nibble(bytes[i + 1]).ok_or_else(|| {
                CoreError::InvalidInput("Invalid hex digit in URL percent-encoding".to_string())
            })?;
            let lo = hex_nibble(bytes[i + 2]).ok_or_else(|| {
                CoreError::InvalidInput("Invalid hex digit in URL percent-encoding".to_string())
            })?;
            out.push((hi << 4) | lo);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out)
        .map_err(|e| CoreError::InvalidInput(format!("URL-decoded bytes are not valid UTF-8: {e}")))
}

fn unicode_escape_str(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for ch in input.chars() {
        let cp = ch as u32;
        if cp <= 0x7f {
            out.push(ch);
        } else if cp <= 0xffff {
            let _ = write!(&mut out, "\\u{cp:04x}");
        } else {
            // Encode supplementary plane code points as UTF-16 surrogate pairs for Java/JSON/Smali compatibility.
            let mut buf = [0u16; 2];
            for unit in ch.encode_utf16(&mut buf) {
                let _ = write!(&mut out, "\\u{unit:04x}");
            }
        }
    }
    out
}

fn parse_4_hex(bytes: &[u8], offset: usize) -> Result<u16, CoreError> {
    let slice = bytes.get(offset..offset + 4).ok_or_else(|| {
        CoreError::InvalidInput("Incomplete \\uXXXX unicode escape sequence".to_string())
    })?;
    let s = std::str::from_utf8(slice)
        .map_err(|_| CoreError::InvalidInput("Invalid \\uXXXX unicode escape".to_string()))?;
    u16::from_str_radix(s, 16)
        .map_err(|_| CoreError::InvalidInput(format!("Invalid hex digits in \\u{s}")))
}

fn unicode_unescape_str(input: &str) -> Result<String, CoreError> {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0;

    while i < bytes.len() {
        if bytes[i] == b'\\' && i + 1 < bytes.len() && (bytes[i + 1] == b'u' || bytes[i + 1] == b'U')
        {
            if bytes[i + 1] == b'u' && i + 2 < bytes.len() && bytes[i + 2] == b'{' {
                // Support Rust/ES6 style `\u{1F600}` as well.
                let start = i + 3;
                let Some(rel_end) = bytes[start..].iter().position(|&b| b == b'}') else {
                    return Err(CoreError::InvalidInput(
                        "Unterminated \\u{...} unicode escape".to_string(),
                    ));
                };
                let hex_str = std::str::from_utf8(&bytes[start..start + rel_end]).map_err(|_| {
                    CoreError::InvalidInput("Invalid \\u{...} unicode escape".to_string())
                })?;
                if hex_str.is_empty() || hex_str.len() > 6 {
                    return Err(CoreError::InvalidInput(format!(
                        "Invalid unicode code point '\\u{{{hex_str}}}'"
                    )));
                }
                let cp = u32::from_str_radix(hex_str, 16).map_err(|_| {
                    CoreError::InvalidInput(format!("Invalid hex in \\u{{{hex_str}}}"))
                })?;
                let ch = char::from_u32(cp).ok_or_else(|| {
                    CoreError::InvalidInput(format!("Invalid unicode scalar U+{cp:X}"))
                })?;
                out.push(ch);
                i = start + rel_end + 1;
                continue;
            }

            let first = parse_4_hex(bytes, i + 2)?;
            i += 6;

            if (0xd800..=0xdbff).contains(&first) {
                // Expect low surrogate `\uXXXX`
                if i + 6 > bytes.len() || bytes[i] != b'\\' || bytes[i + 1] != b'u' {
                    return Err(CoreError::InvalidInput(format!(
                        "Unpaired high surrogate \\u{first:04x}"
                    )));
                }
                let second = parse_4_hex(bytes, i + 2)?;
                if !(0xdc00..=0xdfff).contains(&second) {
                    return Err(CoreError::InvalidInput(format!(
                        "Expected low surrogate after \\u{first:04x}, got \\u{second:04x}"
                    )));
                }
                let cp = 0x10000 + (((first as u32 - 0xd800) << 10) | (second as u32 - 0xdc00));
                let ch = char::from_u32(cp).ok_or_else(|| {
                    CoreError::InvalidInput(format!("Invalid surrogate pair U+{cp:X}"))
                })?;
                out.push(ch);
                i += 6;
            } else if (0xdc00..=0xdfff).contains(&first) {
                return Err(CoreError::InvalidInput(format!(
                    "Unexpected unpaired low surrogate \\u{first:04x}"
                )));
            } else {
                let ch = char::from_u32(first as u32).ok_or_else(|| {
                    CoreError::InvalidInput(format!("Invalid unicode scalar \\u{first:04x}"))
                })?;
                out.push(ch);
            }
        } else {
            let rest = &input[i..];
            let ch = rest.chars().next().ok_or_else(|| {
                CoreError::InvalidInput("Unexpected UTF-8 boundary error".to_string())
            })?;
            out.push(ch);
            i += ch.len_utf8();
        }
    }

    Ok(out)
}

/// Howard Hinnant's civil-from-days algorithm: converts days since 1970-01-01 to `(year, month, day)`.
fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64; // [0, 146096]
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365; // [0, 399]
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100); // [0, 365]
    let mp = (5 * doy + 2) / 153; // [0, 11]
    let d = doy - (153 * mp + 2) / 5 + 1; // [1, 31]
    let m = if mp < 10 { mp + 3 } else { mp - 9 }; // [1, 12]
    let year = y + if m <= 2 { 1 } else { 0 };
    (year, m as u32, d as u32)
}

fn decode_unix_timestamp(input: &str) -> Result<String, CoreError> {
    let trimmed = input.trim();
    if trimmed.is_empty() {
        return Err(CoreError::InvalidInput(
            "Unix timestamp cannot be empty".to_string(),
        ));
    }
    let raw: i64 = trimmed.parse().map_err(|_| {
        CoreError::InvalidInput(format!(
            "Invalid Unix timestamp '{trimmed}': expected integer seconds or milliseconds"
        ))
    })?;

    // Treat values with magnitude >= 10^11 as epoch milliseconds.
    let (secs, millis) = if raw.unsigned_abs() >= 100_000_000_000 {
        (raw.div_euclid(1000), Some(raw.rem_euclid(1000) as u32))
    } else {
        (raw, None)
    };

    let days = secs.div_euclid(86_400);
    let secs_of_day = secs.rem_euclid(86_400) as u32;
    let hour = secs_of_day / 3600;
    let minute = (secs_of_day % 3600) / 60;
    let second = secs_of_day % 60;

    let (year, month, day) = civil_from_days(days);
    let year_str = if year < 0 {
        format!("-{:04}", year.unsigned_abs())
    } else {
        format!("{year:04}")
    };

    match millis {
        Some(ms) if ms > 0 => Ok(format!(
            "{year_str}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}.{ms:03}Z"
        )),
        _ => Ok(format!(
            "{year_str}-{month:02}-{day:02}T{hour:02}:{minute:02}:{second:02}Z"
        )),
    }
}

/// Applies a developer encoding, hashing, formatting, or timestamp transform to `input`.
pub fn transform_text(input: &str, operation: &str) -> Result<TextTransformResult, CoreError> {
    let op = operation.trim().to_ascii_lowercase();
    let output = match op.as_str() {
        "base64_encode" => BASE64_STANDARD.encode(input.as_bytes()),
        "base64_decode" => decode_base64_str(input)?,
        "hex_encode" => hex_lower(input.as_bytes()),
        "hex_decode" => decode_hex_str(input)?,
        "url_encode" => url_encode_str(input),
        "url_decode" => url_decode_str(input)?,
        "md5" => hex_lower(&Md5::digest(input.as_bytes())),
        "sha1" => hex_lower(&Sha1::digest(input.as_bytes())),
        "sha256" => hex_lower(&Sha256::digest(input.as_bytes())),
        "crc32" => format!("{:08x}", crc32fast::hash(input.as_bytes())),
        "json_pretty" => {
            let val: serde_json::Value = serde_json::from_str(input)
                .map_err(|e| CoreError::InvalidInput(format!("Invalid JSON input: {e}")))?;
            serde_json::to_string_pretty(&val)
                .map_err(|e| CoreError::InvalidInput(format!("Failed to format JSON: {e}")))?
        }
        "json_minify" => {
            let val: serde_json::Value = serde_json::from_str(input)
                .map_err(|e| CoreError::InvalidInput(format!("Invalid JSON input: {e}")))?;
            serde_json::to_string(&val)
                .map_err(|e| CoreError::InvalidInput(format!("Failed to minify JSON: {e}")))?
        }
        "unicode_escape" => unicode_escape_str(input),
        "unicode_unescape" => unicode_unescape_str(input)?,
        "unix_timestamp_decode" => decode_unix_timestamp(input)?,
        _ => {
            return Err(CoreError::InvalidInput(format!(
                "Unsupported transform operation: '{operation}'"
            )));
        }
    };

    let byte_length = output.len();
    Ok(TextTransformResult {
        operation: op,
        output,
        byte_length,
    })
}
