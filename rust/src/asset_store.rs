//! Content-addressed raw exchange assets shared with the Python engine.

use crate::{project_store, stl, Result};
use serde_json::{json, Value};
use std::{
    fs::File,
    io::{ErrorKind, Read, Seek, SeekFrom},
    path::{Path, PathBuf},
};

const MAX_BYTES: usize = 32 * 1024 * 1024;
pub const CHUNK_BYTES: usize = 256 * 1024;

fn asset_path(digest: &str) -> Result<PathBuf> {
    if digest.len() != 64
        || !digest
            .bytes()
            .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
    {
        return Err("asset sha256 must be 64 lowercase hexadecimal digits".into());
    }
    Ok(project_store::data_directory()?
        .join("assets")
        .join(format!("{digest}.bin")))
}

fn open_asset(digest: &str) -> Result<File> {
    File::open(asset_path(digest)?).map_err(|e| {
        if e.kind() == ErrorKind::NotFound {
            "asset not found".into()
        } else {
            e.to_string()
        }
    })
}

fn bounded_read(file: File) -> Result<Vec<u8>> {
    let mut data = Vec::new();
    file.take(MAX_BYTES as u64 + 1)
        .read_to_end(&mut data)
        .map_err(|e| e.to_string())?;
    check_size(data.len())?;
    Ok(data)
}

fn check_size(size: usize) -> Result<()> {
    if !(1..=MAX_BYTES).contains(&size) {
        return Err("asset must contain 1 byte to 32 MiB".into());
    }
    Ok(())
}

pub fn read_asset(digest: &str) -> Result<Vec<u8>> {
    let data = bounded_read(open_asset(digest)?)?;
    if stl::sha256_hex(&data) != digest {
        return Err("asset SHA-256 does not match its content".into());
    }
    Ok(data)
}

pub fn store_asset(data: &[u8]) -> Result<Value> {
    check_size(data.len())?;
    let digest = stl::sha256_hex(data);
    if let Err(e) = project_store::publish_bytes(&asset_path(&digest)?, data) {
        if e.kind() == ErrorKind::AlreadyExists {
            read_asset(&digest)?;
        } else {
            return Err(e.to_string());
        }
    }
    Ok(json!({"sha256": digest, "size_bytes": data.len()}))
}

pub fn store_report(report: &Value) -> Result<Value> {
    let raw = serde_json::to_vec(report).map_err(|e| e.to_string())?;
    let assets = raw.chunks(MAX_BYTES).map(store_asset).collect::<Result<Vec<_>>>()?;
    Ok(json!({"encoding":"utf-8", "media_type":"application/json", "size_bytes":raw.len(), "assets":assets}))
}

pub fn store_file(path: &Path) -> Result<Value> {
    store_asset(&bounded_read(File::open(path).map_err(|e| e.to_string())?)?)
}

pub fn store_encoded(text: &str) -> Result<Value> {
    if text.len() > 4 * MAX_BYTES.div_ceil(3) {
        return Err("asset must contain 1 byte to 32 MiB".into());
    }
    let data = stl::base64_decode(text).map_err(|_| "invalid asset base64")?;
    store_asset(&data)
}

pub fn encode(data: &[u8]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut output = String::with_capacity(data.len().div_ceil(3) * 4);
    for chunk in data.chunks(3) {
        let a = chunk[0] as usize;
        let b = chunk.get(1).copied().unwrap_or(0) as usize;
        let c = chunk.get(2).copied().unwrap_or(0) as usize;
        output.push(ALPHABET[a >> 2] as char);
        output.push(ALPHABET[((a & 3) << 4) | (b >> 4)] as char);
        output.push(if chunk.len() >= 2 {
            ALPHABET[((b & 15) << 2) | (c >> 6)] as char
        } else {
            '='
        });
        output.push(if chunk.len() == 3 {
            ALPHABET[c & 63] as char
        } else {
            '='
        });
    }
    output
}

pub fn get_asset(request: &Value) -> Result<Value> {
    let digest = request["sha256"].as_str().ok_or("missing asset sha256")?;
    let bad_range = "asset range requires a nonnegative offset and 1–262144 bytes";
    let offset = request
        .get("offset")
        .map_or(Some(0), Value::as_u64)
        .ok_or(bad_range)?;
    let max_bytes = request
        .get("max_bytes")
        .map_or(Some(CHUNK_BYTES as u64), Value::as_u64)
        .filter(|v| (1..=CHUNK_BYTES as u64).contains(v))
        .ok_or(bad_range)?;
    let mut file = open_asset(digest)?;
    let size = file.metadata().map_err(|e| e.to_string())?.len();
    if !(1..=MAX_BYTES as u64).contains(&size) || offset > size {
        return Err("asset range exceeds its size".into());
    }
    file.seek(SeekFrom::Start(offset))
        .map_err(|e| e.to_string())?;
    let mut chunk = vec![0; max_bytes.min(size - offset) as usize];
    file.read_exact(&mut chunk).map_err(|e| e.to_string())?;
    let end = offset + chunk.len() as u64;
    Ok(json!({
        "sha256": digest, "size_bytes": size, "offset": offset,
        "next_offset": if end < size { Some(end) } else { None },
        "data_base64": encode(&chunk),
    }))
}

pub fn nc_text(input: &Value) -> Result<String> {
    let nc = input.get("nc").filter(|v| !v.is_null());
    let asset = input.get("nc_asset_sha256").filter(|v| !v.is_null());
    match (nc, asset) {
        (Some(value), None) => value
            .as_str()
            .map(str::to_owned)
            .ok_or("invalid NC text".into()),
        (None, Some(value)) => {
            let data = read_asset(value.as_str().ok_or("invalid NC asset sha256")?)?;
            String::from_utf8(data).map_err(|_| "NC asset must contain UTF-8 text".into())
        }
        _ => Err("provide exactly one of nc or nc_asset_sha256".into()),
    }
}

pub fn exchange_asset(cad: &Value) -> Result<Option<String>> {
    let Some(value) = cad.get("exchange_asset_sha256") else {
        return Ok(None);
    };
    let digest = value.as_str().ok_or("invalid CAD asset sha256")?;
    if cad.get("exchange_base64").is_some() || cad["sha256"] != digest {
        return Err("CAD asset reference disagrees with the stored topology".into());
    }
    Ok(Some(encode(&read_asset(digest)?)))
}
