import { cpus, release, totalmem } from "node:os"
import { dirname, join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { traverse, type CallerQuery } from "./callers"

const formats = ["default", "pointer"] as const
const versions = ["baseline", "candidate"] as const
const batches = 5
const warm = 100

type Workload = {
  root: string
  scope: string
  query: string
  targetFile?: string
  expected: Record<CallerQuery["format"], string[]>
}
type Sample = Awaited<ReturnType<typeof traverse>>["sample"]
type Batch = { samples: Sample[]; peakRssKiB: number }

export function checkAnswers(rows: string[], expected: string[]) {
  if (!rows.length || rows.length !== expected.length || rows.some((row, i) => row !== expected[i])) {
    throw Error(`Caller mismatch: ${JSON.stringify({ expected, actual: rows })}`)
  }
}

export function summarize(runs: Batch[]) {
  if (runs.length !== batches) throw Error(`Expected ${batches} batches`)
  const metrics = runs.map(({ samples, peakRssKiB }) => {
    if (samples.length !== warm + 1) throw Error(`Expected a first search and ${warm} warm samples`)
    const times = samples
      .slice(1)
      .map((s) => s.ms)
      .sort((a, b) => a - b)
    return {
      firstMs: samples[0].ms,
      p50Ms: (times[49] + times[50]) / 2,
      p95Ms: times[94],
      p99Ms: times[98],
      peakRssKiB,
      pages: Math.max(...samples.map((s) => s.pages)),
      bytes: Math.max(...samples.map((s) => s.bytes)),
    }
  })
  const result = { ...metrics[0] }
  for (const key of Object.keys(result) as (keyof typeof result)[]) {
    const values = metrics.map((m) => m[key]).sort((a, b) => a - b)
    if (values.some((n) => !Number.isFinite(n) || n <= 0)) throw Error(`Invalid ${key}`)
    result[key] = values[Math.floor(batches / 2)]
  }
  return result
}

type Summary = ReturnType<typeof summarize>

export function compare(baseline: Summary, candidate: Summary) {
  const limits = ["firstMs", "p50Ms", "p95Ms", "peakRssKiB", "bytes"] as const
  return {
    baseline,
    candidate,
    regressions: limits.filter((key) => candidate[key] * 10 > baseline[key] * 11),
    reviewP99: candidate.p99Ms * 10 > baseline.p99Ms * 11,
  }
}

async function measure(directory: string, format: CallerQuery["format"]) {
  const samples: Sample[] = []
  try {
    const { root, scope, query, targetFile, expected }: Workload = await Bun.stdin.json()
    const { map } = await import(pathToFileURL(join(directory, "src/map.ts")).href)
    for (let i = 0; i <= warm; i++) {
      const { rows, sample } = await traverse(map, root, { query, scope, format, targetFile })
      samples.push(sample)
      checkAnswers(rows, expected[format])
    }
    console.log(JSON.stringify({ samples, peakRssKiB: process.resourceUsage().maxRSS }))
  } catch (error) {
    console.log(JSON.stringify({ samples, error: String(error) }))
    process.exitCode = 1
  }
}

function revision(root: string) {
  function git(...args: string[]) {
    const result = Bun.spawnSync(["git", "-C", root, ...args])
    if (result.exitCode !== 0) throw Error(result.stderr.toString())
    return result.stdout.toString().trim()
  }
  return { root, commit: git("rev-parse", "HEAD"), dirty: Boolean(git("status", "--porcelain")) }
}

async function run(baselineRoot: string, file = join(import.meta.dir, "callers.json")) {
  if (!baselineRoot) throw Error("Usage: bun run bench:paired <3.2.7 checkout> [workload.json]")
  const workload: Workload = await Bun.file(file).json()
  if (!workload.scope?.trim() || !workload.query?.trim()) throw Error("Missing scope or query")
  workload.root = resolve(dirname(file), workload.root)
  for (const format of formats) {
    const rows = workload.expected?.[format]
    if (!Array.isArray(rows) || !rows.length || rows.some((r) => typeof r !== "string" || !/^[DRH] /.test(r))) {
      throw Error(`Missing or invalid expected ${format} rows`)
    }
  }
  if (workload.expected.default.length !== workload.expected.pointer.length) throw Error("Expected hit counts differ")
  const baseline = revision(resolve(baselineRoot))
  if (baseline.dirty || baseline.commit !== "ef34cb78eb69b990d9e6f06fe43f398a71e16c21") {
    throw Error("Expected clean 3.2.7 (ef34cb7) checkout")
  }
  const candidate = revision(resolve(import.meta.dir, ".."))
  const target = revision(workload.root)
  const roots = { baseline, candidate }
  const log = (record: object) => console.log(JSON.stringify(record))
  log({
    type: "plan",
    date: new Date().toISOString(),
    baseline,
    candidate,
    target,
    workload,
    batches,
    warm,
    preset: "full",
    bun: Bun.version,
    os: [process.platform, release(), process.arch],
    cpu: cpus()[0]?.model,
    memoryBytes: totalmem(),
    osCache: "Uncontrolled; no flush between processes",
  })
  for (const format of formats) {
    const runs: Record<(typeof versions)[number], Batch[]> = { baseline: [], candidate: [] }
    for (let i = 0; i < batches; i++) {
      for (const version of i % 2 ? [...versions].reverse() : versions) {
        const child = Bun.spawnSync([process.execPath, import.meta.path, "--batch", roots[version].root, format], {
          stdin: Buffer.from(JSON.stringify(workload)),
        })
        const batch = JSON.parse(child.stdout.toString() || "{}")
        log({ type: "batch", format, version, batch: i + 1, ...batch, stderr: child.stderr.toString() || undefined })
        if (child.exitCode !== 0 || batch.error) throw Error(`Failed ${version} ${format} batch ${i + 1}; see log`)
        runs[version].push(batch)
      }
    }
    const result = compare(summarize(runs.baseline), summarize(runs.candidate))
    log({ type: "comparison", format, ...result })
    if (result.regressions.length) process.exitCode = 1
  }
}

if (import.meta.main) {
  const [arg, file, format] = process.argv.slice(2)
  if (arg === "--batch" && (format === "default" || format === "pointer")) await measure(file, format)
  else await run(arg, file)
}
