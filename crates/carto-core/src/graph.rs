use crate::modules::{GraphHit, module_report, shortest};
use crate::scan::{CallInfo, GraphFile, SymbolInfo, is_typescript_like};
use regex::Regex;
use std::collections::{HashMap, HashSet};
use std::sync::OnceLock;

mod dispatch;
mod events;

fn is_test_file(path: &str) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)(^|/)(__tests__|tests?|specs?)/|\.(test|spec)\.|_test\.(go|py|rs|gd|luau?)$|(^|/)test_[^/]+\.(py|gd)$")
            .expect("valid static regex")
    })
    .is_match(path)
}

fn is_bench_file(path: &str) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)(^|/)bench(?:marks?)?/").expect("valid static regex"))
        .is_match(path)
}

#[derive(Clone)]
struct Edge {
    from: String,
    to: String,
    file: String,
    call: CallInfo,
    resolved: bool,
    relation: Option<&'static str>,
}

fn id(file: &str, name: &str) -> String {
    format!("{file}:{name}")
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum EdgeProfile {
    Callers,
    Path,
    References,
    Dependents,
    Default,
}

impl EdgeProfile {
    pub fn for_intent(intent: &str) -> Option<Self> {
        match intent {
            "callers" => Some(Self::Callers),
            "path" => Some(Self::Path),
            "references" | "unused" => Some(Self::References),
            "dependents" | "impact" => Some(Self::Dependents),
            "trace" | "callees" | "call-tree" | "tests" | "changed-impact" => Some(Self::Default),
            _ => None,
        }
    }
}

#[derive(Debug, Clone)]
pub struct TermMatcher {
    pub terms: Vec<String>,
    pub mode: String,
    pub strict: bool,
}

impl TermMatcher {
    pub fn matches(&self, text: &str) -> bool {
        if self.terms.is_empty() {
            return false;
        }
        let mut total = 0.0;
        for term in &self.terms {
            let s = crate::scan::score_term(term, text, &self.mode);
            if self.strict && s <= 0.0 {
                return false;
            }
            total += s;
        }
        total > 0.0
    }
}

enum DepRecord {
    Emit {
        file: String,
        line: u32,
        col: u32,
        owner: String,
        target: String,
        target_file: String,
        sym_name: String,
    },
    Receiver {
        file: String,
        line: u32,
        col: u32,
        call_name: String,
        owner_cls: String,
        member: String,
        res_file: String,
        relation: Option<&'static str>,
    },
    Direct {
        file: String,
        line: u32,
        col: u32,
        call_name: String,
        orig_name: String,
        target_name: String,
        to: String,
        known: bool,
        resolved: bool,
    },
}

pub struct CompiledGraph {
    nodes: HashMap<String, (SymbolInfo, String)>,
    outgoing: HashMap<String, Vec<Edge>>,
    incoming: HashMap<String, Vec<Edge>>,
    used: HashSet<String>,
    forward_keys: Vec<String>,
    incoming_keys: Vec<String>,
    dep_records: Vec<DepRecord>,
}

impl CompiledGraph {
    pub fn build(files: &[GraphFile], profile: EdgeProfile) -> Self {
        let intent = match profile {
            EdgeProfile::Callers => "callers",
            EdgeProfile::Path => "path",
            EdgeProfile::References => "references",
            EdgeProfile::Dependents => "dependents",
            EdgeProfile::Default => "trace",
        };
        let collect_deps = profile == EdgeProfile::Dependents;
        let mut dep_records: Vec<DepRecord> = Vec::new();
        let by_file: HashMap<&str, &GraphFile> = files.iter().map(|f| (f.file.as_str(), f)).collect();
        let mut nodes: HashMap<String, (&SymbolInfo, &str)> = HashMap::new();
        let mut by_name: HashMap<String, Vec<String>> = HashMap::new();
        let mut outgoing: HashMap<String, Vec<Edge>> = HashMap::new();
        let mut incoming: HashMap<String, Vec<Edge>> = HashMap::new();

        for f in files {
            for s in &f.symbols {
                let key = id(&f.file, &s.name);
                nodes.insert(key.clone(), (s, f.file.as_str()));
                by_name.entry(s.name.clone()).or_default().push(key);
            }
        }

        let mut export_cache: HashMap<String, Option<String>> = HashMap::new();
        let resolve_export = |file: &str, name: &str| -> Option<String> {
            let mut pending: Vec<(String, String)> = vec![(file.to_string(), name.to_string())];
            let mut seen: HashSet<String> = HashSet::new();
            let mut found: Option<String> = None;
            while let Some((cur_file, cur_name)) = pending.pop() {
                let key = id(&cur_file, &cur_name);
                if !seen.insert(key.clone()) {
                    continue;
                }
                let Some(f) = by_file.get(cur_file.as_str()) else {
                    continue;
                };
                let local: Option<&SymbolInfo> = nodes
                    .get(&key)
                    .filter(|(n, _)| n.named_export.unwrap_or(n.exported))
                    .map(|(n, _)| *n)
                    .or_else(|| {
                        f.symbols.iter().find(|s| {
                            s.aliases
                                .as_ref()
                                .is_some_and(|als| als.iter().any(|a| a == &cur_name))
                                || (cur_name == "default" && s.default)
                        })
                    });
                if let Some(loc) = local {
                    let leaf = id(&f.file, &loc.name);
                    if let Some(ref prev) = found
                        && prev != &leaf
                    {
                        return None;
                    }
                    found = Some(leaf);
                    continue;
                }
                let start = pending.len();
                for imp in &f.imports {
                    if imp.reexport != Some(true) || imp.type_only == Some(true) {
                        continue;
                    }
                    if let Some(binding) = imp.bindings.as_ref().and_then(|bs| {
                        bs.iter()
                            .find(|b| b.type_only != Some(true) && b.local == cur_name)
                    }) {
                        pending.truncate(start);
                        let Some(target) = imp.target.as_deref() else {
                            return None;
                        };
                        if binding.original == "*" {
                            return None;
                        }
                        pending.push((target.to_string(), binding.original.clone()));
                        break;
                    }
                    if cur_name != "default"
                        && let Some(target) = imp.target.as_deref()
                        && imp.bindings.as_ref().is_some_and(|bs| {
                            bs.iter()
                                .any(|b| b.type_only != Some(true) && b.local == "*")
                        })
                    {
                        pending.push((target.to_string(), cur_name.clone()));
                    }
                }
            }
            found
        };
        let mut follow = |file: &str, name: &str| -> Option<String> {
            let root = id(file, name);
            if let Some(cached) = export_cache.get(&root) {
                return cached.clone();
            }
            let res = resolve_export(file, name);
            export_cache.insert(root, res.clone());
            res
        };
        let resolve_class_export =
            |file: &str, export_name: &str, typed: bool| -> Option<(&GraphFile, &crate::scan::ClassInfo)> {
                let mut pending: Vec<(String, String)> =
                    vec![(file.to_string(), export_name.to_string())];
                let mut seen: HashSet<String> = HashSet::new();
                let mut found: Option<(&GraphFile, &crate::scan::ClassInfo)> = None;
                while let Some((cur_file, cur_name)) = pending.pop() {
                    let key = id(&cur_file, &cur_name);
                    if !seen.insert(key) {
                        continue;
                    }
                    let Some(f) = by_file.get(cur_file.as_str()).copied() else {
                        continue;
                    };
                    if let Some(cls) = f.classes.as_ref().and_then(|list| {
                        list.iter()
                            .find(|item| item.exports.iter().any(|e| e == &cur_name))
                    }) {
                        if let Some((prev_f, prev_c)) = found
                            && (prev_f.file != f.file || prev_c.name != cls.name)
                        {
                            return None;
                        }
                        found = Some((f, cls));
                        continue;
                    }
                    let start = pending.len();
                    for imp in &f.imports {
                        if imp.reexport != Some(true) || (!typed && imp.type_only == Some(true)) {
                            continue;
                        }
                        if let Some(binding) = imp.bindings.as_ref().and_then(|bs| {
                            bs.iter()
                                .find(|b| (typed || b.type_only != Some(true)) && b.local == cur_name)
                        }) {
                            pending.truncate(start);
                            let Some(target) = imp.target.as_deref() else {
                                return None;
                            };
                            if binding.original == "*" {
                                return None;
                            }
                            pending.push((target.to_string(), binding.original.clone()));
                            break;
                        }
                        if cur_name != "default"
                            && let Some(target) = imp.target.as_deref()
                            && imp.bindings.as_ref().is_some_and(|bs| {
                                bs.iter()
                                    .any(|b| (typed || b.type_only != Some(true)) && b.local == "*")
                            })
                        {
                            pending.push((target.to_string(), cur_name.clone()));
                        }
                    }
                }
                found
            };
        let resolve_instance_export =
            |file: &str, export_name: &str| -> Option<(&GraphFile, &str)> {
                let mut pending: Vec<(String, String)> =
                    vec![(file.to_string(), export_name.to_string())];
                let mut seen: HashSet<String> = HashSet::new();
                let mut found: Option<(&GraphFile, &str)> = None;
                while let Some((cur_file, cur_name)) = pending.pop() {
                    let key = id(&cur_file, &cur_name);
                    if !seen.insert(key) {
                        continue;
                    }
                    let Some(f) = by_file.get(cur_file.as_str()).copied() else {
                        continue;
                    };
                    if let Some((_, cls_name)) =
                        f.instances.iter().find(|(exp, _)| exp == &cur_name)
                    {
                        if let Some((prev_f, prev_c)) = found
                            && (prev_f.file != f.file || prev_c != cls_name.as_str())
                        {
                            return None;
                        }
                        found = Some((f, cls_name.as_str()));
                        continue;
                    }
                    let start = pending.len();
                    for imp in &f.imports {
                        if imp.reexport != Some(true) || imp.type_only == Some(true) {
                            continue;
                        }
                        if let Some(binding) = imp.bindings.as_ref().and_then(|bs| {
                            bs.iter()
                                .find(|b| b.type_only != Some(true) && b.local == cur_name)
                        }) {
                            pending.truncate(start);
                            let Some(target) = imp.target.as_deref() else {
                                return None;
                            };
                            if binding.original == "*" {
                                return None;
                            }
                            pending.push((target.to_string(), binding.original.clone()));
                            break;
                        }
                        if cur_name != "default"
                            && let Some(target) = imp.target.as_deref()
                            && imp.bindings.as_ref().is_some_and(|bs| {
                                bs.iter()
                                    .any(|b| b.type_only != Some(true) && b.local == "*")
                            })
                        {
                            pending.push((target.to_string(), cur_name.clone()));
                        }
                    }
                }
                found
            };
        let resolve_class = |source: &GraphFile, name: &str, typed: bool| {
            let mut file = by_file.get(source.file.as_str()).copied()?;
            let mut cls = file
                .classes
                .as_ref()
                .and_then(|list| list.iter().find(|item| item.name == name));
            if cls.is_none() {
                let imp = file.imports.iter().find(|i| {
                    i.reexport != Some(true)
                        && (typed || i.type_only != Some(true))
                        && i.bindings.as_ref().is_some_and(|bs| {
                            bs.iter()
                                .any(|b| b.local == name && (typed || b.type_only != Some(true)))
                        })
                })?;
                let original = imp
                    .bindings
                    .as_ref()?
                    .iter()
                    .find(|b| b.local == name)?
                    .original
                    .as_str();
                if original == "*" {
                    return None;
                }
                let target_path = imp.target.as_deref()?;
                let (resolved_file, resolved_cls) =
                    resolve_class_export(target_path, original, typed)?;
                file = resolved_file;
                cls = Some(resolved_cls);
            }
            Some((file, cls?))
        };
        let mut ambient_fields: HashMap<&str, Vec<(&GraphFile, &str, &str)>> = HashMap::new();
        for f in files {
            for cls in f.classes.iter().flatten() {
                for (field_name, field_type) in &cls.fields {
                    ambient_fields
                        .entry(cls.name.as_str())
                        .or_default()
                        .push((f, field_name.as_str(), field_type.as_str()));
                }
            }
        }
        let resolve_field_type =
            |source: &GraphFile, cls_name: &str, field: &str| -> Option<(&GraphFile, String)> {
                let mut seen = HashSet::new();
                let mut pending = Vec::new();
                if let Some(found) = resolve_class(source, cls_name, true) {
                    pending.push(found);
                }
                while let Some((file, cls)) = pending.pop() {
                    if !seen.insert(id(&file.file, &cls.name)) || seen.len() > 32 {
                        continue;
                    }
                    if let Some((_, ty)) = cls.fields.iter().find(|(n, _)| n == field) {
                        return Some((file, ty.clone()));
                    }
                    if let Some(parent) = &cls.parent
                        && let Some(p) = resolve_class(file, parent, true)
                    {
                        pending.push(p);
                    }
                    for contract in cls.contracts.iter().take(16) {
                        if let Some(c) = resolve_class(file, contract, true) {
                            pending.push(c);
                        }
                    }
                }
                if let Some(entries) = ambient_fields.get(cls_name) {
                    let matches: Vec<_> = entries
                        .iter()
                        .filter(|(_, fname, _)| *fname == field)
                        .collect();
                    if matches.len() == 1 {
                        return Some((matches[0].0, matches[0].2.to_string()));
                    }
                }
                None
            };
        let dispatch = dispatch::Hierarchy::new(files, &resolve_class);
        let method_owner =
            |source: &GraphFile, name: &str, method: &str, is_static: bool, typed: bool|
             -> Option<(String, String, String)> {
                let mut seen = HashSet::new();
                let mut pending = vec![resolve_class(source, name, typed)?];
                while let Some((file, cls)) = pending.pop() {
                    if !seen.insert(id(&file.file, &cls.name)) || seen.len() > 64 {
                        continue;
                    }
                    let member = id(&file.file, &format!("{}.{method}", cls.name));
                    if let Some((sym, _)) = nodes.get(&member)
                        && sym.static_member == Some(is_static)
                    {
                        return Some((member, cls.name.clone(), file.file.clone()));
                    }
                    if nodes.contains_key(&member) {
                        let prefix = format!("{}.{method}@", cls.name);
                        if let Some(sym) = file.symbols.iter().find(|s| {
                            s.static_member == Some(is_static) && s.name.starts_with(&prefix)
                        }) {
                            return Some((id(&file.file, &sym.name), cls.name.clone(), file.file.clone()));
                        }
                    }
                    if cls.interface == Some(true) {
                        pending.extend(
                            cls.contracts
                                .iter()
                                .take(16)
                                .filter_map(|p| resolve_class(file, p, true)),
                        );
                    } else if let Some(parent) = &cls.parent {
                        pending.push(resolve_class(file, parent, false)?);
                    }
                }
                None
            };
        let listeners = events::Listeners::new(files, &mut follow);
        let mut used: HashSet<String> = HashSet::new();
        for f in files {
            let mut bindings: HashMap<&str, (Option<&str>, &str)> = HashMap::new();
            for imp in &f.imports {
                if imp.reexport == Some(true) || imp.type_only == Some(true) {
                    continue;
                }
                if let Some(bs) = &imp.bindings {
                    for b in bs {
                        if b.type_only != Some(true) {
                            bindings.insert(
                                b.local.as_str(),
                                (imp.target.as_deref(), b.original.as_str()),
                            );
                        }
                    }
                }
            }
            for c in &f.calls {
                if let Some(event) = &c.event
                    && !event.listener
                    && !matches!(intent, "references" | "path")
                {
                    for target in listeners.targets(f, event) {
                        let Some((sym, path)) = nodes.get(target) else {
                            continue;
                        };
                        let edge = Edge {
                            relation: Some("emits"),
                            from: id(&f.file, &c.owner),
                            to: target.clone(),
                            file: f.file.clone(),
                            call: c.clone(),
                            resolved: false,
                        };
                        incoming.entry(target.clone()).or_default().push(edge.clone());
                        outgoing.entry(edge.from.clone()).or_default().push(edge);
                        used.insert(target.clone());
                        if collect_deps {
                            dep_records.push(DepRecord::Emit {
                                file: f.file.clone(),
                                line: c.line,
                                col: c.col,
                                owner: c.owner.clone(),
                                target: target.clone(),
                                target_file: (*path).to_string(),
                                sym_name: sym.name.clone(),
                            });
                        }
                    }
                }
                let lookup_key = c
                    .class_name
                    .as_deref()
                    .or(c.receiver.as_deref())
                    .unwrap_or(c.name.as_str());
                let binding = bindings.get(lookup_key).copied();
                if intent == "callers" && c.construct == Some(true) {
                    continue;
                }
                if c.reference == Some(true) && intent != "references" {
                    continue;
                }
                if c.receiver.is_some()
                    && (c.local.is_none() || c.annotated == Some(true))
                    && (c.class_name.is_some() || binding.map(|(_, o)| o) != Some("*"))
                {
                    let (mut source, mut target_cls): (&GraphFile, String) =
                        if let Some(chain) = &c.property_path {
                            let Some(root_cls) = c.class_name.as_deref() else {
                                continue;
                            };
                            let mut cur_file = f;
                            let mut cur_cls = root_cls.to_string();
                            let mut ok = true;
                            for prop in chain {
                                let Some((next_file, next_cls)) =
                                    resolve_field_type(cur_file, &cur_cls, prop)
                                else {
                                    ok = false;
                                    break;
                                };
                                cur_file = next_file;
                                cur_cls = next_cls;
                            }
                            if !ok {
                                continue;
                            }
                            (cur_file, cur_cls)
                        } else if let Some(factory) = &c.factory {
                            if let Some((cls_local, method_name)) = factory.split_once('.') {
                                let Some((member, owner_cls, res_file)) =
                                    method_owner(f, cls_local, method_name, true, false)
                                else {
                                    continue;
                                };
                                let ret =
                                    nodes.get(&member).and_then(|(s, _)| s.return_type.clone());
                                let Some(name) = ret.or_else(|| {
                                    (method_name == "getInstance").then_some(owner_cls)
                                }) else {
                                    continue;
                                };
                                (by_file[res_file.as_str()], name)
                            } else {
                                let Some((Some(path), orig)) = bindings.get(factory.as_str())
                                else {
                                    continue;
                                };
                                let Some(key) = follow(path, orig) else { continue };
                                let Some((sym, path)) = nodes.get(&key) else { continue };
                                let Some(name) = sym.return_type.clone() else { continue };
                                (by_file[path], name)
                            }
                        } else {
                            (
                                f,
                                c.class_name
                                    .as_deref()
                                    .or(c.receiver.as_deref())
                                    .unwrap_or("")
                                    .to_string(),
                            )
                        };
                    let mut is_static = c
                        .static_access
                        .unwrap_or(c.class_name.is_none() && c.factory.is_none());
                    let typed = c.annotated == Some(true);
                    let declared = match method_owner(source, &target_cls, &c.name, is_static, typed)
                    {
                        Some(hit) => hit,
                        None if is_static && c.class_name.is_none() && c.factory.is_none() => {
                            let inst = if let Some((Some(tgt), orig)) = binding {
                                resolve_instance_export(tgt, orig)
                            } else {
                                f.instances
                                    .iter()
                                    .find(|(exp, _)| exp == &target_cls)
                                    .map(|(_, cls)| (f, cls.as_str()))
                            };
                            let Some((inst_file, inst_cls)) = inst else { continue };
                            let Some(hit) = method_owner(inst_file, inst_cls, &c.name, false, false)
                            else {
                                continue;
                            };
                            source = inst_file;
                            target_cls = inst_cls.to_string();
                            is_static = false;
                            hit
                        }
                        None => continue,
                    };
                    let mut targets = vec![(declared, typed.then_some("declared"))];
                    if typed
                        && !is_static
                        && intent != "references"
                        && let Some((file, cls)) = resolve_class(source, &target_cls, true)
                    {
                        for (child_file, child) in dispatch.candidates(file, cls) {
                            if let Some(candidate) =
                                method_owner(child_file, &child.name, &c.name, false, false)
                                && !targets.iter().any(|(other, _)| other.0 == candidate.0)
                            {
                                targets.push((candidate, Some("possible")));
                                if targets.len() == 9 {
                                    break;
                                }
                            }
                        }
                    }
                    for ((member, owner_cls, res_file), relation) in targets {
                        let edge = Edge {
                            relation,
                            from: id(&f.file, &c.owner),
                            to: member.clone(),
                            file: f.file.clone(),
                            call: c.clone(),
                            resolved: false,
                        };
                        incoming.entry(member.clone()).or_default().push(edge.clone());
                        outgoing.entry(edge.from.clone()).or_default().push(edge);
                        used.insert(member.clone());
                        if collect_deps {
                            dep_records.push(DepRecord::Receiver {
                                file: f.file.clone(),
                                line: c.line,
                                col: c.col,
                                call_name: c.name.clone(),
                                owner_cls,
                                member,
                                res_file,
                                relation,
                            });
                        }
                    }
                    continue;
                }
                if c.class_name.is_some() && c.local.is_none() {
                    continue;
                }
                let name = if let Some((_, orig)) = binding
                    && c.receiver.is_none()
                {
                    orig
                } else {
                    c.name.as_str()
                };
                let local_key = id(&f.file, name);
                let known: Option<String> = if let Some(ref loc) = c.local {
                    Some(id(&f.file, loc))
                } else if let Some((tgt, _)) = binding {
                    tgt.and_then(|t| follow(t, name))
                } else if !is_typescript_like(&f.file) && nodes.contains_key(&local_key) {
                    Some(local_key)
                } else {
                    None
                };
                let candidates = by_name.get(name);
                let to = if let Some(ref k) = known {
                    k.clone()
                } else if let Some((Some(tgt), _)) = binding {
                    id(tgt, name)
                } else if binding.is_none() && candidates.is_some_and(|v| v.len() == 1) {
                    candidates.unwrap()[0].clone()
                } else {
                    id("?", name)
                };
                let resolved = known.is_some()
                    && (is_typescript_like(&f.file) || binding.is_some_and(|(t, _)| t.is_some()));
                let edge = Edge {
                    relation: c.event.as_ref().filter(|e| e.listener).map(|_| "registers"),
                    from: id(&f.file, &c.owner),
                    to: to.clone(),
                    file: f.file.clone(),
                    call: c.clone(),
                    resolved,
                };
                incoming.entry(to.clone()).or_default().push(edge.clone());
                outgoing.entry(edge.from.clone()).or_default().push(edge);
                used.insert(to.clone());
                if collect_deps {
                    let target_name = nodes
                        .get(&to)
                        .map(|(n, _)| n.name.clone())
                        .unwrap_or_else(|| name.to_string());
                    dep_records.push(DepRecord::Direct {
                        file: f.file.clone(),
                        line: c.line,
                        col: c.col,
                        call_name: c.name.clone(),
                        orig_name: name.to_string(),
                        target_name,
                        to,
                        known: known.is_some(),
                        resolved,
                    });
                }
            }
        }

        let mut forward_keys: Vec<String> = outgoing.keys().cloned().collect();
        forward_keys.sort();
        let mut incoming_keys: Vec<String> = incoming.keys().cloned().collect();
        incoming_keys.sort();
        let owned_nodes: HashMap<String, (SymbolInfo, String)> = nodes
            .into_iter()
            .map(|(k, (s, file))| (k, (s.clone(), file.to_string())))
            .collect();
        Self {
            nodes: owned_nodes,
            outgoing,
            incoming,
            used,
            forward_keys,
            incoming_keys,
            dep_records,
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn query(
        &self,
        files: &[GraphFile],
        intent: &str,
        mut matches: impl FnMut(&str) -> bool,
        depth: u32,
        changed: &HashSet<String>,
        wildcard: bool,
        target_file: Option<&str>,
        kinds: &HashSet<String>,
        exported_only: bool,
        options: &AnalyzeOptions<'_>,
    ) -> Vec<GraphHit> {
        let mut hits: Vec<GraphHit> = Vec::new();
        if intent == "dependents" || intent == "impact" {
            let tf_prefix = target_file.map(|tf| format!("{tf}:"));
            for rec in &self.dep_records {
                match rec {
                    DepRecord::Emit {
                        file,
                        line,
                        col,
                        owner,
                        target,
                        target_file: rec_tf,
                        sym_name,
                    } => {
                        if target_file.is_none_or(|tf| tf == rec_tf.as_str())
                            && (wildcard || matches(sym_name))
                        {
                            hits.push(GraphHit {
                                file: file.clone(),
                                line: *line,
                                col: Some(*col),
                                symbol: owner.clone(),
                                kind: "emits".into(),
                                target: Some(target.clone()),
                                conf: "H".into(),
                                score: 42,
                                hop: None,
                                text: format!("H {file}:{line} emits? {target}"),
                            });
                        }
                    }
                    DepRecord::Receiver {
                        file,
                        line,
                        col,
                        call_name,
                        owner_cls,
                        member,
                        res_file,
                        relation,
                    } => {
                        if target_file.is_none_or(|tf| tf == res_file.as_str())
                            && (wildcard
                                || matches(call_name)
                                || matches(&format!("{owner_cls}.{call_name}")))
                        {
                            hits.push(GraphHit {
                                file: file.clone(),
                                line: *line,
                                col: Some(*col),
                                symbol: call_name.clone(),
                                kind: relation.unwrap_or("call").to_string(),
                                target: Some(member.clone()),
                                conf: "H".to_string(),
                                score: 42,
                                hop: None,
                                text: format!(
                                    "H {file}:{line} {}? {member}",
                                    relation.unwrap_or("calls")
                                ),
                            });
                        }
                    }
                    DepRecord::Direct {
                        file,
                        line,
                        col,
                        call_name,
                        orig_name,
                        target_name,
                        to,
                        known,
                        resolved,
                    } => {
                        if tf_prefix
                            .as_deref()
                            .is_none_or(|pfx| to.starts_with(pfx))
                            && (wildcard || matches(target_name) || matches(call_name))
                        {
                            let test = intent == "impact" && is_test_file(file);
                            let exact_impact = intent == "impact" && *resolved;
                            let conf = if exact_impact { "R" } else { "H" };
                            let verb = if test {
                                if exact_impact { "tests" } else { "tests?" }
                            } else if exact_impact {
                                "calls"
                            } else {
                                "calls?"
                            };
                            let alias = if call_name != orig_name {
                                format!(" as {call_name}")
                            } else {
                                String::new()
                            };
                            hits.push(GraphHit {
                                file: file.clone(),
                                line: *line,
                                col: Some(*col),
                                symbol: call_name.clone(),
                                kind: "call".to_string(),
                                target: Some(to.clone()),
                                conf: conf.to_string(),
                                score: if *known { 66 } else { 42 },
                                hop: None,
                                text: format!("{conf} {file}:{line} {verb} {target_name}{alias}"),
                            });
                        }
                    }
                }
            }
            return hits;
        }
        if intent == "unused" {
            for f in files {
                for n in &f.symbols {
                    let key = id(&f.file, &n.name);
                    if target_file.is_none_or(|tf| tf == f.file)
                        && !n.exported
                        && !n.referenced
                        && !self.used.contains(&key)
                        && (wildcard || matches(&n.name))
                        && !is_test_file(&f.file)
                    {
                        hits.push(GraphHit {
                            file: f.file.clone(),
                            line: n.line,
                            col: None,
                            symbol: n.name.clone(),
                            text: format!("H {}:{} unused? {}", f.file, n.line, n.name),
                            conf: "H".to_string(),
                            kind: "unused".to_string(),
                            score: 50,
                            target: None,
                            hop: None,
                        });
                    }
                }
            }
            return hits;
        }
        let forward = matches!(intent, "callees" | "call-tree" | "path");
        let links = if forward { &self.outgoing } else { &self.incoming };
        let ordered_keys = if forward {
            &self.forward_keys
        } else {
            &self.incoming_keys
        };
        let mut frontier: Vec<String> = ordered_keys
            .iter()
            .filter(|k| {
                let node = self.nodes.get(k.as_str());
                if let Some(tf) = target_file
                    && !k.starts_with(&format!("{tf}:"))
                {
                    return false;
                }
                if exported_only && !node.is_some_and(|(n, _)| n.exported) {
                    return false;
                }
                if !kinds.is_empty() {
                    let nk = node.and_then(|(n, _)| n.kind.as_deref()).unwrap_or("function");
                    if !kinds.contains(nk) {
                        return false;
                    }
                }
                if intent == "changed-impact" {
                    let Some((n, n_file)) = node else {
                        return false;
                    };
                    if !changed.contains(n_file) {
                        return false;
                    }
                    if let Some(ranges) = options.ranges.and_then(|m| m.get(n_file))
                        && let Some(end) = n.end
                        && !ranges.iter().any(|&(a, b)| a <= end && b >= n.line)
                    {
                        return false;
                    }
                    return wildcard || matches(n_file) || matches(&n.name);
                }
                let name = match k.rfind(':') {
                    Some(idx) => &k[idx + 1..],
                    None => k.as_str(),
                };
                let canonical = name.split('@').next().unwrap_or(name);
                let tail = canonical.rsplit('.').next().unwrap_or(canonical);
                wildcard || matches(name) || matches(canonical) || matches(tail)
            })
            .cloned()
            .collect();

        if intent == "path" {
            let route = shortest(
                &frontier,
                |key| {
                    self.outgoing
                        .get(key)
                        .map(|es| es.iter().filter(|e| e.resolved).cloned().collect())
                        .unwrap_or_default()
                },
                |e| e.to.as_str(),
                |key| {
                    if let Some(tf) = options.to_file
                        && !key.starts_with(&format!("{tf}:"))
                    {
                        return false;
                    }
                    let Some((n, _)) = self.nodes.get(key) else {
                        return false;
                    };
                    options.to.is_some_and(|to| {
                        n.name == to || n.name.rsplit('.').next() == Some(to)
                    })
                },
                depth,
            );
            return route
                .into_iter()
                .enumerate()
                .map(|(i, edge)| {
                    let hop = (i + 1) as u32;
                    GraphHit {
                        file: edge.file.clone(),
                        line: edge.call.line,
                        col: Some(edge.call.col),
                        symbol: edge.call.owner.clone(),
                        target: Some(edge.to.clone()),
                        hop: Some(hop),
                        conf: "R".to_string(),
                        kind: "calls".to_string(),
                        score: 100 - i as i32,
                        text: format!(
                            "R {}:{} hop={} {} calls {}",
                            edge.file, edge.call.line, hop, edge.call.owner, edge.to
                        ),
                    }
                })
                .collect();
        }

        if intent == "changed-impact" {
            for f in files {
                if target_file.is_none_or(|tf| tf == f.file)
                    && changed.contains(&f.file)
                    && (wildcard || matches(&f.file))
                {
                    hits.push(GraphHit {
                        file: f.file.clone(),
                        line: 1,
                        col: None,
                        symbol: f.file.clone(),
                        kind: "changed".to_string(),
                        conf: "R".to_string(),
                        score: 105,
                        target: None,
                        hop: None,
                        text: format!("R {}:1 changed", f.file),
                    });
                }
                for imp in &f.imports {
                    if let Some(target) = imp.target.as_deref()
                        && target_file.is_none_or(|tf| tf == target)
                        && changed.contains(target)
                        && (wildcard || matches(target))
                    {
                        hits.push(GraphHit {
                            file: f.file.clone(),
                            line: imp.line,
                            col: None,
                            symbol: target.to_string(),
                            target: Some(target.to_string()),
                            kind: "consumer".to_string(),
                            conf: "R".to_string(),
                            score: 80,
                            hop: None,
                            text: format!("R {}:{} consumes {}", f.file, imp.line, target),
                        });
                    }
                }
            }
        }

        let mut seen: HashSet<String> = HashSet::new();
        let mut uncertain = HashSet::new();
        for hop in 1..=depth {
            if frontier.is_empty() {
                break;
            }
            let mut next: Vec<String> = Vec::new();
            for key in &frontier {
                if !seen.insert(key.clone()) {
                    continue;
                }
                for e in links.get(key).into_iter().flatten() {
                    let destination = if forward { e.to.clone() } else { e.from.clone() };
                    let resolved = e.resolved && !uncertain.contains(key);
                    if !resolved {
                        uncertain.insert(destination.clone());
                    }
                    next.push(destination);
                    let test = is_test_file(&e.file);
                    if intent == "tests" && !test {
                        continue;
                    }
                    let conf = if resolved { "R" } else { "H" };
                    let label = if let Some(relation) = e.relation {
                        relation
                    } else if e.call.reference == Some(true) {
                        "references"
                    } else if test {
                        "tests"
                    } else {
                        "calls"
                    };
                    let external = !e.to.starts_with(&format!("{}:", e.file));
                    let auxiliary = matches!(intent, "callers" | "trace")
                        && (test || is_bench_file(&e.file));
                    let score = 100
                        - (hop as i32) * 5
                        - if resolved { 0 } else { 20 }
                        - if e.relation == Some("possible") { 4 } else { 0 }
                        + if external { 2 } else { 0 }
                        - if auxiliary { 1 } else { 0 };
                    hits.push(GraphHit {
                        file: e.file.clone(),
                        line: e.call.line,
                        col: Some(edge_col(&e.call)),
                        symbol: e.call.owner.clone(),
                        target: Some(e.to.clone()),
                        kind: label.to_string(),
                        conf: conf.to_string(),
                        hop: Some(hop),
                        score,
                        text: format!(
                            "{} {}:{} hop={} {} {}{} {}",
                            conf,
                            e.file,
                            e.call.line,
                            hop,
                            e.call.owner,
                            label,
                            if resolved { "" } else { "?" },
                            e.to
                        ),
                    });
                }
            }
            frontier = next;
        }
        hits
    }
}

fn edge_col(call: &CallInfo) -> u32 {
    call.col
}

pub struct AnalyzeOptions<'a> {
    pub to: Option<&'a str>,
    pub to_file: Option<&'a str>,
    pub ranges: Option<&'a HashMap<String, Vec<(u32, u32)>>>,
}

#[allow(clippy::too_many_arguments)]
pub fn analyze(
    files: &[GraphFile],
    intent: &str,
    mut matches: impl FnMut(&str) -> bool,
    depth: u32,
    changed: &HashSet<String>,
    wildcard: bool,
    target_file: Option<&str>,
    kinds: &HashSet<String>,
    exported_only: bool,
    options: &AnalyzeOptions<'_>,
) -> Vec<GraphHit> {
    if matches!(
        intent,
        "modules" | "diagram" | "module-path" | "boundaries" | "health" | "unused-exports"
    ) {
        return module_report(
            files,
            intent,
            matches,
            wildcard,
            depth,
            target_file,
            options.to_file.or(options.to),
        );
    }

    let by_file: HashMap<&str, &GraphFile> = files.iter().map(|f| (f.file.as_str(), f)).collect();
    let mut nodes: HashMap<String, (&SymbolInfo, &str)> = HashMap::new();
    let mut by_name: HashMap<String, Vec<String>> = HashMap::new();
    let mut outgoing: HashMap<String, Vec<Edge>> = HashMap::new();
    let mut incoming: HashMap<String, Vec<Edge>> = HashMap::new();
    let mut hits: Vec<GraphHit> = Vec::new();

    for f in files {
        for s in &f.symbols {
            let key = id(&f.file, &s.name);
            nodes.insert(key.clone(), (s, f.file.as_str()));
            by_name.entry(s.name.clone()).or_default().push(key);
        }
    }

    let mut export_cache: HashMap<String, Option<String>> = HashMap::new();
    let resolve_export = |file: &str, name: &str| -> Option<String> {
        let mut pending: Vec<(String, String)> = vec![(file.to_string(), name.to_string())];
        let mut seen: HashSet<String> = HashSet::new();
        let mut found: Option<String> = None;
        while let Some((cur_file, cur_name)) = pending.pop() {
            let key = id(&cur_file, &cur_name);
            if !seen.insert(key.clone()) {
                continue;
            }
            let Some(f) = by_file.get(cur_file.as_str()) else {
                continue;
            };
            let local: Option<&SymbolInfo> = nodes
                .get(&key)
                .filter(|(n, _)| n.named_export.unwrap_or(n.exported))
                .map(|(n, _)| *n)
                .or_else(|| {
                    f.symbols.iter().find(|s| {
                        s.aliases
                            .as_ref()
                            .is_some_and(|als| als.iter().any(|a| a == &cur_name))
                            || (cur_name == "default" && s.default)
                    })
                });
            if let Some(loc) = local {
                let leaf = id(&f.file, &loc.name);
                if let Some(ref prev) = found
                    && prev != &leaf
                {
                    return None;
                }
                found = Some(leaf);
                continue;
            }
            let start = pending.len();
            for imp in &f.imports {
                if imp.reexport != Some(true) || imp.type_only == Some(true) {
                    continue;
                }
                if let Some(binding) = imp.bindings.as_ref().and_then(|bs| {
                    bs.iter()
                        .find(|b| b.type_only != Some(true) && b.local == cur_name)
                }) {
                    pending.truncate(start);
                    let Some(target) = imp.target.as_deref() else {
                        return None;
                    };
                    if binding.original == "*" {
                        return None;
                    }
                    pending.push((target.to_string(), binding.original.clone()));
                    break;
                }
                if cur_name != "default"
                    && let Some(target) = imp.target.as_deref()
                    && imp.bindings.as_ref().is_some_and(|bs| {
                        bs.iter()
                            .any(|b| b.type_only != Some(true) && b.local == "*")
                    })
                {
                    pending.push((target.to_string(), cur_name.clone()));
                }
            }
        }
        found
    };

    let mut follow = |file: &str, name: &str| -> Option<String> {
        let root = id(file, name);
        if let Some(cached) = export_cache.get(&root) {
            return cached.clone();
        }
        let res = resolve_export(file, name);
        export_cache.insert(root, res.clone());
        res
    };

    let resolve_class_export = |file: &str, export_name: &str, typed: bool| -> Option<(&GraphFile, &crate::scan::ClassInfo)> {
        let mut pending: Vec<(String, String)> = vec![(file.to_string(), export_name.to_string())];
        let mut seen: HashSet<String> = HashSet::new();
        let mut found: Option<(&GraphFile, &crate::scan::ClassInfo)> = None;
        while let Some((cur_file, cur_name)) = pending.pop() {
            let key = id(&cur_file, &cur_name);
            if !seen.insert(key) {
                continue;
            }
            let Some(f) = by_file.get(cur_file.as_str()).copied() else {
                continue;
            };
            if let Some(cls) = f
                .classes
                .as_ref()
                .and_then(|list| list.iter().find(|item| item.exports.iter().any(|e| e == &cur_name)))
            {
                if let Some((prev_f, prev_c)) = found
                    && (prev_f.file != f.file || prev_c.name != cls.name)
                {
                    return None;
                }
                found = Some((f, cls));
                continue;
            }
            let start = pending.len();
            for imp in &f.imports {
                if imp.reexport != Some(true) || (!typed && imp.type_only == Some(true)) {
                    continue;
                }
                if let Some(binding) = imp.bindings.as_ref().and_then(|bs| {
                    bs.iter()
                        .find(|b| (typed || b.type_only != Some(true)) && b.local == cur_name)
                }) {
                    pending.truncate(start);
                    let Some(target) = imp.target.as_deref() else {
                        return None;
                    };
                    if binding.original == "*" {
                        return None;
                    }
                    pending.push((target.to_string(), binding.original.clone()));
                    break;
                }
                if cur_name != "default"
                    && let Some(target) = imp.target.as_deref()
                    && imp.bindings.as_ref().is_some_and(|bs| {
                        bs.iter()
                            .any(|b| (typed || b.type_only != Some(true)) && b.local == "*")
                    })
                {
                    pending.push((target.to_string(), cur_name.clone()));
                }
            }
        }
        found
    };

    let resolve_instance_export = |file: &str, export_name: &str| -> Option<(&GraphFile, &str)> {
        let mut pending: Vec<(String, String)> = vec![(file.to_string(), export_name.to_string())];
        let mut seen: HashSet<String> = HashSet::new();
        let mut found: Option<(&GraphFile, &str)> = None;
        while let Some((cur_file, cur_name)) = pending.pop() {
            let key = id(&cur_file, &cur_name);
            if !seen.insert(key) {
                continue;
            }
            let Some(f) = by_file.get(cur_file.as_str()).copied() else {
                continue;
            };
            if let Some((_, cls_name)) = f.instances.iter().find(|(exp, _)| exp == &cur_name) {
                if let Some((prev_f, prev_c)) = found
                    && (prev_f.file != f.file || prev_c != cls_name.as_str())
                {
                    return None;
                }
                found = Some((f, cls_name.as_str()));
                continue;
            }
            let start = pending.len();
            for imp in &f.imports {
                if imp.reexport != Some(true) || imp.type_only == Some(true) {
                    continue;
                }
                if let Some(binding) = imp.bindings.as_ref().and_then(|bs| {
                    bs.iter()
                        .find(|b| b.type_only != Some(true) && b.local == cur_name)
                }) {
                    pending.truncate(start);
                    let Some(target) = imp.target.as_deref() else {
                        return None;
                    };
                    if binding.original == "*" {
                        return None;
                    }
                    pending.push((target.to_string(), binding.original.clone()));
                    break;
                }
                if cur_name != "default"
                    && let Some(target) = imp.target.as_deref()
                    && imp.bindings.as_ref().is_some_and(|bs| {
                        bs.iter()
                            .any(|b| b.type_only != Some(true) && b.local == "*")
                    })
                {
                    pending.push((target.to_string(), cur_name.clone()));
                }
            }
        }
        found
    };

    let resolve_class = |source: &GraphFile, name: &str, typed: bool| {
            let mut file = by_file.get(source.file.as_str()).copied()?;
            let mut cls = file
                .classes
                .as_ref()
                .and_then(|list| list.iter().find(|item| item.name == name));
            if cls.is_none() {
                let imp = file.imports.iter().find(|i| {
                    i.reexport != Some(true)
                        && (typed || i.type_only != Some(true))
                        && i.bindings.as_ref().is_some_and(|bs| {
                            bs.iter()
                                .any(|b| b.local == name && (typed || b.type_only != Some(true)))
                        })
                })?;
                let original = imp
                    .bindings
                    .as_ref()?
                    .iter()
                    .find(|b| b.local == name)?
                    .original
                    .as_str();
                if original == "*" {
                    return None;
                }
                let target_path = imp.target.as_deref()?;
                let (resolved_file, resolved_cls) = resolve_class_export(target_path, original, typed)?;
                file = resolved_file;
                cls = Some(resolved_cls);
            }
            Some((file, cls?))
    };
    let mut ambient_fields: HashMap<&str, Vec<(&GraphFile, &str, &str)>> = HashMap::new();
    for f in files {
        for cls in f.classes.iter().flatten() {
            for (field_name, field_type) in &cls.fields {
                ambient_fields
                    .entry(cls.name.as_str())
                    .or_default()
                    .push((f, field_name.as_str(), field_type.as_str()));
            }
        }
    }
    let resolve_field_type =
        |source: &GraphFile, cls_name: &str, field: &str| -> Option<(&GraphFile, String)> {
            let mut seen = HashSet::new();
            let mut pending = Vec::new();
            if let Some(found) = resolve_class(source, cls_name, true) {
                pending.push(found);
            }
            while let Some((file, cls)) = pending.pop() {
                if !seen.insert(id(&file.file, &cls.name)) || seen.len() > 32 {
                    continue;
                }
                if let Some((_, ty)) = cls.fields.iter().find(|(n, _)| n == field) {
                    return Some((file, ty.clone()));
                }
                if let Some(parent) = &cls.parent
                    && let Some(p) = resolve_class(file, parent, true)
                {
                    pending.push(p);
                }
                for contract in cls.contracts.iter().take(16) {
                    if let Some(c) = resolve_class(file, contract, true) {
                        pending.push(c);
                    }
                }
            }
            if let Some(entries) = ambient_fields.get(cls_name) {
                let matches: Vec<_> = entries
                    .iter()
                    .filter(|(_, fname, _)| *fname == field)
                    .collect();
                if matches.len() == 1 {
                    return Some((matches[0].0, matches[0].2.to_string()));
                }
            }
            None
        };
    let dispatch = dispatch::Hierarchy::new(files, &resolve_class);
    let method_owner = |source: &GraphFile, name: &str, method: &str, is_static: bool, typed: bool|
     -> Option<(String, String, String)> {
        let mut seen = HashSet::new();
        let mut pending = vec![resolve_class(source, name, typed)?];
        while let Some((file, cls)) = pending.pop() {
            if !seen.insert(id(&file.file, &cls.name)) || seen.len() > 64 { continue; }
            let member = id(&file.file, &format!("{}.{method}", cls.name));
            if let Some((sym, _)) = nodes.get(&member)
                && sym.static_member == Some(is_static)
            {
                return Some((member, cls.name.clone(), file.file.clone()));
            }
            if nodes.contains_key(&member) {
                let prefix = format!("{}.{method}@", cls.name);
                if let Some(sym) = file.symbols.iter().find(|s| s.static_member == Some(is_static) && s.name.starts_with(&prefix)) {
                    return Some((id(&file.file, &sym.name), cls.name.clone(), file.file.clone()));
                }
            }
            if cls.interface == Some(true) {
                pending.extend(cls.contracts.iter().take(16).filter_map(|p| resolve_class(file, p, true)));
            } else if let Some(parent) = &cls.parent {
                pending.push(resolve_class(file, parent, false)?);
            }
        }
        None
    };

    let listeners = events::Listeners::new(files, &mut follow);
    let mut used: HashSet<String> = HashSet::new();
    for f in files {
        let mut bindings: HashMap<&str, (Option<&str>, &str)> = HashMap::new();
        for imp in &f.imports {
            if imp.reexport == Some(true) || imp.type_only == Some(true) {
                continue;
            }
            if let Some(bs) = &imp.bindings {
                for b in bs {
                    if b.type_only != Some(true) {
                        bindings.insert(b.local.as_str(), (imp.target.as_deref(), b.original.as_str()));
                    }
                }
            }
        }
        for c in &f.calls {
            if let Some(event) = &c.event
                && !event.listener && !matches!(intent, "references" | "path")
            {
                for target in listeners.targets(f, event) {
                    let Some((sym, path)) = nodes.get(target) else { continue };
                    let edge = Edge {
                        relation: Some("emits"),
                        from: id(&f.file, &c.owner), to: target.clone(), file: f.file.clone(),
                        call: c.clone(), resolved: false,
                    };
                    incoming.entry(target.clone()).or_default().push(edge.clone());
                    outgoing.entry(edge.from.clone()).or_default().push(edge);
                    used.insert(target.clone());
                    if matches!(intent, "dependents" | "impact")
                        && target_file.is_none_or(|tf| tf == *path)
                        && (wildcard || matches(&sym.name))
                    {
                        hits.push(GraphHit {
                            file: f.file.clone(), line: c.line, col: Some(c.col), symbol: c.owner.clone(),
                            kind: "emits".into(), target: Some(target.clone()), conf: "H".into(), score: 42,
                            hop: None, text: format!("H {}:{} emits? {}", f.file, c.line, target),
                        });
                    }
                }
            }
            let lookup_key = c
                .class_name
                .as_deref()
                .or(c.receiver.as_deref())
                .unwrap_or(c.name.as_str());
            let binding = bindings.get(lookup_key).copied();
            if intent == "callers" && c.construct == Some(true) {
                continue;
            }
            if c.reference == Some(true) && intent != "references" && intent != "unused" {
                continue;
            }
            if c.receiver.is_some()
                && (c.local.is_none() || c.annotated == Some(true))
                && (c.class_name.is_some() || binding.map(|(_, o)| o) != Some("*"))
            {
                let (mut source, mut target_cls): (&GraphFile, String) =
                    if let Some(chain) = &c.property_path {
                        let Some(root_cls) = c.class_name.as_deref() else {
                            continue;
                        };
                        let mut cur_file = f;
                        let mut cur_cls = root_cls.to_string();
                        let mut ok = true;
                        for prop in chain {
                            let Some((next_file, next_cls)) =
                                resolve_field_type(cur_file, &cur_cls, prop)
                            else {
                                ok = false;
                                break;
                            };
                            cur_file = next_file;
                            cur_cls = next_cls;
                        }
                        if !ok {
                            continue;
                        }
                        (cur_file, cur_cls)
                    } else if let Some(factory) = &c.factory {
                        if let Some((cls_local, method_name)) = factory.split_once('.') {
                            let Some((member, owner_cls, res_file)) =
                                method_owner(f, cls_local, method_name, true, false)
                            else {
                                continue;
                            };
                            let ret = nodes.get(&member).and_then(|(s, _)| s.return_type.clone());
                            let Some(name) = ret.or_else(|| {
                                (method_name == "getInstance").then_some(owner_cls)
                            }) else {
                                continue;
                            };
                            (by_file[res_file.as_str()], name)
                        } else {
                            let Some((Some(path), orig)) = bindings.get(factory.as_str()) else {
                                continue;
                            };
                            let Some(key) = follow(path, orig) else {
                                continue;
                            };
                            let Some((sym, path)) = nodes.get(&key) else {
                                continue;
                            };
                            let Some(name) = sym.return_type.clone() else {
                                continue;
                            };
                            (by_file[path], name)
                        }
                    } else {
                        (
                            f,
                            c.class_name
                                .as_deref()
                                .or(c.receiver.as_deref())
                                .unwrap_or("")
                                .to_string(),
                        )
                    };
                let mut is_static =
                    c.static_access.unwrap_or(c.class_name.is_none() && c.factory.is_none());
                let typed = c.annotated == Some(true);
                let declared = match method_owner(source, &target_cls, &c.name, is_static, typed) {
                    Some(hit) => hit,
                    None if is_static && c.class_name.is_none() && c.factory.is_none() => {
                        let inst = if let Some((Some(tgt), orig)) = binding {
                            resolve_instance_export(tgt, orig)
                        } else {
                            f.instances
                                .iter()
                                .find(|(exp, _)| exp == &target_cls)
                                .map(|(_, cls)| (f, cls.as_str()))
                        };
                        let Some((inst_file, inst_cls)) = inst else {
                            continue;
                        };
                        let Some(hit) = method_owner(inst_file, inst_cls, &c.name, false, false)
                        else {
                            continue;
                        };
                        source = inst_file;
                        target_cls = inst_cls.to_string();
                        is_static = false;
                        hit
                    }
                    None => continue,
                };
                let mut targets = vec![(declared, typed.then_some("declared"))];
                if typed && !is_static && intent != "references"
                    && let Some((file, cls)) = resolve_class(source, &target_cls, true)
                {
                    for (child_file, child) in dispatch.candidates(file, cls) {
                        if let Some(candidate) = method_owner(child_file, &child.name, &c.name, false, false)
                            && !targets.iter().any(|(other, _)| other.0 == candidate.0)
                        {
                            targets.push((candidate, Some("possible")));
                            if targets.len() == 9 { break; }
                        }
                    }
                }
                for ((member, owner, res_file), relation) in targets {
                let edge = Edge {
                    relation,
                    from: id(&f.file, &c.owner),
                    to: member.clone(),
                    file: f.file.clone(),
                    call: c.clone(),
                    resolved: false,
                };
                incoming.entry(member.clone()).or_default().push(edge.clone());
                outgoing.entry(edge.from.clone()).or_default().push(edge);
                used.insert(member.clone());
                if (intent == "dependents" || intent == "impact")
                    && target_file.is_none_or(|tf| tf == res_file)
                    && (wildcard || matches(&c.name) || matches(&format!("{owner}.{}", c.name)))
                {
                    hits.push(GraphHit {
                        file: f.file.clone(),
                        line: c.line,
                        col: Some(c.col),
                        symbol: c.name.clone(),
                        kind: relation.unwrap_or("call").to_string(),
                        target: Some(member.clone()),
                        conf: "H".to_string(),
                        score: 42,
                        hop: None,
                        text: format!("H {}:{} {}? {}", f.file, c.line, relation.unwrap_or("calls"), member),
                    });
                }
                }
                continue;
            }
            if c.class_name.is_some() && c.local.is_none() {
                continue;
            }
            let name = if let Some((_, orig)) = binding
                && c.receiver.is_none()
            {
                orig
            } else {
                c.name.as_str()
            };
            let local_key = id(&f.file, name);
            let known: Option<String> = if let Some(ref loc) = c.local {
                Some(id(&f.file, loc))
            } else if let Some((tgt, _)) = binding {
                tgt.and_then(|t| follow(t, name))
            } else if !is_typescript_like(&f.file) && nodes.contains_key(&local_key) {
                Some(local_key)
            } else {
                None
            };
            let candidates = by_name.get(name);
            let to = if let Some(ref k) = known {
                k.clone()
            } else if let Some((Some(tgt), _)) = binding {
                id(tgt, name)
            } else if binding.is_none() && candidates.is_some_and(|v| v.len() == 1) {
                candidates.unwrap()[0].clone()
            } else {
                id("?", name)
            };
            let resolved = known.is_some()
                && (is_typescript_like(&f.file) || binding.is_some_and(|(t, _)| t.is_some()));
            let edge = Edge {
                relation: c.event.as_ref().filter(|e| e.listener).map(|_| "registers"),
                from: id(&f.file, &c.owner),
                to: to.clone(),
                file: f.file.clone(),
                call: c.clone(),
                resolved,
            };
            incoming.entry(to.clone()).or_default().push(edge.clone());
            outgoing.entry(edge.from.clone()).or_default().push(edge);
            used.insert(to.clone());
            if (intent == "dependents" || intent == "impact")
                && target_file.is_none_or(|tf| to.starts_with(&format!("{tf}:")))
            {
                let target_name = nodes.get(&to).map(|(n, _)| n.name.as_str()).unwrap_or(name);
                if wildcard || matches(target_name) || matches(&c.name) {
                    let test = intent == "impact" && is_test_file(&f.file);
                    let exact_impact = intent == "impact" && resolved;
                    let conf = if exact_impact { "R" } else { "H" };
                    let verb = if test {
                        if exact_impact { "tests" } else { "tests?" }
                    } else if exact_impact {
                        "calls"
                    } else {
                        "calls?"
                    };
                    let alias = if c.name != name {
                        format!(" as {}", c.name)
                    } else {
                        String::new()
                    };
                    hits.push(GraphHit {
                        file: f.file.clone(),
                        line: c.line,
                        col: Some(c.col),
                        symbol: c.name.clone(),
                        kind: "call".to_string(),
                        target: Some(to.clone()),
                        conf: conf.to_string(),
                        score: if known.is_some() { 66 } else { 42 },
                        hop: None,
                        text: format!(
                            "{conf} {}:{} {verb} {target_name}{alias}",
                            f.file,
                            c.line,
                        ),
                    });
                }
            }
        }
    }

    if intent == "dependents" || intent == "impact" {
        return hits;
    }

    if intent == "unused" {
        for f in files {
            for n in &f.symbols {
                let key = id(&f.file, &n.name);
                if target_file.is_none_or(|tf| tf == f.file)
                    && !n.exported
                    && !n.referenced
                    && !used.contains(&key)
                    && (wildcard || matches(&n.name))
                    && !is_test_file(&f.file)
                {
                    hits.push(GraphHit {
                        file: f.file.clone(),
                        line: n.line,
                        col: None,
                        symbol: n.name.clone(),
                        text: format!("H {}:{} unused? {}", f.file, n.line, n.name),
                        conf: "H".to_string(),
                        kind: "unused".to_string(),
                        score: 50,
                        target: None,
                        hop: None,
                    });
                }
            }
        }
        return hits;
    }

    if intent == "cycles" {
        let mut active: HashSet<&str> = HashSet::new();
        let mut done: HashSet<&str> = HashSet::new();
        let mut path: Vec<&str> = Vec::new();
        for f in files {
            let root = f.file.as_str();
            if done.contains(root) {
                continue;
            }
            let mut stack: Vec<(&str, usize)> = vec![(root, 0)];
            while let Some((file, idx)) = stack.last_mut() {
                let file = *file;
                if *idx == 0 {
                    active.insert(file);
                    path.push(file);
                }
                let imp = by_file.get(file).and_then(|gf| gf.imports.get(*idx));
                *idx += 1;
                let Some(imp) = imp else {
                    stack.pop();
                    path.pop();
                    active.remove(file);
                    done.insert(file);
                    continue;
                };
                let Some(target) = imp.target.as_deref() else {
                    continue;
                };
                if imp.type_only == Some(true) || done.contains(target) {
                    continue;
                }
                if !active.contains(target) {
                    stack.push((target, 0));
                } else if let Some(pos) = path.iter().position(|p| *p == target) {
                    let mut cycle: Vec<&str> = path[pos..].to_vec();
                    cycle.push(target);
                    let label = if cycle.len() > 8 {
                        let mut parts: Vec<String> =
                            cycle[..3].iter().map(|s| (*s).to_string()).collect();
                        parts.push(format!("...({})", cycle.len() - 6));
                        parts.extend(cycle[cycle.len() - 3..].iter().map(|s| (*s).to_string()));
                        parts.join(" -> ")
                    } else {
                        cycle.join(" -> ")
                    };
                    if target_file.is_none_or(|tf| cycle.contains(&tf))
                        && (wildcard || cycle.iter().any(|c| matches(c)))
                    {
                        hits.push(GraphHit {
                            file: file.to_string(),
                            line: imp.line,
                            col: None,
                            symbol: target.to_string(),
                            target: Some(target.to_string()),
                            kind: "cycle".to_string(),
                            conf: "R".to_string(),
                            score: 85,
                            hop: None,
                            text: format!("R {}:{} cycle {}", file, imp.line, label),
                        });
                    }
                }
            }
        }
        return hits;
    }

    let forward = matches!(intent, "callees" | "call-tree" | "path");
    let links = if forward { &outgoing } else { &incoming };
    let mut seen: HashSet<String> = HashSet::new();
    // Preserve deterministic insertion order across files -> calls as in JS Map.keys().
    let mut ordered_keys: Vec<String> = Vec::new();
    let mut seen_keys: HashSet<String> = HashSet::new();
    for f in files {
        for c in &f.calls {
            let candidate = if forward {
                id(&f.file, &c.owner)
            } else {
                // Incoming keys are populated in call order; we collect from links below too.
                continue;
            };
            if links.contains_key(&candidate) && seen_keys.insert(candidate.clone()) {
                ordered_keys.push(candidate);
            }
        }
    }
    for k in links.keys() {
        if seen_keys.insert(k.clone()) {
            ordered_keys.push(k.clone());
        }
    }
    ordered_keys.sort();

    let mut frontier: Vec<String> = ordered_keys
        .into_iter()
        .filter(|k| {
            let node = nodes.get(k);
            if let Some(tf) = target_file
                && !k.starts_with(&format!("{tf}:"))
            {
                return false;
            }
            if exported_only && !node.is_some_and(|(n, _)| n.exported) {
                return false;
            }
            if !kinds.is_empty() {
                let nk = node.and_then(|(n, _)| n.kind.as_deref()).unwrap_or("function");
                if !kinds.contains(nk) {
                    return false;
                }
            }
            if intent == "changed-impact" {
                let Some((n, n_file)) = node else {
                    return false;
                };
                if !changed.contains(*n_file) {
                    return false;
                }
                if let Some(ranges) = options.ranges.and_then(|m| m.get(*n_file))
                    && let Some(end) = n.end
                    && !ranges.iter().any(|&(a, b)| a <= end && b >= n.line)
                {
                    return false;
                }
                return wildcard || matches(n_file) || matches(&n.name);
            }
            let name = match k.rfind(':') {
                Some(idx) => &k[idx + 1..],
                None => k.as_str(),
            };
            let canonical = name.split('@').next().unwrap_or(name);
            let tail = canonical.rsplit('.').next().unwrap_or(canonical);
            wildcard || matches(name) || matches(canonical) || matches(tail)
        })
        .collect();

    if intent == "path" {
        let route = shortest(
            &frontier,
            |key| {
                outgoing
                    .get(key)
                    .map(|es| es.iter().filter(|e| e.resolved).cloned().collect())
                    .unwrap_or_default()
            },
            |e| e.to.as_str(),
            |key| {
                if let Some(tf) = options.to_file
                    && !key.starts_with(&format!("{tf}:"))
                {
                    return false;
                }
                let Some((n, _)) = nodes.get(key) else {
                    return false;
                };
                options.to.is_some_and(|to| {
                    n.name == to || n.name.rsplit('.').next() == Some(to)
                })
            },
            depth,
        );
        return route
            .into_iter()
            .enumerate()
            .map(|(i, edge)| {
                let hop = (i + 1) as u32;
                GraphHit {
                    file: edge.file.clone(),
                    line: edge.call.line,
                    col: Some(edge.call.col),
                    symbol: edge.call.owner.clone(),
                    target: Some(edge.to.clone()),
                    hop: Some(hop),
                    conf: "R".to_string(),
                    kind: "calls".to_string(),
                    score: 100 - i as i32,
                    text: format!(
                        "R {}:{} hop={} {} calls {}",
                        edge.file, edge.call.line, hop, edge.call.owner, edge.to
                    ),
                }
            })
            .collect();
    }

    if intent == "changed-impact" {
        for f in files {
            if target_file.is_none_or(|tf| tf == f.file)
                && changed.contains(&f.file)
                && (wildcard || matches(&f.file))
            {
                hits.push(GraphHit {
                    file: f.file.clone(),
                    line: 1,
                    col: None,
                    symbol: f.file.clone(),
                    kind: "changed".to_string(),
                    conf: "R".to_string(),
                    score: 105,
                    target: None,
                    hop: None,
                    text: format!("R {}:1 changed", f.file),
                });
            }
            for imp in &f.imports {
                if let Some(target) = imp.target.as_deref()
                    && target_file.is_none_or(|tf| tf == target)
                    && changed.contains(target)
                    && (wildcard || matches(target))
                {
                    hits.push(GraphHit {
                        file: f.file.clone(),
                        line: imp.line,
                        col: None,
                        symbol: target.to_string(),
                        target: Some(target.to_string()),
                        kind: "consumer".to_string(),
                        conf: "R".to_string(),
                        score: 80,
                        hop: None,
                        text: format!("R {}:{} consumes {}", f.file, imp.line, target),
                    });
                }
            }
        }
    }

    let mut uncertain = HashSet::new();
    for hop in 1..=depth {
        if frontier.is_empty() {
            break;
        }
        let mut next: Vec<String> = Vec::new();
        for key in &frontier {
            if !seen.insert(key.clone()) {
                continue;
            }
            for e in links.get(key).into_iter().flatten() {
                let destination = if forward { e.to.clone() } else { e.from.clone() };
                let resolved = e.resolved && !uncertain.contains(key);
                if !resolved { uncertain.insert(destination.clone()); }
                next.push(destination);
                let test = is_test_file(&e.file);
                if intent == "tests" && !test {
                    continue;
                }
                let conf = if resolved { "R" } else { "H" };
                let label = if let Some(relation) = e.relation {
                    relation
                } else if e.call.reference == Some(true) {
                    "references"
                } else if test {
                    "tests"
                } else {
                    "calls"
                };
                let external = !e.to.starts_with(&format!("{}:", e.file));
                let auxiliary = matches!(intent, "callers" | "trace")
                    && (test || is_bench_file(&e.file));
                let score = 100
                    - (hop as i32) * 5
                    - if resolved { 0 } else { 20 }
                    - if e.relation == Some("possible") { 4 } else { 0 }
                    + if external { 2 } else { 0 }
                    - if auxiliary { 1 } else { 0 };
                hits.push(GraphHit {
                    file: e.file.clone(),
                    line: e.call.line,
                    col: Some(e.call.col),
                    symbol: e.call.owner.clone(),
                    target: Some(e.to.clone()),
                    kind: label.to_string(),
                    conf: conf.to_string(),
                    hop: Some(hop),
                    score,
                    text: format!(
                        "{} {}:{} hop={} {} {}{} {}",
                        conf,
                        e.file,
                        e.call.line,
                        hop,
                        e.call.owner,
                        label,
                        if resolved { "" } else { "?" },
                        e.to
                    ),
                });
            }
        }
        frontier = next;
    }

    hits
}
