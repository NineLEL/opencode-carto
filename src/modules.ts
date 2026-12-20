import type { GraphFile, GraphHit } from "./graph"

export function shortest<T>(
  roots: string[],
  edges: (key: string) => T[],
  dest: (edge: T) => string,
  goal: (key: string) => boolean,
  depth: number,
): T[] {
  const seen = new Set(roots)
  const prev = new Map<string, { key: string; edge: T }>()
  let frontier = roots
  for (let hop = 0; hop < depth && frontier.length; hop++) {
    const next: string[] = []
    for (const key of frontier)
      for (const edge of edges(key)) {
        const end = dest(edge)
        if (seen.has(end)) continue
        seen.add(end)
        prev.set(end, { key, edge })
        if (goal(end)) {
          const path: T[] = []
          for (let link = prev.get(end); link; link = prev.get(link.key)) path.push(link.edge)
          return path.reverse()
        }
        next.push(end)
      }
    frontier = next
  }
  return []
}

const boundary = (file: string) => {
  const parts = file.split("/")
  return parts.length === 1
    ? "."
    : parts.slice(0, parts.length > 2 && /^(src|packages|apps|lib)$/.test(parts[0]) ? 2 : 1).join("/")
}

export function moduleReport(
  files: GraphFile[],
  intent: "module-path" | "modules" | "diagram" | "boundaries" | "health" | "unused-exports",
  matches: (s: string) => boolean,
  all: boolean,
  depth: number,
  targetFile?: string,
  to?: string,
) {
  const incoming = new Map<string, Set<string>>()
  const used = new Map<string, Set<string>>()
  const links = new Map<string, GraphHit[]>()
  const hits: GraphHit[] = []
  for (const f of files) {
    const edges: GraphHit[] = []
    links.set(f.file, edges)
    for (const imp of f.imports) {
      const target = imp.target
      if (!target) continue
      const refs = incoming.get(target) ?? new Set<string>()
      refs.add(f.file)
      incoming.set(target, refs)
      const names = used.get(target) ?? new Set<string>()
      for (const binding of imp.bindings ?? []) names.add(binding.original)
      used.set(target, names)
      const kind = imp.typeOnly ? "type-import" : imp.reexport ? "re-exports" : "imports"
      edges.push({
        file: f.file,
        line: imp.line,
        kind,
        symbol: f.file,
        target,
        conf: "R",
        score: 60,
        text: `R ${f.file}:${imp.line} ${kind} ${target}`,
      })
    }
  }
  if (intent === "module-path") {
    const roots = files.filter((f) => (targetFile ? f.file === targetFile : matches(f.file))).map((f) => f.file)
    return shortest(
      roots,
      (k) => links.get(k) ?? [],
      (e) => e.target!,
      (k) => k === to,
      depth,
    ).map((e, i) => ({
      ...e,
      score: 100 - i,
      hop: i + 1,
      text: e.text.replace(`:${e.line} `, `:${e.line} hop=${i + 1} `),
    }))
  }
  for (const f of files) {
    if (targetFile && targetFile !== f.file) continue
    const selected = all || matches(f.file)
    if (intent === "health" && selected) {
      const consumers = incoming.get(f.file)?.size ?? 0
      const unresolved = f.imports.filter((i) => !i.target).length
      hits.push({
        file: f.file,
        line: 1,
        kind: "health",
        symbol: f.file,
        conf: "D",
        score: consumers + unresolved,
        text: `D ${f.file}:1 imports=${f.imports.length} consumers=${consumers} unresolved=${unresolved} functions=${f.symbols.length} calls=${f.calls.filter((c) => !c.reference).length}`,
      })
    } else if (intent === "unused-exports") {
      const names = used.get(f.file)
      if (names?.has("*")) continue
      for (const sym of f.symbols) {
        if (
          !sym.exported ||
          (!selected && !matches(sym.name)) ||
          names?.has(sym.name) ||
          (sym.default && names?.has("default")) ||
          sym.aliases?.some((a) => names?.has(a))
        )
          continue
        hits.push({
          file: f.file,
          line: sym.line,
          kind: "unused-export",
          symbol: sym.name,
          conf: "H",
          score: 50,
          text: `H ${f.file}:${sym.line} unused export? ${sym.name}`,
        })
      }
    } else if (intent === "diagram") {
      for (const edge of links.get(f.file) ?? [])
        if (selected || matches(edge.target!))
          hits.push({
            ...edge,
            kind: "dot",
            text: `R ${f.file}:${edge.line} ${JSON.stringify(f.file)} -> ${JSON.stringify(edge.target)};`,
          })
    } else if (intent === "modules" || intent === "boundaries") {
      for (const e of links.get(f.file) ?? [])
        if ((selected || matches(e.target!)) && (intent === "modules" || boundary(f.file) !== boundary(e.target!)))
          hits.push(e)
    }
  }
  return hits
}
