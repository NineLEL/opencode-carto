use regex::Regex;
use serde::{Deserialize, Serialize};
use std::sync::OnceLock;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PresetSpec {
    pub steps: u32,
    pub bytes: u32,
    pub rows: u32,
}

pub fn resolve_preset(preset: Option<&str>) -> PresetSpec {
    match preset {
        Some("tiny") => PresetSpec {
            steps: 10,
            bytes: 384,
            rows: 6,
        },
        Some("quick") => PresetSpec {
            steps: 18,
            bytes: 576,
            rows: 10,
        },
        Some("deep") => PresetSpec {
            steps: 48,
            bytes: 1536,
            rows: 24,
        },
        Some("full") => PresetSpec {
            steps: 64,
            bytes: 2048,
            rows: 32,
        },
        _ => PresetSpec {
            steps: 24,
            bytes: 768,
            rows: 12,
        },
    }
}

pub fn slice_utf8(text: &str, max_bytes: i64) -> String {
    if max_bytes <= 0 || text.is_empty() {
        return String::new();
    }
    let max_bytes = max_bytes as usize;
    if text.len() <= max_bytes {
        return text.to_string();
    }
    let mut end = 0usize;
    for (idx, ch) in text.char_indices() {
        let next = idx + ch.len_utf8();
        if next > max_bytes {
            break;
        }
        end = next;
    }
    text[..end].to_string()
}

pub fn compact_rows(rows: &[String]) -> Vec<String> {
    if rows.len() < 2 {
        return rows.to_vec();
    }
    static ROW_PATH: OnceLock<Regex> = OnceLock::new();
    let re = ROW_PATH.get_or_init(|| {
        Regex::new(r"^(?:D|H|R) ([^:]+?)(?::\d+|/(?: directory)?$)").expect("valid static regex")
    });

    let mut paths: Vec<&str> = Vec::with_capacity(rows.len());
    for r in rows {
        let Some(caps) = re.captures(r) else {
            return rows.to_vec();
        };
        let Some(p) = caps.get(1).map(|m| m.as_str()) else {
            return rows.to_vec();
        };
        paths.push(p);
    }

    let dirs: Vec<&str> = paths
        .iter()
        .map(|p| match p.rfind('/') {
            Some(slash) => &p[..=slash],
            None => "",
        })
        .collect();

    let mut common = dirs[0].to_string();
    for d in &dirs[1..] {
        let mut i = 0usize;
        let a_bytes = common.as_bytes();
        let b_bytes = d.as_bytes();
        while i < a_bytes.len() && i < b_bytes.len() && a_bytes[i] == b_bytes[i] {
            i += 1;
        }
        while i > 0 && !common.is_char_boundary(i) {
            i -= 1;
        }
        let cut = &common[..i];
        common = match cut.rfind('/') {
            Some(slash) => cut[..=slash].to_string(),
            None => String::new(),
        };
        if common.is_empty() {
            break;
        }
    }

    if common.is_empty() || common.encode_utf16().count() < 4 {
        return rows.to_vec();
    }

    let needle = format!(" {common}");
    let stripped: Vec<String> = rows
        .iter()
        .map(|r| r.replacen(&needle, " ./", 1))
        .collect();
    let header = format!("@ {common}");
    let saved = common.len().saturating_sub(2) * rows.len();
    if saved > header.len() + 1 {
        let mut out = Vec::with_capacity(stripped.len() + 1);
        out.push(header);
        out.extend(stripped);
        out
    } else {
        rows.to_vec()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slices_utf8_cleanly() {
        assert_eq!(slice_utf8("🌱abc", 4), "🌱");
        assert_eq!(slice_utf8("🌱abc", 3), "");
        assert_eq!(slice_utf8("🌱abc", 5), "🌱a");
    }

    #[test]
    fn compacts_shared_directory_when_worthwhile() {
        let rows = vec![
            "R src/deep/nested/a.ts:1 calls b".to_string(),
            "R src/deep/nested/b.ts:2 calls c".to_string(),
        ];
        let out = compact_rows(&rows);
        assert_eq!(out[0], "@ src/deep/nested/");
        assert_eq!(out[1], "R ./a.ts:1 calls b");
    }
}
