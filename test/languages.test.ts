import { expect, test } from "bun:test"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { extractImports, matchDecl } from "../src/scan"
import { analyze, parseFile, type GraphFile } from "../src/graph"
import { map } from "../src/map"

const allow = async () => {}

function makeTempProject(files: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "carto-lang-"))
  for (const [rel, body] of Object.entries(files)) {
    const full = join(dir, rel)
    mkdirSync(join(full, ".."), { recursive: true })
    writeFileSync(full, body)
  }
  return dir
}

test("Python binds each module alias and ignores commented aliases", () => {
  const imports = extractImports(["import first as a, second as b # , fake as c"], "main.py")
  expect(imports.map((item) => [item.specifier, item.bindings])).toEqual([
    ["first", [{ original: "*", local: "a" }]],
    ["second", [{ original: "*", local: "b" }]],
  ])
})

test("Python single-line grouped imports bind plain and renamed functions", () => {
  const imports = extractImports(["from api import (read, save as write, close) # fake as decoy"], "main.py")
  expect(imports[0].bindings).toEqual([
    { original: "read", local: "read" },
    { original: "save", local: "write" },
    { original: "close", local: "close" },
  ])
})

test("Python caller follows the second module alias to the correct file", () => {
  function parse(file: string, text: string): GraphFile {
    return parseFile(file, file, text.split("\n"), text, false, 16).graph
  }
  const main = parse("main.py", "import first as a, second as b\ndef run():\n    b.save()\n    # a.save()")
  for (const imp of main.imports) imp.target = `${imp.specifier}.py`
  const files = [main, parse("first.py", "def save(): pass"), parse("second.py", "def save(): pass")]
  const hits = analyze(files, "callers", (name) => name === "save", 1, new Set(), false)
  expect(hits).toMatchObject([{ file: "main.py", line: 3, target: "second.py:save", conf: "R" }])
})

for (const [file, line, kind, name, exported] of [
  ["api.rs", "pub const fn size() -> usize { 1 }", "fn", "size", true],
  ["api.rs", "unsafe fn load() {}", "fn", "load", false],
  ["api.rs", 'pub unsafe extern "C" fn start() {}', "fn", "start", true],
  ["api.rs", "const MAX: usize = 1;", "const", "MAX", false],
  ["api.go", "func(s *Store)Save() {}", "func", "Save", true],
  ["api.go", "func (s Store) load() {}", "func", "load", false],
  ["Api.java", "public static void save() {", "function", "save", true],
  ["api.kt", "suspend fun load() {", "function", "load", false],
  ["Combat.luau", "export type DamageInfo = { amount: number }", "type", "DamageInfo", true],
  ["Combat.luau", "function Combat:TakeDamage(amount: number)", "function", "Combat.TakeDamage", true],
  ["Combat.luau", "local function clamp(n: number): number", "function", "clamp", false],
  ["Combat.luau", "Combat.reset = function()", "function", "Combat.reset", true],
  ["player.gd", "class_name Player extends CharacterBody2D", "class", "Player", true],
  ["player.gd", "static func create(id: int) -> Player:", "func", "create", true],
  ["player.gd", "func _ready() -> void:", "func", "_ready", false],
  ["player.gd", "signal health_changed(new_hp: int)", "signal", "health_changed", true],
  ["player.gd", "@export var speed: float = 300.0", "var", "speed", true],
  ["player.gd", '@rpc("any_peer") func sync_state(pos: Vector2) -> void:', "func", "sync_state", true],
] as const) {
  test(`${file} identifies ${line}`, () => {
    expect(matchDecl(line, line, undefined, file)).toMatchObject({ kind, name, exported })
  })
}

test("Roblox Luau project supports Rojo mounts, .luaurc aliases, callers, tests, and errors", async () => {
  const dir = makeTempProject({
    "default.project.json": JSON.stringify({
      name: "ArenaGame",
      tree: {
        $className: "DataModel",
        ReplicatedStorage: {
          Shared: { $path: "src/shared" },
        },
        ServerScriptService: {
          Server: { $path: "src/server" },
        },
      },
    }),
    ".luaurc": JSON.stringify({
      aliases: {
        shared: "src/shared",
      },
    }),
    "wally.toml": '[package]\nname = "demo/arena"\n',
    "src/server/Main.server.luau": [
      'local ReplicatedStorage = game:GetService("ReplicatedStorage")',
      'local Shared = ReplicatedStorage:WaitForChild("Shared")',
      "local Combat = require(Shared.Combat)",
      'local Net = require("@shared/Net")',
      "local Helper = require(script.Parent.Helper)",
      "",
      "local function onHit(player: any, raw: number)",
      "  local dmg = Helper.normalize(raw)",
      "  Combat.ApplyDamage(player, dmg)",
      "  Net.Broadcast(dmg)",
      "end",
    ].join("\n"),
    "src/server/Helper.luau": [
      "local Helper = {}",
      "function Helper.normalize(n: number): number",
      "  return n // 1",
      "end",
      "return Helper",
    ].join("\n"),
    "src/shared/Combat/init.luau": [
      'local Formula = require("@self/Formula")',
      "export type DamageInfo = { amount: number }",
      "local Combat = {}",
      "function Combat.ApplyDamage(target: any, amount: number)",
      '  if amount < 0 then error("negative damage") end',
      "  local final = Formula.scale(amount)",
      "  Combat:TakeDamage(final)",
      "end",
      "function Combat:TakeDamage(final: number)",
      "  return final",
      "end",
      "return Combat",
    ].join("\n"),
    "src/shared/Combat/Formula.luau": [
      "local Formula = {}",
      "function Formula.scale(n: number): number",
      "  return n * 2",
      "end",
      "return Formula",
    ].join("\n"),
    "src/shared/Net.luau": ["local Net = {}", "function Net.Broadcast(payload: any)", "end", "return Net"].join("\n"),
    "src/shared/Combat.spec.luau": [
      'local Combat = require("./Combat")',
      "local function testDamage()",
      "  Combat.ApplyDamage(nil, 10)",
      "end",
    ].join("\n"),
  })

  try {
    const signal = new AbortController().signal

    const layout = await map(dir, { query: "*", intent: "understand", zoom: 0, bytes: 2048 }, allow, signal)
    expect(layout).toContain("D default.project.json:1 manifest")
    expect(layout).toContain("D wally.toml:1 manifest")

    const cfg = await map(dir, { query: "*", intent: "config", bytes: 2048 }, allow, signal)
    expect(cfg).toContain("D .luaurc:1 config")
    expect(cfg).toContain("D default.project.json:1 config")
    expect(cfg).toContain("D wally.toml:1 config")

    const callers = await map(dir, { query: "Who calls ApplyDamage?", bytes: 2048 }, allow, signal)
    expect(callers).toContain(
      "R src/server/Main.server.luau:9 hop=1 onHit calls src/shared/Combat/init.luau:Combat.ApplyDamage",
    )
    expect(callers).toContain(
      "R src/shared/Combat.spec.luau:3 hop=1 testDamage tests src/shared/Combat/init.luau:Combat.ApplyDamage",
    )

    const testsOnly = await map(dir, { query: "ApplyDamage", intent: "tests", bytes: 2048 }, allow, signal)
    expect(testsOnly).toContain(
      "R src/shared/Combat.spec.luau:3 hop=1 testDamage tests src/shared/Combat/init.luau:Combat.ApplyDamage",
    )
    expect(testsOnly).not.toContain("Main.server.luau")

    const pathRes = await map(dir, { query: "onHit", to: "scale", intent: "path", bytes: 2048 }, allow, signal)
    expect(pathRes).toContain(
      "R src/server/Main.server.luau:9 hop=1 onHit calls src/shared/Combat/init.luau:Combat.ApplyDamage",
    )
    expect(pathRes).toContain(
      "R src/shared/Combat/init.luau:6 hop=2 Combat.ApplyDamage calls src/shared/Combat/Formula.luau:Formula.scale",
    )

    const deps = await map(
      dir,
      { query: "*", intent: "dependencies", scope: "src/server/Main.server.luau", bytes: 2048 },
      allow,
      signal,
    )
    expect(deps).toContain("R src/server/Main.server.luau:3 imports src/shared/Combat/init.luau")
    expect(deps).toContain("R src/server/Main.server.luau:4 imports src/shared/Net.luau")
    expect(deps).toContain("R src/server/Main.server.luau:5 imports src/server/Helper.luau")

    const errs = await map(
      dir,
      { query: "src/shared/Combat/init.luau:5: negative damage", intent: "error", bytes: 2048 },
      allow,
      signal,
    )
    expect(errs).toContain("H src/shared/Combat/init.luau:5 stack frame")
    expect(errs).toContain("H src/shared/Combat/init.luau:5 error origin")

    const types = await map(
      dir,
      { query: "DamageInfo", intent: "understand", ext: ["luau"], kind: ["type"], bytes: 2048 },
      allow,
      signal,
    )
    expect(types).toContain("H src/shared/Combat/init.luau:2 type DamageInfo")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("Godot GDScript project supports res:// resolution, inheritance, callers, tests, and errors", async () => {
  const dir = makeTempProject({
    "project.godot": '[application]\nconfig/name="Demo"\n',
    "export_presets.cfg": "[preset.0]\n",
    "addons/my_addon/plugin.cfg": '[plugin]\nname="MyAddon"\n',
    "scripts/entity.gd": [
      "class_name Entity extends Node2D",
      "",
      "## Handles incoming damage and clamps health",
      "func take_damage(amount: int) -> void:",
      "  if amount < 0:",
      '    push_error("negative damage")',
      "  _apply_armor(amount)",
      "",
      "func _apply_armor(amount: int) -> int:",
      "  return amount",
    ].join("\n"),
    "scripts/combat.gd": [
      'const Formula = preload("./formula.gd")',
      "",
      "static func apply_damage(target: Node, amount: int) -> int:",
      "  return Formula.scale(amount)",
    ].join("\n"),
    "scripts/formula.gd": ["static func scale(n: int) -> int:", "  return n * 2"].join("\n"),
    "scripts/player.gd": [
      'extends "res://scripts/entity.gd"',
      'const Combat = preload("res://scripts/combat.gd")',
      "signal health_changed(hp: int)",
      "@export var speed: float = 250.0",
      "",
      "func hit(raw: int) -> void:",
      "  var dmg = Combat.apply_damage(self, raw)",
      "  super.take_damage(dmg)",
    ].join("\n"),
    "tests/test_combat.gd": [
      'const Combat = preload("res://scripts/combat.gd")',
      "",
      "func test_apply_damage() -> void:",
      "  Combat.apply_damage(null, 10)",
    ].join("\n"),
    "scripts/combat_test.gd": [
      'const Combat = preload("res://scripts/combat.gd")',
      "",
      "func verify_damage() -> void:",
      "  Combat.apply_damage(null, 5)",
    ].join("\n"),
  })

  try {
    const signal = new AbortController().signal

    const layout = await map(dir, { query: "*", intent: "understand", zoom: 0, bytes: 2048 }, allow, signal)
    expect(layout).toContain("D project.godot:1 manifest")

    const cfg = await map(dir, { query: "*", intent: "config", bytes: 2048 }, allow, signal)
    expect(cfg).toContain("D project.godot:1 config")
    expect(cfg).toContain("D export_presets.cfg:1 config")
    expect(cfg).toContain("D addons/my_addon/plugin.cfg:1 config")

    const callers = await map(dir, { query: "Who calls apply_damage?", bytes: 2048 }, allow, signal)
    expect(callers).toContain("R scripts/player.gd:7 hop=1 hit calls scripts/combat.gd:apply_damage")
    expect(callers).toContain("R tests/test_combat.gd:4 hop=1 test_apply_damage tests scripts/combat.gd:apply_damage")
    expect(callers).toContain("R scripts/combat_test.gd:4 hop=1 verify_damage tests scripts/combat.gd:apply_damage")

    const superCallers = await map(dir, { query: "Who calls take_damage?", bytes: 2048 }, allow, signal)
    expect(superCallers).toContain("R scripts/player.gd:8 hop=1 hit calls scripts/entity.gd:take_damage")

    const testsOnly = await map(dir, { query: "apply_damage", intent: "tests", bytes: 2048 }, allow, signal)
    expect(testsOnly).toContain("tests/test_combat.gd:4")
    expect(testsOnly).toContain("scripts/combat_test.gd:4")
    expect(testsOnly).not.toContain("scripts/player.gd")

    const pathRes = await map(dir, { query: "hit", to: "scale", intent: "path", bytes: 2048 }, allow, signal)
    expect(pathRes).toContain("R scripts/player.gd:7 hop=1 hit calls scripts/combat.gd:apply_damage")
    expect(pathRes).toContain("R scripts/combat.gd:4 hop=2 apply_damage calls scripts/formula.gd:scale")

    const deps = await map(
      dir,
      { query: "*", intent: "dependencies", scope: "scripts/player.gd", bytes: 2048 },
      allow,
      signal,
    )
    expect(deps).toContain("R scripts/player.gd:1 imports scripts/entity.gd")
    expect(deps).toContain("R scripts/player.gd:2 imports scripts/combat.gd")

    const errs = await map(
      dir,
      { query: "At: res://scripts/entity.gd:6:take_damage()", intent: "error", bytes: 2048 },
      allow,
      signal,
    )
    expect(errs).toContain("H scripts/entity.gd:6 stack frame")
    expect(errs).toContain("H scripts/entity.gd:6 error origin")

    const signals = await map(
      dir,
      { query: "health_changed", intent: "understand", ext: ["gd"], kind: ["signal"], bytes: 2048 },
      allow,
      signal,
    )
    expect(signals).toContain("H scripts/player.gd:3 signal health_changed")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
