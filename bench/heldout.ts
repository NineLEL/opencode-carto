import assert from "node:assert/strict"
import { dirname, resolve } from "node:path"
import { map } from "../src/map"

export type Site = { file: string; line: number; col: number; target: string }
type Case = { query: string; targetFile: string; scope?: string; positive: Site[]; negative: Site[] }
type Project = { repository: string; root: string; commit: string; monorepo: boolean; cases: Case[] }
type Suite = { reviewer: string; projects: Project[] }
type Language = "javascript" | "typescript"

function language(file: string): Language {
  if (/\.[cm]?jsx?$/i.test(file)) return "javascript"
  if (/\.[cm]?tsx?$/i.test(file)) return "typescript"
  throw Error(`Unsupported resolved-caller language: ${file}`)
}

const empty = () => ({ tp: 0, fp: 0, fn: 0, heuristic: 0, negative: 0 })
type Counts = ReturnType<typeof empty>

function key(site: Site) {
  assert.ok(typeof site.file === "string" && site.file && typeof site.target === "string" && site.target)
  assert.ok(Number.isSafeInteger(site.line) && site.line > 0 && Number.isSafeInteger(site.col) && site.col > 0)
  return JSON.stringify([site.file, site.line, site.col, site.target])
}

// Each case is one query on one pinned project. Consume each label at most
// once: a second identical return is an FP, and a wrong target leaves an FN.
export function scoreSites(positive: Site[], negative: Site[], actual: (Site & { conf: string })[]) {
  const counts = { javascript: empty(), typescript: empty() }
  const missing = new Map(positive.map((s) => [key(s), s]))
  assert.equal(missing.size, positive.length, "Duplicate positive labels")
  const excluded = new Set<string>()
  for (const site of negative) {
    const id = key(site)
    assert.ok(!missing.has(id) && !excluded.has(id), "Conflicting or duplicate negative labels")
    excluded.add(id)
    counts[language(site.file)].negative++
  }
  for (const site of actual) {
    const total = counts[language(site.file)]
    if (site.conf === "H") {
      total.heuristic++
      continue
    }
    assert.equal(site.conf, "R", "Unexpected confidence")
    if (missing.delete(key(site))) total.tp++
    else total.fp++
  }
  for (const s of missing.values()) counts[language(s.file)].fn++
  return counts
}

async function collect(root: string, item: Case) {
  const actual: (Site & { conf: string })[] = []
  const signal = AbortSignal.timeout(60000)
  let cursor: string | undefined
  for (let i = 0; i < 512; i++) {
    const raw = await map(
      root,
      {
        query: item.query,
        match: "exact",
        scope: item.scope,
        targetFile: item.targetFile,
        intent: "callers",
        ext: ["js", "jsx", "mjs", "cjs", "ts", "tsx", "mts", "cts"],
        preset: "full",
        format: "json",
        cursor,
      },
      async () => {},
      signal,
      { readOnly: true },
    )
    assert.ok(Buffer.byteLength(raw) <= 2048)
    const page = JSON.parse(raw)
    actual.push(...page.hits)
    cursor = page.cursor
    if (!cursor) {
      assert.ok(page.stop === "complete" || page.stop === "no_matches", raw)
      return actual
    }
    assert.ok(page.stop === "steps" || page.stop === "output", raw)
  }
  throw Error("Incomplete held-out traversal")
}

function checkRevision(root: string, commit: string) {
  function git(...args: string[]) {
    const p = Bun.spawnSync(["git", "-C", root, ...args])
    assert.equal(p.exitCode, 0, p.stderr.toString())
    return p.stdout.toString().trim()
  }
  assert.match(commit, /^[a-f0-9]{40}$/)
  assert.equal(git("rev-parse", "HEAD"), commit)
  assert.equal(git("status", "--porcelain"), "", "Use a clean checkout for scoring")
}

async function run(file: string) {
  if (!file) throw Error("Usage: bun run bench:heldout <reviewed-labels.json>")
  const suite: Suite = await Bun.file(file).json()
  assert.ok(suite.reviewer.trim(), "Missing label reviewer")
  assert.ok(
    suite.projects.length >= 3 && suite.projects.some((p) => p.monorepo === true),
    "Need three projects including a monorepo",
  )
  const totals = { javascript: empty(), typescript: empty() }
  const projects = { javascript: new Set<string>(), typescript: new Set<string>() }
  const seen = new Set<string>()
  const revisions = new Set<string>()
  const languages = ["javascript", "typescript"] as const
  for (const project of suite.projects) {
    const root = resolve(dirname(file), project.root)
    const repository = project.repository.trim()
    assert.ok(repository && !seen.has(repository) && !revisions.has(project.commit), "Repeated or missing project")
    seen.add(repository)
    revisions.add(project.commit)
    checkRevision(root, project.commit)
    const queries = new Set<string>()
    assert.ok(project.cases.length, "Missing cases")
    for (const item of project.cases) {
      const id = JSON.stringify([item.query, item.targetFile])
      assert.ok(item.query.trim() && item.targetFile.trim() && !queries.has(id), "Missing or duplicate query")
      queries.add(id)
      assert.ok(item.positive.length + item.negative.length > 0, "Missing labels")
      for (const site of [...item.positive, ...item.negative])
        assert.ok(site.target.startsWith(item.targetFile + ":"), "Wrong label target file")
      const actual = await collect(root, item)
      const counts = scoreSites(item.positive, item.negative, actual)
      console.log(
        JSON.stringify({ repository, commit: project.commit, reviewer: suite.reviewer, ...item, actual, counts }),
      )
      for (const lang of languages) {
        const row = counts[lang]
        if (row.tp + row.fn + row.negative) projects[lang].add(repository)
        for (const k of Object.keys(row) as (keyof Counts)[]) totals[lang][k] += row[k]
      }
    }
    checkRevision(root, project.commit)
  }
  for (const lang of languages) {
    const row = totals[lang]
    const { tp, fp, fn, negative } = row
    const precision = tp + fp ? tp / (tp + fp) : null
    const recall = tp + fn ? tp / (tp + fn) : null
    const pass =
      projects[lang].size >= 2 &&
      tp + fn >= 100 &&
      negative >= 100 &&
      precision !== null &&
      precision >= 0.99 &&
      recall !== null &&
      recall >= 0.98
    console.log(JSON.stringify({ language: lang, projects: projects[lang].size, ...row, precision, recall, pass }))
    if (!pass) process.exitCode = 1
  }
}

if (import.meta.main) await run(process.argv[2])
