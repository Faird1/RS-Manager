pub mod axml_arsc;
pub mod dex;
pub mod sign;

use crate::error::CoreError;
use crate::models::{
    ApkEditMetaRequest, ApkInfo, ApkSignResult, ArscStringEntry, ArscUpdateItem, DexClassSummary,
    DexStringHit, FileEntry, InstalledAppEntry, OpStats,
};

pub fn inspect_apk(apk_path: &str) -> Result<ApkInfo, CoreError> {
    axml_arsc::inspect_apk(apk_path)
}

/// Decompiles binary Android XML (supports `"app.apk!/AndroidManifest.xml"` or standalone `.xml`).
pub fn decompile_axml(path_or_vfs: &str) -> Result<String, CoreError> {
    axml_arsc::decompile_axml(path_or_vfs)
}

pub fn save_axml_in_apk(
    apk_path: &str,
    entry_name: &str,
    xml_text: &str,
) -> Result<FileEntry, CoreError> {
    axml_arsc::save_axml_in_apk(apk_path, entry_name, xml_text)
}

pub fn edit_apk_metadata(req: &ApkEditMetaRequest) -> Result<ApkSignResult, CoreError> {
    let res = axml_arsc::edit_apk_metadata(req)?;
    if req.auto_sign {
        sign::sign_and_align_apk(&res.output_path, Some(&res.output_path), None, None)
    } else {
        Ok(res)
    }
}

pub fn list_arsc_strings(
    apk_path: &str,
    locale_filter: Option<&str>,
    query: Option<&str>,
) -> Result<Vec<ArscStringEntry>, CoreError> {
    axml_arsc::list_arsc_strings(apk_path, locale_filter, query)
}

pub fn update_arsc_strings(
    apk_path: &str,
    updates: &[ArscUpdateItem],
    auto_sign: bool,
) -> Result<ApkSignResult, CoreError> {
    let res = axml_arsc::update_arsc_strings(apk_path, updates, false)?;
    if auto_sign {
        sign::sign_and_align_apk(apk_path, Some(apk_path), None, None)
    } else {
        Ok(res)
    }
}

pub fn list_dex_classes(
    apk_or_dex_path: &str,
    query: Option<&str>,
) -> Result<Vec<DexClassSummary>, CoreError> {
    dex::list_dex_classes(apk_or_dex_path, query)
}

pub fn disassemble_dex_class(
    apk_or_dex_path: &str,
    dex_name: Option<&str>,
    class_descriptor: &str,
) -> Result<String, CoreError> {
    dex::disassemble_dex_class(apk_or_dex_path, dex_name, class_descriptor)
}

pub fn search_dex_strings(
    apk_or_dex_path: &str,
    query: &str,
    use_regex: bool,
) -> Result<Vec<DexStringHit>, CoreError> {
    dex::search_dex_strings(apk_or_dex_path, query, use_regex)
}

pub fn replace_dex_strings(
    apk_or_dex_path: &str,
    dex_name: Option<&str>,
    find: &str,
    replace: &str,
    auto_sign: bool,
) -> Result<OpStats, CoreError> {
    let stats = dex::replace_dex_strings(apk_or_dex_path, dex_name, find, replace, false)?;
    if auto_sign && stats.processed_files > 0 {
        let lower = apk_or_dex_path.to_ascii_lowercase();
        if lower.ends_with(".apk") || lower.ends_with(".zip") {
            sign::sign_and_align_apk(apk_or_dex_path, Some(apk_or_dex_path), None, None)?;
        }
    }
    Ok(stats)
}

pub fn sign_and_align_apk(
    apk_path: &str,
    output_path: Option<&str>,
    key_pem: Option<&str>,
    cert_pem: Option<&str>,
) -> Result<ApkSignResult, CoreError> {
    sign::sign_and_align_apk(apk_path, output_path, key_pem, cert_pem)
}

pub fn merge_split_apk(
    bundle_path: &str,
    output_apk_path: &str,
    auto_sign: bool,
) -> Result<ApkSignResult, CoreError> {
    sign::merge_split_apk(bundle_path, output_apk_path, auto_sign)
}

pub fn list_installed_apks() -> Result<Vec<InstalledAppEntry>, CoreError> {
    sign::list_installed_apks()
}
