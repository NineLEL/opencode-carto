export interface Measurement {
  intent: string
  warmMedianMs: number
  warmP95Ms: number
  responseBytes: number
}

export function plot(rows: Measurement[], runs: number, files: number) {
  const max = Math.max(5, Math.ceil(Math.max(...rows.map((r) => r.warmP95Ms)) / 5) * 5)
  const x = (ms: number) => 158 + (490 * ms) / max
  const ticks = Array.from({ length: 6 }, (_, i) => {
    const ms = (max * i) / 5
    return `<path d="M${x(ms)} 98V${98 + rows.length * 74}" stroke="#34445c"/>
    <text x="${x(ms)}" y="89" text-anchor="middle" fill="#b9c9de">${ms}</text>`
  })
  const bars = rows.map((r, i) => {
    const y = 110 + i * 74
    return `<g transform="translate(0 ${y})">
    <text x="24" y="28" font-weight="bold">${r.intent}</text>
    <rect x="158" width="${x(r.warmMedianMs) - 158}" height="17" rx="3" fill="#52d8bd"/>
    <text x="${x(r.warmMedianMs) + 8}" y="14">${r.warmMedianMs.toFixed(2)}</text>
    <rect x="158" y="25" width="${x(r.warmP95Ms) - 158}" height="17" rx="3" fill="#93b5ff"/>
    <text x="${x(r.warmP95Ms) + 8}" y="39">${r.warmP95Ms.toFixed(2)}</text>
    <text x="846" y="28" text-anchor="end" font-weight="bold">${r.responseBytes} B</text>
  </g>`
  })
  const height = 114 + rows.length * 74
  return `<svg xmlns="http://www.w3.org/2000/svg" width="880" height="${height}" viewBox="0 0 880 ${height}" role="img" aria-labelledby="title desc">
  <title id="title">Carto warm query latency and maximum response size</title>
  <desc id="desc">${rows.map((r) => `${r.intent}: median ${r.warmMedianMs} ms, p95 ${r.warmP95Ms} ms, ${r.responseBytes} bytes.`).join(" ")}</desc>
  <rect width="100%" height="100%" fill="#101b2c" rx="12"/>
  <g font-family="Arial, sans-serif" font-size="16" fill="#edf4ff">
    <text x="24" y="36" font-size="22" font-weight="bold">Warm latency (ms)</text>
    <text x="24" y="60" fill="#b9c9de">${runs} runs per query · ${files} source files · Bun ${Bun.version} · ${process.platform} ${process.arch}</text>
    <rect x="633" y="21" width="15" height="15" rx="3" fill="#52d8bd"/><text x="656" y="35">Median</text>
    <rect x="756" y="21" width="15" height="15" rx="3" fill="#93b5ff"/><text x="779" y="35">p95</text>
    <text x="846" y="89" text-anchor="end" fill="#b9c9de">Max response</text>
    ${ticks.join("\n    ")}
    ${bars.join("\n    ")}
  </g>
</svg>\n`
}

export interface AccuracyRow {
  name: string
  subtitle: string
  precision: number
  recall: number
  f1: number
  tp: number
  fp: number
  fn: number
}

export interface ContextEntry {
  label: string
  bytes: number
  color: string
}

export interface ContextGroup {
  task: string
  note: string
  entries: ContextEntry[]
}

export interface LatencyCompareRow {
  name: string
  subtitle: string
  medianMs: number
  p95Ms: number
  detail: string
}

function esc(s: string) {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;")
}

function formatBytes(b: number) {
  return b < 1024 ? `${b} B` : `${(b / 1024).toFixed(1)} KB`
}

function formatTokens(b: number) {
  const t = Math.ceil(b / 4)
  return t < 1000 ? `${t}` : `${(t / 1000).toFixed(1)}K`
}

function formatMs(ms: number) {
  return ms >= 100 ? ms.toFixed(0) : ms.toFixed(2)
}

export function plotAccuracyComparison(rows: AccuracyRow[], fixtureCount: number) {
  const x0 = 240
  const x1 = 680
  const width = x1 - x0
  const x = (v: number) => x0 + width * Math.max(0, Math.min(1, v))
  const gridBottom = 114 + rows.length * 88
  const ticks = [0, 0.25, 0.5, 0.75, 1].map((v) => {
    const px = x(v)
    return `<path d="M${px} 114V${gridBottom}" stroke="#34445c"/>
    <text x="${px}" y="106" text-anchor="middle" font-size="13" fill="#b9c9de">${Math.round(v * 100)}%</text>`
  })
  const body = rows.map((r, i) => {
    const y = 124 + i * 88
    const bar = (v: number, by: number, color: string) => {
      const w = Math.max(2, x(v) - x0)
      return `<rect x="${x0}" y="${by}" width="${w}" height="15" rx="3" fill="${color}"/>
    <text x="${x0 + w + 8}" y="${by + 12}" font-size="13">${(v * 100).toFixed(1)}%</text>`
    }
    const divider = i < rows.length - 1 ? `\n    <path d="M24 74H856" stroke="#1f2e44"/>` : ""
    return `<g transform="translate(0 ${y})">
    <text x="24" y="24" font-size="15" font-weight="bold">${esc(r.name)}</text>
    <text x="24" y="43" font-size="12" fill="#b9c9de">${esc(r.subtitle)}</text>
    ${bar(r.precision, 4, "#52d8bd")}
    ${bar(r.recall, 24, "#93b5ff")}
    ${bar(r.f1, 44, "#f5b969")}
    <text x="856" y="36" text-anchor="end" font-size="14" font-weight="bold">${r.tp} / ${r.fp} / ${r.fn}</text>${divider}
  </g>`
  })
  const height = 128 + rows.length * 88
  const desc = rows
    .map(
      (r) =>
        `${r.name}: precision ${(r.precision * 100).toFixed(1)}%, recall ${(r.recall * 100).toFixed(1)}%, F1 ${(r.f1 * 100).toFixed(1)}% (${r.tp} TP, ${r.fp} FP, ${r.fn} FN).`,
    )
    .join(" ")
  return `<svg xmlns="http://www.w3.org/2000/svg" width="880" height="${height}" viewBox="0 0 880 ${height}" role="img" aria-labelledby="title desc">
  <title id="title">Call-site accuracy vs. search and compiler baselines</title>
  <desc id="desc">${esc(desc)}</desc>
  <rect width="100%" height="100%" fill="#101b2c" rx="12"/>
  <g font-family="Arial, sans-serif" font-size="16" fill="#edf4ff">
    <text x="24" y="34" font-size="21" font-weight="bold">Call-site accuracy vs. search &amp; compiler baselines</text>
    <text x="24" y="57" font-size="13.5" fill="#b9c9de">${fixtureCount} labeled TypeScript call-site fixtures (aliases, barrels, namespaces, shadowing, decoys)</text>
    <rect x="240" y="69" width="13" height="13" rx="3" fill="#52d8bd"/><text x="259" y="80" font-size="13">Precision</text>
    <rect x="360" y="69" width="13" height="13" rx="3" fill="#93b5ff"/><text x="379" y="80" font-size="13">Recall</text>
    <rect x="460" y="69" width="13" height="13" rx="3" fill="#f5b969"/><text x="479" y="80" font-size="13">F1</text>
    <text x="856" y="106" text-anchor="end" font-size="13" fill="#b9c9de">TP / FP / FN</text>
    ${ticks.join("\n    ")}
    ${body.join("\n    ")}
  </g>
</svg>\n`
}

export function plotContextComparison(groups: ContextGroup[], files: number, totalSourceBytes: number) {
  const x0 = 195
  const x1 = 645
  const width = x1 - x0
  const maxBytes = Math.max(1000, ...groups.flatMap((g) => g.entries.map((e) => e.bytes)))
  const minLog = 1.7
  const maxLog = Math.max(5.5, Math.ceil(Math.log10(maxBytes * 1.2) * 10) / 10)
  const x = (bytes: number) => {
    const lv = Math.log10(Math.max(1, bytes))
    return x0 + (width * Math.max(0, Math.min(maxLog - minLog, lv - minLog))) / (maxLog - minLog)
  }
  const tickValues = [
    { v: 100, label: "100 B" },
    { v: 1000, label: "1 KB" },
    { v: 10000, label: "10 KB" },
    { v: 100000, label: "100 KB" },
    { v: 300000, label: "300 KB" },
  ].filter((t) => Math.log10(t.v) >= minLog && Math.log10(t.v) <= maxLog)
  const gridBottom = 120 + groups.length * 106
  const ticks = tickValues.map((t) => {
    const px = x(t.v)
    return `<path d="M${px} 120V${gridBottom}" stroke="#34445c"/>
    <text x="${px}" y="112" text-anchor="middle" font-size="13" fill="#b9c9de">${t.label}</text>`
  })
  const legendEntries = groups[0]?.entries ?? [
    { label: "Carto (1 query)", color: "#52d8bd" },
    { label: "Ripgrep (rg -n)", color: "#93b5ff" },
    { label: "Grep + Read matched", color: "#f5b969" },
    { label: "Full src/ dump", color: "#a78bfa" },
  ]
  const legendXs = [24, 185, 345, 545]
  const legend = legendEntries
    .map(
      (e, i) =>
        `<rect x="${legendXs[i]}" y="69" width="13" height="13" rx="3" fill="${e.color}"/><text x="${legendXs[i] + 19}" y="80" font-size="13">${esc(e.label)}</text>`,
    )
    .join("\n    ")
  const body = groups.map((g, gi) => {
    const y = 128 + gi * 106
    const bars = g.entries
      .map((e, j) => {
        const w = Math.max(4, x(e.bytes) - x0)
        const weight = j === 0 ? ' font-weight="bold"' : ""
        return `<rect x="${x0}" y="${j * 21}" width="${w}" height="15" rx="3" fill="${e.color}"/>
    <text x="856" y="${j * 21 + 12}" text-anchor="end" font-size="13" fill="#edf4ff"${weight}>${esc(`${formatBytes(e.bytes)} (~${formatTokens(e.bytes)} tok)`)}</text>`
      })
      .join("\n    ")
    const divider = gi < groups.length - 1 ? `\n    <path d="M24 94H856" stroke="#1f2e44"/>` : ""
    return `<g transform="translate(0 ${y})">
    <text x="24" y="32" font-size="15" font-weight="bold">${esc(g.task)}</text>
    <text x="24" y="51" font-size="12" fill="#b9c9de">${esc(g.note)}</text>
    ${bars}${divider}
  </g>`
  })
  const height = 132 + groups.length * 106
  const desc = groups
    .map((g) => `${g.task}: ${g.entries.map((e) => `${e.label} ${formatBytes(e.bytes)}`).join(", ")}.`)
    .join(" ")
  return `<svg xmlns="http://www.w3.org/2000/svg" width="880" height="${height}" viewBox="0 0 880 ${height}" role="img" aria-labelledby="title desc">
  <title id="title">Context payload size vs. agent workflows</title>
  <desc id="desc">${esc(desc)}</desc>
  <rect width="100%" height="100%" fill="#101b2c" rx="12"/>
  <g font-family="Arial, sans-serif" font-size="16" fill="#edf4ff">
    <text x="24" y="34" font-size="21" font-weight="bold">Context payload size vs. agent workflows (log scale)</text>
    <text x="24" y="57" font-size="13.5" fill="#b9c9de">${esc(`UTF-8 bytes entering context on src/ (${files} TS files, ${formatBytes(totalSourceBytes)}) · lower is better · ~tok = bytes / 4`)}</text>
    ${legend}
    <text x="856" y="112" text-anchor="end" font-size="13" fill="#b9c9de">Payload (~tokens)</text>
    ${ticks.join("\n    ")}
    ${body.join("\n    ")}
  </g>
</svg>\n`
}

export function plotLatencyComparison(rows: LatencyCompareRow[], files: number, totalSourceBytes: number) {
  const x0 = 225
  const x1 = 635
  const width = x1 - x0
  const maxP95 = Math.max(100, ...rows.map((r) => r.p95Ms))
  const minLog = 0
  const maxDecade = Math.max(4, Math.ceil(Math.log10(maxP95 * 1.5)))
  const x = (ms: number) => {
    const lv = Math.log10(Math.max(1, ms))
    return x0 + (width * Math.max(0, Math.min(maxDecade - minLog, lv - minLog))) / (maxDecade - minLog)
  }
  const gridBottom = 116 + rows.length * 72
  const ticks = Array.from({ length: maxDecade + 1 }, (_, d) => {
    const v = 10 ** d
    const px = x(v)
    return `<path d="M${px} 116V${gridBottom}" stroke="#34445c"/>
    <text x="${px}" y="108" text-anchor="middle" font-size="13" fill="#b9c9de">${v.toLocaleString("en-US")}</text>`
  })
  const body = rows.map((r, i) => {
    const y = 124 + i * 72
    const medW = Math.max(3, x(r.medianMs) - x0)
    const p95W = Math.max(3, x(r.p95Ms) - x0)
    const divider = i < rows.length - 1 ? `\n    <path d="M24 60H856" stroke="#1f2e44"/>` : ""
    return `<g transform="translate(0 ${y})">
    <text x="24" y="24" font-size="15" font-weight="bold">${esc(r.name)}</text>
    <text x="24" y="43" font-size="12" fill="#b9c9de">${esc(r.subtitle)}</text>
    <rect x="${x0}" y="5" width="${medW}" height="16" rx="3" fill="#52d8bd"/>
    <text x="${x0 + medW + 7}" y="18" font-size="13">${formatMs(r.medianMs)}</text>
    <rect x="${x0}" y="26" width="${p95W}" height="16" rx="3" fill="#93b5ff"/>
    <text x="${x0 + p95W + 7}" y="39" font-size="13">${formatMs(r.p95Ms)}</text>
    <text x="856" y="30" text-anchor="end" font-size="13" fill="#b9c9de">${esc(r.detail)}</text>${divider}
  </g>`
  })
  const height = 128 + rows.length * 72
  const desc = rows
    .map((r) => `${r.name}: median ${formatMs(r.medianMs)} ms, p95 ${formatMs(r.p95Ms)} ms (${r.detail}).`)
    .join(" ")
  return `<svg xmlns="http://www.w3.org/2000/svg" width="880" height="${height}" viewBox="0 0 880 ${height}" role="img" aria-labelledby="title desc">
  <title id="title">Query latency vs. CLI search and TypeScript compiler</title>
  <desc id="desc">${esc(desc)}</desc>
  <rect width="100%" height="100%" fill="#101b2c" rx="12"/>
  <g font-family="Arial, sans-serif" font-size="16" fill="#edf4ff">
    <text x="24" y="34" font-size="20.5" font-weight="bold">Query latency vs. CLI search &amp; TypeScript compiler (ms, log scale)</text>
    <text x="24" y="57" font-size="13.5" fill="#b9c9de">${esc(`src/ (${files} TS files, ${formatBytes(totalSourceBytes)}) · Bun ${Bun.version} · ${process.platform} ${process.arch} · lower is better`)}</text>
    <rect x="225" y="69" width="13" height="13" rx="3" fill="#52d8bd"/><text x="244" y="80" font-size="13">Median</text>
    <rect x="325" y="69" width="13" height="13" rx="3" fill="#93b5ff"/><text x="344" y="80" font-size="13">p95</text>
    <text x="856" y="108" text-anchor="end" font-size="13" fill="#b9c9de">Result / Mode</text>
    ${ticks.join("\n    ")}
    ${body.join("\n    ")}
  </g>
</svg>\n`
}
