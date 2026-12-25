use crate::scan::GraphFile;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GraphHit {
    pub file: String,
    pub line: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub col: Option<u32>,
    pub symbol: String,
    pub text: String,
    pub score: i32,
    pub conf: String,
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub hop: Option<u32>,
}

pub fn shortest<T: Clone>(
    roots: &[String],
    mut edges: impl FnMut(&str) -> Vec<T>,
    dest: impl Fn(&T) -> &str,
    goal: impl Fn(&str) -> bool,
    depth: u32,
) -> Vec<T> {
    let mut seen: HashSet<String> = roots.iter().cloned().collect();
    let mut prev: HashMap<String, (String, T)> = HashMap::new();
    let mut frontier: Vec<String> = roots.to_vec();

    for _hop in 0..depth {
        if frontier.is_empty() {
            break;
        }
        let mut next: Vec<String> = Vec::new();
        for key in &frontier {
            for edge in edges(key) {
                let end = dest(&edge).to_string();
                if seen.contains(&end) {
                    continue;
                }
                seen.insert(end.clone());
                prev.insert(end.clone(), (key.clone(), edge));
                if goal(&end) {
                    let mut path: Vec<T> = Vec::new();
                    let mut cur = end;
                    while let Some((p_key, p_edge)) = prev.get(&cur) {
                        path.push(p_edge.clone());
                        cur = p_key.clone();
                    }
                    path.reverse();
                    return path;
                }
                next.push(end);
            }
        }
        frontier = next;
    }
    Vec::new()
}

fn boundary(file: &str) -> String {
    let parts: Vec<&str> = file.split('/').collect();
    if parts.len() == 1 {
        ".".to_string()
    } else if parts.len() > 2 && matches!(parts[0], "src" | "packages" | "apps" | "lib") {
        format!("{}/{}", parts[0], parts[1])
    } else {
        parts[0].to_string()
    }
}

pub fn module_report(
    files: &[GraphFile],
    intent: &str,
    mut matches: impl FnMut(&str) -> bool,
    all: bool,
    depth: u32,
    target_file: Option<&str>,
    to: Option<&str>,
) -> Vec<GraphHit> {
    let mut incoming: HashMap<String, HashSet<String>> = HashMap::new();
    let mut used: HashMap<String, HashSet<String>> = HashMap::new();
    let mut links: HashMap<String, Vec<GraphHit>> = HashMap::new();
    let mut hits: Vec<GraphHit> = Vec::new();

    for f in files {
        let mut edges: Vec<GraphHit> = Vec::new();
        for imp in &f.imports {
            let Some(target) = imp.target.as_deref() else {
                continue;
            };
            incoming
                .entry(target.to_string())
                .or_default()
                .insert(f.file.clone());
            let names = used.entry(target.to_string()).or_default();
            if let Some(bindings) = &imp.bindings {
                for b in bindings {
                    names.insert(b.original.clone());
                }
            }
            let kind = if imp.type_only == Some(true) {
                "type-import"
            } else if imp.reexport == Some(true) {
                "re-exports"
            } else {
                "imports"
            };
            edges.push(GraphHit {
                file: f.file.clone(),
                line: imp.line,
                col: None,
                kind: kind.to_string(),
                symbol: f.file.clone(),
                target: Some(target.to_string()),
                conf: "R".to_string(),
                score: 60,
                hop: None,
                text: format!("R {}:{} {} {}", f.file, imp.line, kind, target),
            });
        }
        links.insert(f.file.clone(), edges);
    }

    if intent == "module-path" {
        let roots: Vec<String> = files
            .iter()
            .filter(|f| match target_file {
                Some(tf) => f.file == tf,
                None => matches(&f.file),
            })
            .map(|f| f.file.clone())
            .collect();
        let route = shortest(
            &roots,
            |k| links.get(k).cloned().unwrap_or_default(),
            |e| e.target.as_deref().unwrap_or(""),
            |k| to.is_some_and(|dest| k == dest),
            depth,
        );
        return route
            .into_iter()
            .enumerate()
            .map(|(i, mut e)| {
                let hop = (i + 1) as u32;
                e.score = 100 - i as i32;
                e.hop = Some(hop);
                let needle = format!(":{} ", e.line);
                let repl = format!(":{} hop={} ", e.line, hop);
                e.text = e.text.replacen(&needle, &repl, 1);
                e
            })
            .collect();
    }

    for f in files {
        if let Some(tf) = target_file
            && tf != f.file
        {
            continue;
        }
        let selected = all || matches(&f.file);
        if intent == "health" && selected {
            let consumers = incoming.get(&f.file).map(|s| s.len()).unwrap_or(0);
            let unresolved = f.imports.iter().filter(|i| i.target.is_none()).count();
            let direct_calls = f
                .calls
                .iter()
                .filter(|c| c.reference != Some(true))
                .count();
            hits.push(GraphHit {
                file: f.file.clone(),
                line: 1,
                col: None,
                kind: "health".to_string(),
                symbol: f.file.clone(),
                target: None,
                conf: "D".to_string(),
                score: (consumers + unresolved) as i32,
                hop: None,
                text: format!(
                    "D {}:1 imports={} consumers={} unresolved={} functions={} calls={}",
                    f.file,
                    f.imports.len(),
                    consumers,
                    unresolved,
                    f.symbols.len(),
                    direct_calls
                ),
            });
        } else if intent == "unused-exports" {
            let names = used.get(&f.file);
            if names.is_some_and(|n| n.contains("*")) {
                continue;
            }
            for sym in &f.symbols {
                if !sym.exported
                    || sym.name.contains('.')
                    || (!selected && !matches(&sym.name))
                    || names.is_some_and(|n| n.contains(&sym.name))
                    || (sym.default && names.is_some_and(|n| n.contains("default")))
                    || sym
                        .aliases
                        .as_ref()
                        .is_some_and(|als| als.iter().any(|a| names.is_some_and(|n| n.contains(a))))
                {
                    continue;
                }
                hits.push(GraphHit {
                    file: f.file.clone(),
                    line: sym.line,
                    col: None,
                    kind: "unused-export".to_string(),
                    symbol: sym.name.clone(),
                    target: None,
                    conf: "H".to_string(),
                    score: 50,
                    hop: None,
                    text: format!("H {}:{} unused export? {}", f.file, sym.line, sym.name),
                });
            }
        } else if intent == "diagram" {
            for edge in links.get(&f.file).into_iter().flatten() {
                let tgt = edge.target.as_deref().unwrap_or("");
                if selected || matches(tgt) {
                    let from_json =
                        serde_json::to_string(&f.file).unwrap_or_else(|_| format!("\"{}\"", f.file));
                    let to_json =
                        serde_json::to_string(tgt).unwrap_or_else(|_| format!("\"{tgt}\""));
                    let mut hit = edge.clone();
                    hit.kind = "dot".to_string();
                    hit.text = format!("R {}:{} {} -> {};", f.file, edge.line, from_json, to_json);
                    hits.push(hit);
                }
            }
        } else if intent == "modules" || intent == "boundaries" {
            for e in links.get(&f.file).into_iter().flatten() {
                let tgt = e.target.as_deref().unwrap_or("");
                if (selected || matches(tgt))
                    && (intent == "modules" || boundary(&f.file) != boundary(tgt))
                {
                    hits.push(e.clone());
                }
            }
        }
    }
    hits
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn boundary_groups_standard_roots() {
        assert_eq!(boundary("app.ts"), ".");
        assert_eq!(boundary("src/core/index.ts"), "src/core");
        assert_eq!(boundary("src/index.ts"), "src");
        assert_eq!(boundary("packages/ui/button.ts"), "packages/ui");
    }
}
