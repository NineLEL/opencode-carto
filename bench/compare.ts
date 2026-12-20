import { map } from "../src/map"
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import ts from "typescript"
import {
  plotAccuracyComparison,
  plotContextComparison,
  plotLatencyComparison,
  type AccuracyRow,
  type ContextGroup,
  type LatencyCompareRow,
} from "./plot"

const root = process.cwd()
const allow = async () => {}
const rgPath = Bun.which("rg")
const searchLabel = rgPath ? "Ripgrep (rg -n)" : "Text search (regex)"
const searchWordLabel = rgPath ? "Ripgrep (rg -w)" : "Text search (regex)"

function score(name: string, subtitle: string, expected: Set<string>, predicted: Set<string>): AccuracyRow {
  let tp = 0
  let fp = 0
  for (const item of predicted) {
    if (expected.has(item)) tp++
    else fp++
  }
  const fn = expected.size - tp
  const precision = predicted.size ? tp / predicted.size : 0
  const recall = expected.size ? tp / expected.size : 0
  const f1 = precision + recall ? (2 * precision * recall) / (precision + recall) : 0
  return {
    name,
    subtitle,
    precision: +precision.toFixed(4),
    recall: +recall.toFixed(4),
    f1: +f1.toFixed(4),
    tp,
    fp,
    fn,
  }
}

function summarize(samples: number[]) {
  const sorted = [...samples].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  const medianMs = sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid]
  const p95Ms = sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)]
  return { medianMs: +medianMs.toFixed(2), p95Ms: +p95Ms.toFixed(2) }
}

async function runTextSearch(pattern: string, dir: string, options?: { word?: boolean; filesOnly?: boolean }) {
  if (rgPath) {
    const args = options?.filesOnly ? ["-l"] : ["-n"]
    if (options?.word) args.push("-w")
    args.push(pattern, dir)
    const res = Bun.spawnSync([rgPath, ...args], { cwd: root })
    if (res.exitCode !== 0 && res.exitCode !== 1) throw new Error(res.stderr.toString())
    return {
      bytes: res.stdout.length,
      text: res.stdout.toString(),
    }
  }
  const re = new RegExp(options?.word ? `\\b${pattern}\\b` : pattern)
  const absDir = join(root, dir)
  const names = (await readdir(absDir)).filter((name) => name.endsWith(".ts") || name.endsWith(".js")).sort()
  const lines: string[] = []
  for (const name of names) {
    const rel = `${dir}/${name}`
    const content = await readFile(join(absDir, name), "utf8")
    const fileLines = content.split(/\r?\n/)
    let matched = false
    for (let i = 0; i < fileLines.length; i++) {
      if (re.test(fileLines[i])) {
        if (options?.filesOnly) {
          matched = true
          break
        }
        lines.push(`${rel}:${i + 1}:${fileLines[i]}`)
      }
    }
    if (options?.filesOnly && matched) lines.push(rel)
  }
  const text = lines.length ? `${lines.join("\n")}\n` : ""
  return { bytes: Buffer.byteLength(text), text }
}

async function measureAccuracy() {
  const dir = await mkdtemp(join(tmpdir(), "carto-compare-"))
  try {
    await writeFile(join(dir, "api.ts"), "export function target<T>() {}")
    await writeFile(join(dir, "barrel.ts"), "export { target as via } from './api'")
    const examples = [
      ["import {target} from './api'", "target()", true],
      ["import {target as t} from './api'", "t<string>()", true],
      ["import {via} from './barrel'", "via?.()", true],
      ["import * as api from './api'", "api.target()", true],
      ["import {target} from './api'", "const f=({x}): void => target()", true],
      ["import {target} from './api'", "function run(target:Function){ target() }", false],
      ["import {target} from './api'", "register(target)", false],
      ["import {target} from './api'", "const msg = 'target()'", false],
      ["function target() {}", "target()", false],
      ["import {target} from './api'", "other.target()", false],
    ] as const
    const expected = new Set<string>()
    const caseFiles: string[] = []
    for (const [i, [header, code, hit]] of examples.entries()) {
      const file = `case${i}.ts`
      caseFiles.push(file)
      await writeFile(join(dir, file), `${header}\n${code}`)
      if (hit) expected.add(file)
    }

    // 1. Carto callers
    const cartoHits = new Set<string>()
    let cursor: string | undefined
    for (let i = 0; i < 32; i++) {
      const raw = await map(
        dir,
        {
          query: "target",
          match: "exact",
          intent: "callers",
          targetFile: "api.ts",
          format: "json",
          bytes: 2048,
          preset: "full",
          cursor,
        },
        allow,
        AbortSignal.timeout(10000),
      )
      const page = JSON.parse(raw) as {
        stop: string
        cursor?: string
        hits: { file: string; line: number; conf: string }[]
      }
      if (!["complete", "steps", "output"].includes(page.stop)) throw new Error(raw)
      for (const h of page.hits) {
        if (h.line === 2 && h.conf === "R") cartoHits.add(h.file)
      }
      cursor = page.cursor
      if (!cursor) break
    }

    // 2. TypeScript API
    const allFiles = ["api.ts", "barrel.ts", ...caseFiles].map((f) => join(dir, f))
    const program = ts.createProgram(allFiles, {
      target: ts.ScriptTarget.ESNext,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      noLib: true,
      types: [],
    })
    const checker = program.getTypeChecker()
    const apiSf = program.getSourceFile(join(dir, "api.ts"))
    let targetSym: ts.Symbol | undefined
    if (apiSf) {
      ts.forEachChild(apiSf, (node) => {
        if (ts.isFunctionDeclaration(node) && node.name?.text === "target") {
          targetSym = checker.getSymbolAtLocation(node.name)
        }
      })
    }
    const tsHits = new Set<string>()
    if (targetSym) {
      for (const file of caseFiles) {
        const sf = program.getSourceFile(join(dir, file))
        if (!sf) continue
        const visit = (node: ts.Node) => {
          if (ts.isCallExpression(node)) {
            let sym = checker.getSymbolAtLocation(node.expression)
            if (sym && sym.flags & ts.SymbolFlags.Alias) sym = checker.getAliasedSymbol(sym)
            if (sym === targetSym) tsHits.add(file)
          }
          ts.forEachChild(node, visit)
        }
        visit(sf)
      }
    }

    // 3. Regex call pattern (non-import, non-function declaration lines)
    const regexCall = /\btarget\s*(?:\?\.)?\s*(?:<[^>]*>)?\s*\(/
    const regexHits = new Set<string>()
    for (const file of caseFiles) {
      const content = await readFile(join(dir, file), "utf8")
      for (const line of content.split(/\r?\n/)) {
        if (/^\s*(import|function)\b/.test(line)) continue
        if (regexCall.test(line)) regexHits.add(file)
      }
    }

    // 4. Ripgrep word match (non-import, non-function declaration lines)
    const rgHits = new Set<string>()
    if (rgPath) {
      const res = Bun.spawnSync([rgPath, "-n", "-w", "target", ...caseFiles], { cwd: dir })
      if (res.exitCode !== 0 && res.exitCode !== 1) throw new Error(res.stderr.toString())
      for (const row of res.stdout.toString().split(/\r?\n/)) {
        const match = row.match(/^([^:]+):\d+:(.*)$/)
        if (!match) continue
        if (/^\s*(import|function)\b/.test(match[2])) continue
        rgHits.add(match[1])
      }
    } else {
      for (const file of caseFiles) {
        const content = await readFile(join(dir, file), "utf8")
        for (const line of content.split(/\r?\n/)) {
          if (/^\s*(import|function)\b/.test(line)) continue
          if (/\btarget\b/.test(line)) rgHits.add(file)
        }
      }
    }

    const rows = [
      score("Carto (callers)", "AST + bindings", expected, cartoHits),
      score("TypeScript API", "ts.createProgram", expected, tsHits),
      score("Regex call pattern", "non-import/fn lines", expected, regexHits),
      score(searchWordLabel, "non-import/fn lines", expected, rgHits),
    ]
    if (rows[0].precision !== 1 || rows[0].recall !== 1) {
      throw new Error(`Unexpected Carto accuracy: ${JSON.stringify(rows[0])}`)
    }
    return { fixtureCount: examples.length, rows }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

async function measureContext(files: string[], fileSizes: Map<string, number>, totalSourceBytes: number) {
  const ratioNote = (otherBytes: number, cartoBytes: number) =>
    `${Math.round(otherBytes / cartoBytes).toLocaleString("en-US")}× smaller vs read`

  // 1. callers(map)
  const callersOut = await map(
    root,
    { query: "map", intent: "callers", match: "exact", scope: "src", preset: "full", stats: true },
    allow,
    AbortSignal.timeout(10000),
  )
  if (!callersOut.includes("STOP complete") || !callersOut.includes("execute calls src/map.ts:map")) {
    throw new Error(callersOut)
  }
  const callersCartoBytes = Buffer.byteLength(callersOut)
  const callersRg = await runTextSearch("\\bmap\\b", "src")
  const callersMatched = await runTextSearch("\\bmap\\b", "src", { filesOnly: true })
  const callersReadBytes = callersMatched.text
    .split(/\r?\n/)
    .filter(Boolean)
    .reduce((sum, f) => sum + (fileSizes.get(f.replaceAll("\\", "/")) ?? 0), 0)

  // 2. trace(loadCartoConfig)
  const traceOut = await map(
    root,
    { query: "loadCartoConfig", intent: "trace", scope: "src", preset: "full", stats: true },
    allow,
    AbortSignal.timeout(10000),
  )
  if (
    !traceOut.includes("STOP complete") ||
    !traceOut.includes("map calls src/config.ts:loadCartoConfig") ||
    !traceOut.includes("execute calls src/map.ts:map")
  ) {
    throw new Error(traceOut)
  }
  const traceCartoBytes = Buffer.byteLength(traceOut)
  const traceRg1 = await runTextSearch("\\bloadCartoConfig\\b", "src")
  const traceRg2 = await runTextSearch("\\bmap\\b", "src")
  const traceReadBytes = ["src/config.ts", "src/map.ts", "src/index.ts"].reduce(
    (sum, f) => sum + (fileSizes.get(f) ?? 0),
    0,
  )

  // 3. usages(loadCartoConfig)
  const usagesOut = await map(
    root,
    { query: "loadCartoConfig", intent: "usages", scope: "src", preset: "full", stats: true },
    allow,
    AbortSignal.timeout(10000),
  )
  if (!usagesOut.includes("STOP complete") || !usagesOut.includes("loadCartoConfig")) {
    throw new Error(usagesOut)
  }
  const usagesCartoBytes = Buffer.byteLength(usagesOut)
  const usagesRg = await runTextSearch("\\bloadCartoConfig\\b", "src")
  const usagesMatched = await runTextSearch("\\bloadCartoConfig\\b", "src", { filesOnly: true })
  const usagesReadBytes = usagesMatched.text
    .split(/\r?\n/)
    .filter(Boolean)
    .reduce((sum, f) => sum + (fileSizes.get(f.replaceAll("\\", "/")) ?? 0), 0)

  const groups: ContextGroup[] = [
    {
      task: "callers(map)",
      note: ratioNote(callersReadBytes, callersCartoBytes),
      entries: [
        { label: "Carto (1 query)", bytes: callersCartoBytes, color: "#52d8bd" },
        { label: searchLabel, bytes: callersRg.bytes, color: "#93b5ff" },
        { label: "Grep + Read matched", bytes: callersReadBytes, color: "#f5b969" },
        { label: "Full src/ dump", bytes: totalSourceBytes, color: "#a78bfa" },
      ],
    },
    {
      task: "trace(loadCartoConfig)",
      note: ratioNote(traceReadBytes, traceCartoBytes),
      entries: [
        { label: "Carto (1 query)", bytes: traceCartoBytes, color: "#52d8bd" },
        { label: searchLabel, bytes: traceRg1.bytes + traceRg2.bytes, color: "#93b5ff" },
        { label: "Grep + Read matched", bytes: traceReadBytes, color: "#f5b969" },
        { label: "Full src/ dump", bytes: totalSourceBytes, color: "#a78bfa" },
      ],
    },
    {
      task: "usages(loadCartoConfig)",
      note: ratioNote(usagesReadBytes, usagesCartoBytes),
      entries: [
        { label: "Carto (1 query)", bytes: usagesCartoBytes, color: "#52d8bd" },
        { label: searchLabel, bytes: usagesRg.bytes, color: "#93b5ff" },
        { label: "Grep + Read matched", bytes: usagesReadBytes, color: "#f5b969" },
        { label: "Full src/ dump", bytes: totalSourceBytes, color: "#a78bfa" },
      ],
    },
  ]
  return { files: files.length, totalSourceBytes, groups }
}

async function measureLatency(files: string[]) {
  const rows: LatencyCompareRow[] = []

  // 1. Carto callers (warm)
  const callersQuery = {
    query: "map",
    intent: "callers" as const,
    match: "exact" as const,
    scope: "src",
    preset: "full" as const,
    stats: true,
  }
  let callersBytes = 0
  for (let i = 0; i < 2; i++) {
    callersBytes = Buffer.byteLength(await map(root, callersQuery, allow, AbortSignal.timeout(10000)))
  }
  const callersTimes: number[] = []
  for (let i = 0; i < 30; i++) {
    const start = performance.now()
    await map(root, callersQuery, allow, AbortSignal.timeout(10000))
    callersTimes.push(performance.now() - start)
  }
  rows.push({
    name: "Carto · callers",
    subtitle: "Graph · warm cache",
    ...summarize(callersTimes),
    detail: `Resolved · ${callersBytes} B`,
  })

  // 2. Carto trace (warm)
  const traceQuery = {
    query: "loadCartoConfig",
    intent: "trace" as const,
    scope: "src",
    preset: "full" as const,
    stats: true,
  }
  let traceBytes = 0
  for (let i = 0; i < 2; i++) {
    traceBytes = Buffer.byteLength(await map(root, traceQuery, allow, AbortSignal.timeout(10000)))
  }
  const traceTimes: number[] = []
  for (let i = 0; i < 30; i++) {
    const start = performance.now()
    await map(root, traceQuery, allow, AbortSignal.timeout(10000))
    traceTimes.push(performance.now() - start)
  }
  rows.push({
    name: "Carto · trace",
    subtitle: "2-hop graph · warm",
    ...summarize(traceTimes),
    detail: `Resolved · ${traceBytes} B`,
  })

  // 3. Ripgrep CLI
  let rgLines = 0
  for (let i = 0; i < 2; i++) {
    const out = await runTextSearch("\\bmap\\b", "src")
    rgLines = out.text.trim().split(/\r?\n/).filter(Boolean).length
  }
  const rgTimes: number[] = []
  for (let i = 0; i < 30; i++) {
    const start = performance.now()
    await runTextSearch("\\bmap\\b", "src")
    rgTimes.push(performance.now() - start)
  }
  rows.push({
    name: searchLabel,
    subtitle: rgPath ? "Lexical · CLI spawn" : "Lexical · in-process",
    ...summarize(rgTimes),
    detail: `Unresolved · ${rgLines} lines`,
  })

  // 4. Carto usages (compiler no-lib)
  const usagesQuery = {
    query: "loadCartoConfig",
    intent: "usages" as const,
    scope: "src",
    preset: "full" as const,
    stats: true,
  }
  const usagesWarm = await map(root, usagesQuery, allow, AbortSignal.timeout(10000))
  const usagesBytes = Buffer.byteLength(usagesWarm)
  const usagesTimes: number[] = []
  for (let i = 0; i < 10; i++) {
    const start = performance.now()
    await map(root, usagesQuery, allow, AbortSignal.timeout(10000))
    usagesTimes.push(performance.now() - start)
  }
  rows.push({
    name: "Carto · usages",
    subtitle: "Compiler · no-lib",
    ...summarize(usagesTimes),
    detail: `Classified · ${usagesBytes} B`,
  })

  // 5. TypeScript API (cold ts.createProgram with default libs)
  const fullPaths = files.map((f) => join(root, f))
  const runTsc = () => {
    const prog = ts.createProgram(fullPaths, {
      target: ts.ScriptTarget.ESNext,
      module: ts.ModuleKind.ESNext,
      moduleResolution: ts.ModuleResolutionKind.Bundler,
      skipLibCheck: true,
      noEmit: true,
    })
    const checker = prog.getTypeChecker()
    let calls = 0
    for (const sf of prog.getSourceFiles()) {
      if (sf.isDeclarationFile) continue
      const visit = (node: ts.Node) => {
        if (ts.isCallExpression(node)) {
          const sym = checker.getSymbolAtLocation(node.expression)
          if (sym && sym.getName() === "map") calls++
        }
        ts.forEachChild(node, visit)
      }
      visit(sf)
    }
    return calls
  }
  runTsc()
  const tscTimes: number[] = []
  for (let i = 0; i < 7; i++) {
    const start = performance.now()
    runTsc()
    tscTimes.push(performance.now() - start)
  }
  rows.push({
    name: "TypeScript API",
    subtitle: "ts.createProgram",
    ...summarize(tscTimes),
    detail: "Full type check",
  })

  return rows
}

const srcFiles = (await readdir(join(root, "src")))
  .filter((name) => name.endsWith(".ts"))
  .sort()
  .map((name) => `src/${name}`)
const fileSizes = new Map<string, number>()
let totalSourceBytes = 0
for (const file of srcFiles) {
  const size = (await stat(join(root, file))).size
  fileSizes.set(file, size)
  totalSourceBytes += size
}

const accuracy = await measureAccuracy()
const context = await measureContext(srcFiles, fileSizes, totalSourceBytes)
const latency = await measureLatency(srcFiles)

console.log(JSON.stringify({ accuracy, context, latency }, null, 2))

if (process.argv.includes("--plot")) {
  await writeFile(
    join(root, "bench", "compare-accuracy.svg"),
    plotAccuracyComparison(accuracy.rows, accuracy.fixtureCount),
  )
  await writeFile(
    join(root, "bench", "compare-context.svg"),
    plotContextComparison(context.groups, context.files, context.totalSourceBytes),
  )
  await writeFile(
    join(root, "bench", "compare-latency.svg"),
    plotLatencyComparison(latency, context.files, context.totalSourceBytes),
  )
}
