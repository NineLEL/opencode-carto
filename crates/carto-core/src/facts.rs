use crate::cache::sha256_hex;
use crate::scan::GraphFile;
use serde_json::Value;

const MAX_FACT_BYTES: usize = 64 * 1024;

pub fn fact_identity(root: &str, file: &str) -> String {
    sha256_hex(&format!("syntax-v4\0{root}\0{file}"))
}

pub fn fact_slot(id: &str, limit: usize) -> String {
    let prefix = id.get(..8).unwrap_or("0");
    let num = u64::from_str_radix(prefix, 16).unwrap_or(0);
    let cap = limit.clamp(1, 512) as u64;
    format!("graph/v1/{}", num % cap)
}

pub fn validate_fact_payload(
    raw: &str,
    expected_id: &str,
    file: &str,
    content: &str,
    now: f64,
    max_age: f64,
) -> Option<GraphFile> {
    if raw.encode_utf16().count() > MAX_FACT_BYTES {
        return None;
    }
    let Value::Object(data) = serde_json::from_str::<Value>(raw).ok()? else {
        return None;
    };
    if data.get("id")?.as_str()? != expected_id {
        return None;
    }
    let time = data.get("time")?.as_f64()?;
    if !time.is_finite() || time > now || now - time > max_age {
        return None;
    }
    if data.get("hash")?.as_str()? != sha256_hex(content) {
        return None;
    }
    let graph_val = data.get("graph")?;
    let graph_str = serde_json::to_string(graph_val).ok()?;
    if data.get("checksum")?.as_str()? != sha256_hex(&graph_str) {
        return None;
    }
    let obj = graph_val.as_object()?;
    if obj.get("file")?.as_str()? != file {
        return None;
    }
    let syms = obj.get("symbols")?.as_array()?;
    let calls = obj.get("calls")?.as_array()?;
    let imports = obj.get("imports")?.as_array()?;
    for s in syms {
        let so = s.as_object()?;
        so.get("name")?.as_str()?;
        so.get("line")?.as_i64()?;
    }
    for c in calls {
        let co = c.as_object()?;
        co.get("name")?.as_str()?;
        co.get("owner")?.as_str()?;
        co.get("line")?.as_i64()?;
    }
    for i in imports {
        let io = i.as_object()?;
        io.get("specifier")?.as_str()?;
        io.get("line")?.as_i64()?;
        if io.get("target").is_some_and(|t| !t.is_null()) {
            return None;
        }
    }
    serde_json::from_value::<GraphFile>(graph_val.clone()).ok()
}

pub fn encode_fact_payload(id: &str, content: &str, graph: &Value, now: f64) -> Option<String> {
    let graph_str = serde_json::to_string(graph).ok()?;
    let payload = serde_json::json!({
        "id": id,
        "time": now,
        "hash": sha256_hex(content),
        "graph": graph,
        "checksum": sha256_hex(&graph_str),
    })
    .to_string();
    if payload.len() > MAX_FACT_BYTES {
        None
    } else {
        Some(payload)
    }
}
