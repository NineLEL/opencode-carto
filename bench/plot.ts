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
