import { analyze, type GraphFile } from "./graph"
import { normalizePosix } from "./glob"
import type { Query } from "./map"
import type { CursorMeta } from "./budget"
type Hit = Partial<ReturnType<typeof analyze>[number]> & { file: string; text: string; score: number }
export function pathFallback(
  input: Query,
  cursorMeta: CursorMeta & { to: string },
  graph: GraphFile[],
  depth: number,
  changedFiles: Set<string>,
  kinds: Set<string>,
  exportedOnly: boolean,
  signal: AbortSignal,
  graphMatch: (s: string) => boolean,
  hits: Hit[],
  supportingFile: (file: string) => unknown,
) {
  let clarification: string | undefined
  const start = input.query.trim()
  const destination = cursorMeta.to
  const accepts = (file: GraphFile) => !cursorMeta.targetFile || file.file === cursorMeta.targetFile
  const acceptsTo = (file: GraphFile) => !cursorMeta.toFile || file.file === cursorMeta.toFile
  const fileStem = (file: string) =>
    file
      .split("/")
      .at(-1)
      ?.replace(/\.(?:[cm]?[jt]sx?|rs|py|go|luau?|gd)$/i, "") ?? ""
  const pickUnique = (list: GraphFile[]) => {
    if (list.length <= 1) return list
    const primary = list.filter((f) => !supportingFile(f.file))
    return primary.length === 1 ? primary : list
  }
  const matchFilesByStem = (name: string, filter: (f: GraphFile) => boolean) => {
    const norm = normalizePosix(name).replace(/^\.\//, "")
    const baseName = fileStem(norm)
    if (!baseName) return []
    let found = graph.filter((f) => filter(f) && (f.file === norm || fileStem(f.file) === baseName))
    if (!found.length) {
      const lower = baseName.toLowerCase()
      found = graph.filter((f) => filter(f) && fileStem(f.file).toLowerCase() === lower)
    }
    return pickUnique(found)
  }
  const named = graph.some((f) => accepts(f) && f.calls.some((c) => c.owner === start || c.owner.endsWith(`.${start}`)))
  // Event/command modules often name the file after the event (messageCreate.ts)
  // and export execute(), run(), default, or top-level listener calls.
  const handlers = matchFilesByStem(start, (f) => accepts(f) && f.calls.length > 0)
  const origin = handlers.length === 1 ? handlers[0].file : undefined
  const originHasExecute = origin ? handlers[0].calls.some((c) => /(?:^|\.)execute$/.test(c.owner)) : false
  let classes = pickUnique(
    graph.filter((f) => acceptsTo(f) && f.classes?.some((c) => c.name === destination && !c.interface)),
  )
  if (!classes.length) {
    const lower = destination.toLowerCase()
    classes = pickUnique(
      graph.filter((f) => acceptsTo(f) && f.classes?.some((c) => c.name.toLowerCase() === lower && !c.interface)),
    )
  }
  const destClassName =
    classes.length === 1
      ? (classes[0].classes?.find((c) => c.name.toLowerCase() === destination.toLowerCase() && !c.interface)?.name ??
        destination)
      : destination
  const destFiles = classes.length ? classes : matchFilesByStem(destination, acceptsTo)
  const destFile = destFiles.length === 1 ? destFiles[0].file : undefined
  const methods =
    classes.length === 1
      ? classes[0].symbols
          .filter((s) => s.name.startsWith(destClassName + ".") && s.staticMember !== undefined)
          .map((s) => s.name)
      : []
  const originExported = origin
    ? new Set(handlers[0].symbols.filter((s) => s.exported || s.default).map((s) => s.name))
    : new Set<string>()
  const originRoots = origin
    ? originHasExecute
      ? [(s: string) => s === "execute"]
      : originExported.size
        ? [(s: string) => originExported.has(s)]
        : [(s: string) => s === "<module>"]
    : []
  const routes: ReturnType<typeof analyze>[] = []
  if (origin) {
    for (const rootMatch of originRoots) {
      const found = analyze(graph, "path", rootMatch, depth, changedFiles, false, origin, kinds, exportedOnly, {
        to: destination,
        toFile: cursorMeta.toFile,
        signal,
      })
      if (found.length) {
        routes.push(found)
        break
      }
    }
  }
  // Retain only a connected chain of calls to a method, constructor, or
  // exported symbol in the unique destination class/module. Receiver
  // resolution may be heuristic at any hop.
  if (!routes.length && (methods.length || origin || destFile)) {
    const goals = new Set(methods.map((method) => `${classes[0].file}:${method}`))
    if (classes.length === 1) goals.add(`${classes[0].file}:${destClassName}`)
    if (destFile) {
      for (const s of destFiles[0].symbols) {
        if (s.exported || s.name === destination || s.name.startsWith(destClassName + "."))
          goals.add(`${destFile}:${s.name}`)
      }
    }
    if (origin)
      for (const f of graph)
        if (acceptsTo(f)) for (const s of f.symbols) if (s.name === destination) goals.add(`${f.file}:${s.name}`)
    if (goals.size) {
      const attempts: [(s: string) => boolean, string | undefined][] = []
      if (named) attempts.push([graphMatch, cursorMeta.targetFile])
      for (const rootMatch of originRoots) attempts.push([rootMatch, origin])
      for (const [rootMatch, fromTarget] of attempts) {
        const tree = analyze(
          graph,
          "call-tree",
          rootMatch,
          depth,
          changedFiles,
          false,
          fromTarget,
          kinds,
          exportedOnly,
          { signal },
        )
        const reached = new Map<string, typeof tree>()
        for (const edge of tree.sort((a, b) => (a.hop ?? 1) - (b.hop ?? 1))) {
          if (!edge.target || !edge.hop) continue
          const prefix = edge.hop === 1 ? [] : reached.get(`${edge.file}:${edge.symbol}`)
          if (!prefix || prefix.length !== edge.hop - 1) continue
          const path = [...prefix, edge]
          if (goals.has(edge.target)) {
            routes.push(path)
            break
          }
          if (!reached.has(edge.target)) reached.set(edge.target, path)
        }
        if (routes.length) break
      }
    }
  }
  if (routes.length) {
    for (const edge of routes[0])
      hits.push({ ...edge, conf: "H", text: edge.text.replace(/^R /, "H ") + " (inferred endpoint)" })
    clarification = "Endpoint inferred from a handler file or class member; verify the named endpoints"
  } else if (origin && destFile && origin !== destFile && !kinds.size && !exportedOnly) {
    const imports = analyze(
      graph,
      "module-path",
      (s) => s === origin,
      depth,
      changedFiles,
      false,
      origin,
      new Set(),
      false,
      { to: destFile, toFile: destFile, signal },
    )
    const dynamicHits: Hit[] = []
    const genericMethods = new Set([
      "get",
      "set",
      "has",
      "add",
      "delete",
      "clear",
      "run",
      "init",
      "start",
      "stop",
      "on",
      "off",
      "once",
      "emit",
      "send",
      "reply",
      "fetch",
      "log",
      "warn",
      "error",
      "info",
      "debug",
      "map",
      "filter",
      "forEach",
      "push",
      "pop",
      "then",
      "catch",
      "finally",
      "toString",
      "valueOf",
      "keys",
      "values",
      "entries",
    ])
    const normToken = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "")
    const destTokens = new Set<string>()
    const clsToken = normToken(destClassName)
    if (clsToken.length >= 3) {
      destTokens.add(clsToken)
      const stripped = clsToken.replace(/(?:manager|service|controller|handler|store|client|engine)$/, "")
      if (stripped.length >= 3) destTokens.add(stripped)
    }
    const stemToken = normToken(fileStem(destFile))
    if (stemToken.length >= 3) {
      destTokens.add(stemToken)
      const stripped = stemToken.replace(/(?:manager|service|controller|handler|store|client|engine)$/, "")
      if (stripped.length >= 3) destTokens.add(stripped)
    }
    const destDir = destFile.split("/").slice(-2, -1)[0]
    if (destDir) {
      const dt = normToken(destDir)
      if (dt.length >= 4 && !/^(?:src|lib|app|core|utils|helpers|managers|services|events|commands)$/.test(dt))
        destTokens.add(dt)
    }
    const destMethodNames = new Set(methods.map((m) => m.slice(m.lastIndexOf(".") + 1).split("@")[0]))
    const byFile = new Map(graph.map((f) => [f.file, f]))
    const originGraph = byFile.get(origin)
    if (originGraph) {
      const scanQueue: { file: GraphFile; hop: number; ownerFilter?: (owner: string) => boolean }[] = [
        {
          file: originGraph,
          hop: 1,
          ownerFilter: originHasExecute
            ? (o) => /(?:^|\.)execute$/.test(o)
            : originExported.size
              ? (o) => originExported.has(o)
              : undefined,
        },
      ]
      const seenFiles = new Set<string>([origin])
      for (const entry of scanQueue) {
        for (const call of entry.file.calls) {
          if (call.reference) continue
          if (entry.ownerFilter && !entry.ownerFilter(call.owner)) continue
          const propChain = call.propertyPath
          if (propChain?.length) {
            const propTokens = propChain.map(normToken)
            const propMatch = propTokens.some((pt) =>
              [...destTokens].some((dt) => pt.length >= 3 && (pt === dt || pt.includes(dt) || dt.includes(pt))),
            )
            const methodMatch = destMethodNames.has(call.name) && !genericMethods.has(call.name)
            if (propMatch || (methodMatch && propChain.length >= 1)) {
              const targetMethod = destMethodNames.has(call.name)
                ? `${destFile}:${destClassName}.${call.name}`
                : `${destFile}:${destClassName}`
              const recvLabel = call.receiver ?? propChain.join(".")
              dynamicHits.push({
                file: entry.file.file,
                line: call.line,
                col: call.col,
                symbol: call.owner,
                target: targetMethod,
                kind: "calls",
                conf: "H",
                hop: entry.hop,
                score: (propMatch ? 88 : 74) - entry.hop * 4,
                text: `H ${entry.file.file}:${call.line} hop=${entry.hop} ${call.owner} calls? ${targetMethod} (dynamic receiver ${recvLabel})`,
              })
            }
          }
        }
        if (entry.hop < Math.min(depth, 2)) {
          for (const imp of entry.file.imports) {
            if (imp.typeOnly || !imp.target || seenFiles.has(imp.target)) continue
            const nextFile = byFile.get(imp.target)
            if (nextFile) {
              seenFiles.add(imp.target)
              scanQueue.push({ file: nextFile, hop: entry.hop + 1 })
            }
          }
        }
      }
    }
    if (dynamicHits.length) {
      hits.push(...dynamicHits.slice(0, 6))
      clarification = "Dynamic receiver candidate(s) via injected property; verify runtime binding"
    } else {
      for (const edge of imports)
        hits.push({ ...edge, conf: "H", text: edge.text.replace(/^R /, "H ") + " (import only)" })
      clarification = imports.length
        ? "Import chain only; runtime calls unverified"
        : `No static route between ${origin} and ${destFile}; check runtime registration or injected receivers`
    }
  } else if (classes.length || handlers.length || destFiles.length)
    clarification =
      "No resolved path. Specify the handler and Class.method with targetFile/toFile, or trace the destination."
  return clarification
}
