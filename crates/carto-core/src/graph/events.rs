use crate::scan::{EventInfo, GraphFile};
use std::collections::HashMap;

type Key<'a> = (&'a str, &'a str, &'a str);

fn key<'a>(file: &'a GraphFile, event: &'a EventInfo) -> Option<Key<'a>> {
    if event.imported != Some(true) {
        return Some((&file.file, &event.receiver, &event.event));
    }
    for import in &file.imports {
        if import.type_only == Some(true) || import.reexport == Some(true) {
            continue;
        }
        if let Some(binding) = import
            .bindings
            .iter()
            .flatten()
            .find(|binding| binding.local == event.receiver && binding.type_only != Some(true))
        {
            return Some((import.target.as_deref()?, &binding.original, &event.event));
        }
    }
    None
}

pub(super) struct Listeners<'a>(HashMap<Key<'a>, Vec<String>>);

impl<'a> Listeners<'a> {
    pub(super) fn new(
        files: &'a [GraphFile],
        mut follow: impl FnMut(&str, &str) -> Option<String>,
    ) -> Self {
        let mut listeners: HashMap<Key<'a>, Vec<String>> = HashMap::new();
        for file in files {
            for call in &file.calls {
                let Some(event) = &call.event else { continue };
                if !event.listener || call.reference != Some(true) {
                    continue;
                }
                let Some(identity) = key(file, event) else {
                    continue;
                };
                let target = if let Some(local) = &call.local {
                    Some(super::id(&file.file, local))
                } else {
                    file.imports
                        .iter()
                        .filter(|i| i.type_only != Some(true) && i.reexport != Some(true))
                        .find_map(|i| {
                            let b = i
                                .bindings
                                .as_ref()?
                                .iter()
                                .find(|b| b.type_only != Some(true) && b.local == call.name)?;
                            follow(i.target.as_deref()?, &b.original)
                        })
                };
                if let Some(target) = target {
                    let group = listeners.entry(identity).or_default();
                    if group.len() < 16 && !group.contains(&target) {
                        group.push(target);
                    }
                }
            }
        }
        Self(listeners)
    }

    pub(super) fn targets(&self, file: &'a GraphFile, event: &'a EventInfo) -> &[String] {
        key(file, event)
            .and_then(|k| self.0.get(&k))
            .map(Vec::as_slice)
            .unwrap_or_default()
    }
}
