import { cpus } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { traverse } from "./callers.ts"
import { checkAnswers, summarize } from "./paired.ts"
import fixture from "./callers.json"

const versions = ["3.2.7", "4.0.0", "5.0.0", "5.6.2", "5.7.0", "5.7.1"]
const cases = ["default", "pointer", "trace", "dependents"]
const args = process.argv.slice(2)
async function batch(dir, root, name) {
  const { map } = await import(pathToFileURL(join(dir, "src/map.ts")).href)
  const samples = []
  for (let i = 0; i <= 100; i++) {
    if (name === "default" || name === "pointer") {
      const { rows, sample } = await traverse(map, root, { query: fixture.query, scope: fixture.scope, format: name })
      checkAnswers(rows, fixture.expected[name])
      samples.push(sample)
    } else {
      const start = performance.now()
      const output = await map(
        root,
        {
          query: fixture.query,
          scope: fixture.scope,
          intent: name,
          preset: "full",
          ...(name === "dependents" ? { zoom: 2 } : {}),
        },
        async () => {},
        AbortSignal.timeout(60000),
        { readOnly: true },
      )
      const ms = performance.now() - start
      const hits =
        name === "trace"
          ? ["map calls src/config.ts:loadCartoConfig", "execute calls src/map.ts:map"]
          : ["imports src/config.ts", "calls? loadCartoConfig"]
      if (
        !hits.every((h) => output.includes(h)) ||
        !output.includes("STOP complete") ||
        Buffer.byteLength(output) > 2048
      )
        throw Error(output)
      samples.push({ ms, bytes: Buffer.byteLength(output), pages: 1 })
    }
  }
  return { samples, peakRssKiB: process.resourceUsage().maxRSS }
}
function chart(rows) {
  const labels = ["Callers", "Callers · pointer", "Trace", "Dependents"]
  const colors = ["#a9b9cc", "#70baff", "#f5a97f", "#c6a3ff", "#7dd3fc", "#4ed7b4"]
  const panelHeight = 45 + versions.length * 34 + 6
  const panelStep = panelHeight + 12
  const svgHeight = 110 + cases.length * panelStep + 12
  let svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1100 ${svgHeight}" font-family="Segoe UI,Arial,sans-serif" fill="#eef5ff" font-size="16"><title>Carto navigation benchmarks · lower is better</title><rect width="1100" height="${svgHeight}" rx="18" fill="#0d1626"/><text x="30" y="45" font-size="27" font-weight="bold">Carto / navigation benchmarks</text><text x="1070" y="44" text-anchor="end">Lower is better ↓</text>`
  const metrics = [
    ["firstMs", "First search · ms"],
    ["p95Ms", "Warm p95 · ms"],
    ["peakRssKiB", "Peak RSS · MiB"],
    ["bytes", "Response · bytes"],
  ]
  metrics.forEach(([, title], col) => {
    svg += `<text x="${168 + 235 * col}" y="91" font-weight="bold">${title}</text>`
  })
  cases.forEach((name, r) => {
    const y = 110 + panelStep * r
    svg += `<rect x="20" y="${y}" width="1060" height="${panelHeight}" rx="10" fill="#18263b"/><text x="36" y="${y + 28}" font-weight="bold">${labels[r]}</text>`
    versions.forEach((v, i) => {
      const top = y + 45 + i * 34
      svg += `<text x="36" y="${top + 15}" fill="${colors[i]}">${v}</text>`
      metrics.forEach(([key], col) => {
        const values = rows
          .filter((row) => row.name === name)
          .map((row) => row.summary[key] / (key === "peakRssKiB" ? 1024 : 1))
        const x = 168 + 235 * col
        svg += `<rect x="${x}" y="${top}" width="${(150 * values[i]) / Math.max(...values)}" height="18" rx="3" fill="${colors[i]}"/><text x="${x + 158}" y="${top + 15}">${values[i].toFixed(key === "bytes" ? 0 : key === "peakRssKiB" ? 1 : 2)}</text>`
      })
    })
  })
  return svg + "</svg>\n"
}
if (args[0] === "--worker") console.log(JSON.stringify(await batch(...args.slice(1))))
else {
  if (args.length !== versions.length) throw Error("Pass checkout paths for " + versions.join(", "))
  const dirs = args.map((d) => resolve(d))
  const revisions = []
  for (const [i, dir] of dirs.entries()) {
    if ((await Bun.file(join(dir, "package.json")).json()).version !== versions[i]) throw Error("Wrong version " + dir)
    const git = (...params) => {
      const p = Bun.spawnSync(["git", "-C", dir, ...params])
      if (p.exitCode) throw Error(p.stderr.toString())
      return p.stdout.toString().trim()
    }
    if (git("status", "--porcelain", "--", "src", "crates")) throw Error("Dirty source " + dir)
    revisions.push({ version: versions[i], sha: git("rev-parse", "HEAD") })
  }
  const rows = []
  const corpus = dirs[dirs.length - 1]
  for (const name of cases) {
    const runs = versions.map(() => [])
    for (let round = 0; round < 5; round++)
      for (let offset = 0; offset < versions.length; offset++) {
        const i = (round + offset + cases.indexOf(name)) % versions.length
        const p = Bun.spawnSync([process.execPath, import.meta.path, "--worker", dirs[i], corpus, name])
        if (p.exitCode !== 0) throw Error(`${versions[i]} ${name}: ${p.stderr}`)
        runs[i].push(JSON.parse(p.stdout.toString()))
      }
    for (const [i, version] of versions.entries()) {
      const summary = summarize(runs[i])
      console.log(name, version, JSON.stringify(summary))
      rows.push({
        name,
        version,
        summary,
        batches: runs[i].map(({ samples, peakRssKiB }) => ({
          peakRssKiB,
          firstMs: samples[0].ms,
          warmMs: samples.slice(1).map((s) => s.ms),
          maxBytes: Math.max(...samples.map((s) => s.bytes)),
        })),
      })
    }
  }
  await Bun.write(
    join(import.meta.dir, "versions.json"),
    JSON.stringify(
      { bun: Bun.version, platform: process.platform, arch: process.arch, cpu: cpus()[0].model, revisions, rows },
      null,
      2,
    ) + "\n",
  )
  await Bun.write(join(import.meta.dir, "versions.svg"), chart(rows))
}
