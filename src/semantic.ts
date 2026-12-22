import ts from "typescript"
import type { GraphFile, GraphHit } from "./graph"

export const semanticIntents = ["definitions", "usages", "hierarchy", "implementations", "flow"] as const
type Mode = (typeof semanticIntents)[number]
export function semanticReport(
  windows: Map<string, string>,
  files: GraphFile[],
  mode: Mode,
  matches: (name: string) => boolean,
  depth: number,
  signal: AbortSignal,
  targetFile?: string,
  expression?: string,
) {
  // Resolve only the edges that the permission-checked workspace resolver supplied.
  const sources = new Map(
    [...windows].map(([file, text]) => [file, ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)]),
  )
  const targets = new Map(files.map((f) => [f.file, new Map(f.imports.map((i) => [i.specifier, i.target]))]))
  const program = ts.createProgram(
    [...sources.keys()],
    { target: ts.ScriptTarget.Latest, allowJs: true, noLib: true, types: [], jsx: ts.JsxEmit.Preserve },
    {
      getSourceFile: (file) => sources.get(file),
      getDefaultLibFileName: () => "",
      writeFile() {},
      getCurrentDirectory: () => "",
      getCanonicalFileName: (s) => s,
      useCaseSensitiveFileNames: () => true,
      getNewLine: () => "\n",
      fileExists: (file) => sources.has(file),
      readFile: () => undefined,
      resolveModuleNames: (names, from) =>
        names.map((name) => {
          const file = targets.get(from)?.get(name)
          return file && sources.has(file) ? { resolvedFileName: file } : undefined
        }),
    },
  )
  const checker = program.getTypeChecker()
  const hits: GraphHit[] = []
  function resolve(n: ts.Node) {
    let s =
      ts.isIdentifier(n) && ts.isShorthandPropertyAssignment(n.parent)
        ? checker.getShorthandAssignmentValueSymbol(n.parent)
        : checker.getSymbolAtLocation(n)
    if (s && s.flags & ts.SymbolFlags.Alias) s = checker.getAliasedSymbol(s)
    return s?.declarations?.length ? s : undefined
  }
  const fileOf = (s: ts.Symbol) => s.declarations![0].getSourceFile().fileName
  const key = (s: ts.Symbol) => `${fileOf(s)}:${s.name}`
  const selected = (s: ts.Symbol) =>
    (!targetFile || s.declarations?.some((d) => d.getSourceFile().fileName === targetFile)) &&
    (matches(s.name) ||
      s.declarations?.some((d) => {
        const name = (d as ts.NamedDeclaration).name
        return name && ts.isIdentifier(name) && matches(name.text)
      }))
  function record(n: ts.Node, kind: string, symbol: string, target?: string, hop?: number, conf: "R" | "H" = "R") {
    const source = n.getSourceFile(),
      file = source.fileName
    const { line, character } = source.getLineAndCharacterOfPosition(n.getStart(source))
    hits.push({
      file,
      line: line + 1,
      col: character + 1,
      kind,
      symbol,
      target,
      hop,
      conf,
      score: 100 - (hop ?? 0),
      text: `${conf} ${file}:${line + 1} ${hop ? `hop=${hop} ` : ""}${symbol} ${kind}${target ? ` ${target}` : ""}`,
    })
  }
  type Link = { to: ts.Symbol; at: ts.Node; kind: string }
  const links = new Map<ts.Symbol, Link[]>(),
    roots = new Set<ts.Symbol>()
  function link(from: ts.Symbol | undefined, to: ts.Symbol | undefined, at: ts.Node, kind: string) {
    if (!from || !to || from === to) return
    const list = links.get(from) ?? []
    list.push({ to, at, kind })
    links.set(from, list)
  }
  function value(n: ts.Node): ts.Symbol | undefined {
    if (ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isAwaitExpression(n) || ts.isNonNullExpression(n))
      return value(n.expression)
    if (ts.isPropertyAccessExpression(n)) return resolve(n.name)
    if (ts.isIdentifier(n)) return resolve(n)
    if (ts.isCallExpression(n)) return resolve(n.expression)
  }
  function walk(n: ts.Node, owner?: ts.Symbol) {
    signal.throwIfAborted()
    if (ts.isFunctionLike(n)) {
      owner = n.name ? resolve(n.name) : ts.isVariableDeclaration(n.parent) ? resolve(n.parent.name) : undefined
    }
    if (ts.isIdentifier(n)) {
      const s = resolve(n)
      if (s) {
        const definition = s.declarations?.some((d) => (d as ts.NamedDeclaration).name === n)
        if (
          mode === "definitions" &&
          definition &&
          selected(s) &&
          (!targetFile || n.getSourceFile().fileName === targetFile)
        )
          record(n, "definition", n.text)
        if (mode === "usages" && !definition && selected(s)) {
          const p = n.parent
          let reference: ts.Node = ts.isPropertyAccessExpression(p) && p.name === n ? p : n
          while (ts.isParenthesizedExpression(reference.parent)) reference = reference.parent
          const parent = reference.parent
          const kind =
            ts.isCallExpression(parent) && parent.expression === reference
              ? "calls"
              : ts.isNewExpression(parent) && parent.expression === reference
                ? "constructs"
                : ts.isBinaryExpression(parent) &&
                    parent.left === reference &&
                    parent.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
                    parent.operatorToken.kind <= ts.SyntaxKind.LastAssignment
                  ? "writes"
                  : ts.isImportSpecifier(p) || ts.isImportClause(p)
                    ? "imports"
                    : ts.isExportSpecifier(p)
                      ? "exports"
                      : ts.isTypeNode(p)
                        ? "type"
                        : "reads"
          record(n, kind, n.text, key(s))
        }
        if (
          mode === "flow" &&
          definition &&
          (expression ? owner && selected(owner) && n.text === expression : selected(s))
        )
          roots.add(s)
      }
    }
    if (mode === "flow") {
      if (ts.isVariableDeclaration(n) && n.initializer)
        link(value(n.initializer), resolve(n.name), n.name, "assigned to")
      if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.EqualsToken)
        link(value(n.right), value(n.left), n.left, "assigned to")
      if (ts.isReturnStatement(n) && n.expression) link(value(n.expression), owner, n.expression, "returned by")
      if (ts.isArrowFunction(n) && !ts.isBlock(n.body)) link(value(n.body), owner, n.body, "returned by")
      if (ts.isCallExpression(n) || ts.isNewExpression(n)) {
        const fn = checker.getResolvedSignature(n)?.declaration
        if (fn)
          n.arguments?.forEach((arg, i) => {
            const param = fn.parameters[i]
            if (param) link(value(arg), resolve(param.name), arg, "passed to")
          })
      }
    }
    if (
      (mode === "hierarchy" || mode === "implementations") &&
      (ts.isClassDeclaration(n) || ts.isInterfaceDeclaration(n)) &&
      n.name
    ) {
      const child = resolve(n.name)
      if (child && selected(child)) roots.add(child)
      for (const clause of n.heritageClauses ?? [])
        for (const base of clause.types) {
          const parent = resolve(base.expression)
          if (parent && selected(parent)) roots.add(parent)
          const extendsType = clause.token === ts.SyntaxKind.ExtendsKeyword
          link(parent, child, n.name, extendsType ? "extended by" : "implemented by")
          if (mode === "hierarchy") link(child, parent, base, extendsType ? "extends" : "implements")
        }
    }
    ts.forEachChild(n, (c) => walk(c, owner))
  }
  for (const s of sources.values()) walk(s)
  let frontier = [...roots]
  const reported = new Set<string>()
  const seen = new Set(frontier)
  for (let hop = 1; hop <= depth && frontier.length; hop++) {
    const next: ts.Symbol[] = []
    for (const s of frontier)
      for (const edge of links.get(s) ?? []) {
        const pair = [s, edge.to].map((x) => `${key(x)}@${x.declarations![0].pos}`)
        if (mode === "hierarchy") pair.sort()
        const edgeKey = pair.join("\0")
        if (reported.has(edgeKey)) continue
        reported.add(edgeKey)
        record(edge.at, edge.kind, s.name, key(edge.to), hop, mode === "flow" ? "H" : "R")
        if (seen.has(edge.to)) continue
        seen.add(edge.to)
        next.push(edge.to)
      }
    frontier = next
  }
  return hits
}
