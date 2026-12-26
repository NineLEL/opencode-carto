use crate::scan::{ClassInfo, GraphFile};
use std::collections::{HashMap, HashSet, VecDeque};

type Class<'a> = (&'a GraphFile, &'a ClassInfo);
type Key<'a> = (&'a str, &'a str);

fn key<'a>((file, class): Class<'a>) -> Key<'a> {
    (&file.file, &class.name)
}

pub(super) struct Hierarchy<'a>(HashMap<Key<'a>, Vec<Class<'a>>>);

impl<'a> Hierarchy<'a> {
    pub(super) fn new(
        files: &'a [GraphFile],
        resolve: impl Fn(&GraphFile, &str, bool) -> Option<Class<'a>>,
    ) -> Self {
        let mut edges: HashMap<Key<'a>, Vec<Class<'a>>> = HashMap::new();
        for file in files {
            for class in file.classes.iter().flatten() {
                for name in class.parent.iter().chain(&class.contracts) {
                    if let Some(parent) = resolve(file, name, true) {
                        edges.entry(key(parent)).or_default().push((file, class));
                    }
                }
            }
            for (token, implementation) in &file.providers {
                if let Some(parent) = resolve(file, token, true)
                    && let Some(child) = resolve(file, implementation, false)
                {
                    edges.entry(key(parent)).or_default().push(child);
                }
            }
        }
        for children in edges.values_mut() {
            children.sort_unstable_by_key(|c| key(*c));
            children.dedup_by_key(|c| key(*c));
        }
        Self(edges)
    }

    pub(super) fn candidates(&self, file: &'a GraphFile, class: &'a ClassInfo) -> Vec<Class<'a>> {
        let root = key((file, class));
        let mut queue = VecDeque::from([root]);
        let mut seen = HashSet::from([root]);
        let mut result = Vec::new();
        while let Some(current) = queue.pop_front() {
            for &child in self.0.get(&current).into_iter().flatten() {
                if seen.len() >= 65 {
                    return result;
                }
                if seen.insert(key(child)) {
                    queue.push_back(key(child));
                    if child.1.interface != Some(true) {
                        result.push(child);
                    }
                }
            }
        }
        result
    }
}
