import { expect, test } from "bun:test"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { map } from "../src/map"

const allow = async () => {}

function makeTempProject(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "carto-rust-"))
  for (const [rel, body] of Object.entries(files)) {
    const full = join(dir, rel)
    mkdirSync(join(full, ".."), { recursive: true })
    writeFileSync(full, body)
  }
  return dir
}

test("Rust Cargo workspace supports module resolution, traits, receivers, inline tests, semantics, routes, and errors", async () => {
  const dir = makeTempProject({
    "Cargo.toml": ["[workspace]", 'members = ["crates/*"]'].join("\n"),
    "rustfmt.toml": "max_width = 100\n",
    "rust-toolchain.toml": '[toolchain]\nchannel = "stable"\n',
    "crates/core/Cargo.toml": ["[package]", 'name = "demo-core"', 'version = "0.1.0"'].join("\n"),
    "crates/core/src/lib.rs": [
      "pub mod port;",
      "pub mod store;",
      "pub use crate::port::{Base, Port};",
      "pub use crate::store::{DiskStore, make_store, transform};",
    ].join("\n"),
    "crates/core/src/port.rs": [
      "pub trait Base {",
      "    fn id(&self) -> u32;",
      "}",
      "pub trait Port: Base {",
      "    fn save(&self, data: String) -> String;",
      "}",
    ].join("\n"),
    "crates/core/src/store.rs": [
      "mod inner;",
      "use crate::port::{Base, Port};",
      "use self::inner::Inner;",
      "",
      "pub struct DiskStore {",
      "    pub inner: Inner,",
      "}",
      "",
      "impl DiskStore {",
      "    pub fn new() -> Self {",
      "        DiskStore { inner: Inner::new() }",
      "    }",
      "    pub fn open() {}",
      "}",
      "",
      "impl Base for DiskStore {",
      "    fn id(&self) -> u32 { 1 }",
      "}",
      "",
      "impl Port for DiskStore {",
      "    fn save(&self, data: String) -> String {",
      "        self.inner.flush();",
      "        transform(data)",
      "    }",
      "}",
      "",
      "pub fn make_store() -> DiskStore {",
      "    DiskStore::new()",
      "}",
      "",
      "pub fn transform(input: String) -> String {",
      "    let cleaned = input;",
      "    cleaned",
      "}",
      "",
      "fn dead_helper() {}",
      "",
      "#[cfg(test)]",
      "mod tests {",
      "    use super::*;",
      "",
      "    #[test]",
      "    fn inline_transform_test() {",
      '        let _ = transform("hi".to_string());',
      "    }",
      "}",
    ].join("\n"),
    "crates/core/src/store/inner.rs": [
      "pub struct Inner;",
      "impl Inner {",
      "    pub fn new() -> Self { Inner }",
      "    pub fn flush(&self) {}",
      "}",
    ].join("\n"),
    "crates/core/tests/integration.rs": [
      "use demo_core::transform;",
      "",
      "#[test]",
      "fn external_transform_test() {",
      '    let _ = transform("ext".to_string());',
      "}",
    ].join("\n"),
    "crates/app/Cargo.toml": [
      "[package]",
      'name = "demo-app"',
      'version = "0.1.0"',
      "",
      "[dependencies]",
      'demo-core = { path = "../core" }',
    ].join("\n"),
    "crates/app/src/main.rs": [
      "use demo_core::{DiskStore, Port, make_store, transform as tx};",
      "",
      "#[derive(Parser)]",
      "struct Cli {}",
      "",
      '#[actix_web::get("/health")]',
      "async fn health() {}",
      "",
      "fn router() -> Router {",
      "    Router::new()",
      '        .route("/users", get(list_users).post(create_user))',
      '        .nest("/api", Router::new().route("/orders", delete(del_order)))',
      "}",
      "",
      "pub fn run_dyn(p: &dyn Port, raw: String) -> String {",
      "    p.save(raw)",
      "}",
      "",
      "pub fn run_generic<T: Port>(p: &T, raw: String) -> String {",
      "    p.save(raw)",
      "}",
      "",
      "pub fn process(raw: String) -> String {",
      "    let store = make_store();",
      "    DiskStore::open();",
      "    let _ = store.save(raw.clone());",
      "    let res = tx(raw);",
      "    res",
      "}",
      "",
      "pub fn check_err(ok: Result<(), String>) -> Result<(), String> {",
      "    match ok {",
      "        Ok(()) => {}",
      '        Err(_) => bail!("bad state"),',
      "    }",
      '    Err("explicit".to_string())',
      "}",
      "",
      "#[tokio::main]",
      "async fn main() {",
      '    let _ = process("hello".to_string());',
      "}",
    ].join("\n"),
  })

  try {
    const signal = new AbortController().signal

    // 1. Manifests & Configs
    const layout = await map(dir, { query: "*", intent: "understand", zoom: 0, bytes: 2048 }, allow, signal)
    expect(layout).toContain("D Cargo.toml:1 manifest")
    expect(layout).toContain("D crates/core/Cargo.toml:1 manifest")

    const cfg = await map(dir, { query: "*", intent: "config", bytes: 2048 }, allow, signal)
    expect(cfg).toContain("D Cargo.toml:1 config")
    expect(cfg).toContain("D rustfmt.toml:1 config")
    expect(cfg).toContain("D rust-toolchain.toml:1 config")

    // 2. Dependencies (mod::, crate::, self::, cross-crate path dep)
    const deps = await map(
      dir,
      { query: "*", intent: "dependencies", scope: "crates/app/src/main.rs", bytes: 2048 },
      allow,
      signal,
    )
    expect(deps).toContain("R crates/app/src/main.rs:1 imports crates/core/src/lib.rs")

    const storeDeps = await map(
      dir,
      { query: "*", intent: "dependencies", scope: "crates/core/src/store.rs", bytes: 2048 },
      allow,
      signal,
    )
    expect(storeDeps).toContain("R crates/core/src/store.rs:1 imports crates/core/src/store/inner.rs")
    expect(storeDeps).toContain("R crates/core/src/store.rs:2 imports crates/core/src/port.rs")

    // 3. Callers across crates, barrel re-exports, inline #[test], and tests/*.rs
    const callers = await map(dir, { query: "Who calls transform?", bytes: 4096 }, allow, signal)
    expect(callers).toContain("app/src/main.rs:27 hop=1 process calls crates/core/src/store.rs:transform")
    expect(callers).toContain("core/src/store.rs:23 hop=1 DiskStore.save calls crates/core/src/store.rs:transform")
    expect(callers).toContain(
      "core/src/store.rs:44 hop=1 inline_transform_test tests crates/core/src/store.rs:transform",
    )
    expect(callers).toContain(
      "core/tests/integration.rs:5 hop=1 external_transform_test tests crates/core/src/store.rs:transform",
    )

    // 4. Tests intent finds BOTH inline #[test] and tests/*.rs, excludes production callers
    const testsOnly = await map(dir, { query: "transform", intent: "tests", bytes: 4096 }, allow, signal)
    expect(testsOnly).toContain("src/store.rs:44")
    expect(testsOnly).toContain("tests/integration.rs:5")
    expect(testsOnly).not.toContain("app/src/main.rs")

    // 5. Multi-hop resolved call path across crates
    const pathRes = await map(dir, { query: "main", to: "transform", intent: "path", bytes: 2048 }, allow, signal)
    expect(pathRes).toContain("main.rs:41 hop=1 main calls crates/app/src/main.rs:process")
    expect(pathRes).toContain("main.rs:27 hop=2 process calls crates/core/src/store.rs:transform")

    // 6. Trait polymorphism (`&dyn Port` and `<T: Port>`) & field receiver (`self.inner.flush()`)
    const dynTree = await map(dir, { query: "run_dyn", intent: "call-tree", depth: 2, bytes: 4096 }, allow, signal)
    expect(dynTree).toContain("declared? crates/core/src/port.rs:Port.save")
    expect(dynTree).toContain("possible? crates/core/src/store.rs:DiskStore.save")
    expect(dynTree).toContain("crates/core/src/store/inner.rs:Inner.flush")

    const genCallees = await map(dir, { query: "run_generic", intent: "callees", bytes: 4096 }, allow, signal)
    expect(genCallees).toContain("crates/core/src/port.rs:Port.save")
    expect(genCallees).toContain("crates/core/src/store.rs:DiskStore.save")

    // 7. Cross-crate factory & associated function receivers (`make_store().save()`, `DiskStore::open()`)
    const procCallees = await map(dir, { query: "process", intent: "callees", bytes: 4096 }, allow, signal)
    expect(procCallees).toContain("crates/core/src/store.rs:DiskStore.open")
    expect(procCallees).toContain("crates/core/src/store.rs:DiskStore.save")

    // 8. Unused skips #[test] functions, reports genuine dead private helper
    const unused = await map(dir, { query: "*", intent: "unused", bytes: 4096 }, allow, signal)
    expect(unused).toContain("store.rs:36 unused? dead_helper")
    expect(unused).not.toContain("inline_transform_test")

    // 9. Semantic: definitions, usages, hierarchy, implementations, flow
    const defsJson = JSON.parse(
      await map(
        dir,
        {
          query: "Port",
          intent: "definitions",
          kind: ["trait"],
          exported: true,
          format: "json",
          stats: true,
          bytes: 4096,
        },
        allow,
        signal,
      ),
    )
    expect(defsJson.coverage.resolution).toBe("tree-sitter")
    expect(defsJson.hits).toMatchObject([
      { file: "crates/core/src/port.rs", symbol: "Port", kind: "definition", conf: "R" },
    ])

    const usages = await map(dir, { query: "transform", intent: "usages", bytes: 4096 }, allow, signal)
    expect(usages).toContain("core/src/lib.rs:4 transform exports crates/core/src/store.rs:transform")
    expect(usages).toContain("app/src/main.rs:1 tx imports crates/core/src/store.rs:transform")
    expect(usages).toContain("app/src/main.rs:27 tx calls crates/core/src/store.rs:transform")

    const hier = await map(dir, { query: "Port", intent: "hierarchy", bytes: 4096 }, allow, signal)
    expect(hier).toContain("Port extends crates/core/src/port.rs:Base")
    expect(hier).toContain("Port implemented by crates/core/src/store.rs:DiskStore")

    const impls = await map(dir, { query: "Base", intent: "implementations", depth: 2, bytes: 4096 }, allow, signal)
    expect(impls).toContain("Base extended by crates/core/src/port.rs:Port")
    expect(impls).toContain("Base implemented by crates/core/src/store.rs:DiskStore")

    const flow = await map(
      dir,
      { query: "process", intent: "flow", expression: "raw", depth: 4, bytes: 4096 },
      allow,
      signal,
    )
    expect(flow).toContain("passed to transform (arg 1) crates/core/src/store.rs:input")
    expect(flow).toContain("assigned to crates/core/src/store.rs:cleaned")
    expect(flow).toContain("returned by crates/core/src/store.rs:transform")

    // 10. Routes (Axum fluent + nest, Actix attribute)
    const routes = await map(dir, { query: "*", intent: "routes", bytes: 4096 }, allow, signal)
    expect(routes).toContain("route GET /health")
    expect(routes).toContain("route GET /users")
    expect(routes).toContain("route POST /users")
    expect(routes).toContain("route DELETE /api/orders")

    // 11. Architecture (#[tokio::main], clap #[derive(Parser)])
    const arch = await map(dir, { query: "*", intent: "architecture", bytes: 4096 }, allow, signal)
    expect(arch).toContain("rust entrypoint #[tokio::main]")
    expect(arch).toContain("rust cli clap")

    // 12. Errors (panic stack frame + bail! + Err(...), ignoring match Err(_))
    const errs = await map(
      dir,
      { query: "thread 'main' panicked at crates/app/src/main.rs:34:19: bad state", intent: "error", bytes: 4096 },
      allow,
      signal,
    )
    expect(errs).toContain("main.rs:34 stack frame")
    expect(errs).toContain("main.rs:34 error origin")
    expect(errs).toContain("main.rs:36 error origin")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("dogfood: opencode-carto resolves cross-crate Rust calls between carto-napi and carto-core", async () => {
  const repoRoot = resolve(import.meta.dir, "..")
  const signal = new AbortController().signal

  const callers = await map(
    repoRoot,
    { query: "parse_cargo_toml", intent: "callers", scope: "crates", bytes: 4096 },
    allow,
    signal,
  )
  expect(callers).toContain("R crates/carto-napi/src/lib.rs:")
  expect(callers).toContain("crates/carto-core/src/resolve.rs:parse_cargo_toml")
})
