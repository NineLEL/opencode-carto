import { posix } from "node:path"
import type { GraphHit } from "./graph"
import type { Facts, Resolve } from "./relationships"

const operation =
  /^(?:find(?:Many|First|Unique|FirstOrThrow|UniqueOrThrow)|create(?:Many|ManyAndReturn)?|update(?:Many|ManyAndReturn)?|delete(?:Many)?|upsert|count|aggregate|groupBy|findRaw|aggregateRaw)$/

function schema(file: string, source: string) {
  const models = new Map<string, { name: string; line: number }>()
  const outputs = new Set<string>()
  // Preserve newlines, masking comments and quoted data before looking for declarations.
  const stripped = source.replace(/"(?:\\.|[^"\\\n])*"|\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)/g, (token) =>
    token.startsWith('"') ? token : token.replace(/[^\n]/g, " "),
  )
  const masked = stripped.replace(/"(?:\\.|[^"\\\n])*"/g, (token) => " ".repeat(token.length))
  let standard = !/^\s*generator\s+/m.test(masked)
  for (const match of masked.matchAll(/^\s*generator\s+\w+\s*\{([^}]*)\}/gm)) {
    const block = stripped.slice(match.index, match.index + match[0].length)
    if (!/\bprovider\s*=\s*"prisma-client(?:-js)?"/.test(block)) continue
    const output = block.match(/\boutput\s*=\s*"([^"\\]+)"/)
    if (output) outputs.add(posix.join(posix.dirname(file), output[1]))
    else if (!/\boutput\s*=/.test(block)) standard = true
  }
  for (const [index, line] of masked.split("\n").entries()) {
    const name = line.match(/^\s*model\s+([A-Za-z]\w*)\s*\{/)?.[1]
    if (name) models.set(name[0].toLowerCase() + name.slice(1), { name, line: index + 1 })
  }
  return { file, models, standard, outputs }
}

export function prismaHits(
  schemas: Map<string, string>,
  files: Map<string, Facts>,
  resolve: Resolve,
  matches: (s: string) => boolean,
  target?: string,
) {
  const declarations = Array.from(schemas, ([file, text]) => schema(file, text))
  const hits: GraphHit[] = []
  for (const [file, facts] of files) {
    for (const { recv, delegate, method, line, col } of facts.calls) {
      if (!delegate || !operation.test(method)) continue
      const client = resolve(file, recv)
      if (!client?.value?.new) continue
      const ctor = resolve(client.file, client.value.new)
      if (!ctor?.value?.source || ctor.value.name !== "PrismaClient") continue
      const source = ctor.value.source
      const path = source.startsWith(".")
        ? posix.join(posix.dirname(ctor.file), source).replace(/\.[cm]?[jt]s$/, "")
        : undefined
      const candidates = declarations.filter((d) =>
        source === "@prisma/client"
          ? d.standard
          : path && (d.outputs.has(path) || (posix.basename(path) === "client" && d.outputs.has(posix.dirname(path)))),
      )
      // No implicit choice between clients with indistinguishable generated imports.
      if (candidates.length !== 1) continue
      const declaration = candidates[0]
      const model = declaration.models.get(delegate)
      if (!model || (target && target !== file && target !== declaration.file)) continue
      if (![model.name, delegate, method, `${delegate}.${method}`, file, declaration.file].some(matches)) continue
      hits.push({
        file,
        line,
        col,
        kind: "prisma",
        symbol: model.name,
        target: declaration.file,
        score: 84,
        conf: "R",
        text: `R ${file}:${line} prisma ${delegate}.${method} -> ${declaration.file}:${model.line} model ${model.name}`,
      })
      if (hits.length >= 4096) return hits
    }
  }
  return hits
}
