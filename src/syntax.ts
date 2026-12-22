import ts from "typescript"
import type { GraphFile } from "./graph"
import { compactSignature, type DeclInfo, type ImportInfo } from "./scan"

// The compiler sees only the authorized window. No compiler host reads, module
// lookups, default libraries, project configuration or plugin execution.
function bind(file: string, text: string) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  const program = ts.createProgram(
    [file],
    {
      noLib: true,
      noResolve: true,
      allowJs: true,
      types: [],
      target: ts.ScriptTarget.Latest,
    },
    {
      getSourceFile: (path) => (path === file ? source : undefined),
      getDefaultLibFileName: () => "",
      writeFile() {},
      getCurrentDirectory: () => "",
      getCanonicalFileName: (s) => s,
      useCaseSensitiveFileNames: () => true,
      getNewLine: () => "\n",
      fileExists: (path) => path === file,
      readFile: () => undefined,
    },
  )
  return { source, checker: program.getTypeChecker(), incomplete: !!program.getSyntacticDiagnostics(source).length }
}

const has = (n: ts.Node, kind: ts.SyntaxKind) =>
  !!(ts.canHaveModifiers(n) && ts.getModifiers(n)?.some((m) => m.kind === kind))
const callable = (n: ts.Node) => ts.isArrowFunction(n) || ts.isFunctionExpression(n)

// Preserve the identifier node so the checker still sees its lexical binding.
function unwrapCallee(expr: ts.Expression): ts.Expression {
  while (
    ts.isParenthesizedExpression(expr) ||
    ts.isNonNullExpression(expr) ||
    ts.isAsExpression(expr) ||
    ts.isTypeAssertionExpression(expr) ||
    ts.isSatisfiesExpression(expr)
  )
    expr = expr.expression
  return expr
}

export function parseTypeScript(file: string, text: string) {
  const { source, checker, incomplete } = bind(file, text)
  const decls: [number, DeclInfo][] = []
  const graph: GraphFile = { file, symbols: [], calls: [], imports: [] }
  const constructions = new Set<ts.Identifier>()
  const pos = (node: ts.Node) => source.getLineAndCharacterOfPosition(node.getStart(source))
  const definitions = new Map<ts.Node, GraphFile["symbols"][number]>()
  const names = new Set<string>()
  const aliases = new Map<string, string[]>()
  const topLevel = new Set<DeclInfo>()
  const pending: { token: ts.Identifier; owner: string; receiver?: string; reference: boolean }[] = []
  let limited = false
  function visit(node: ts.Node, owner = "<module>") {
    if (pending.length + decls.length + graph.imports.length >= 16384) {
      limited = true
      return
    }
    const declare = (name: string, kind: string, fn = false, statement = node) => {
      const line = pos(node).line
      const exported = has(statement, ts.SyntaxKind.ExportKeyword) || has(statement, ts.SyntaxKind.PublicKeyword)
      const start = statement.getStart(source)
      const signature = compactSignature(text.slice(start, Math.min(statement.end, start + 512)))
      const decl = { name, kind, exported, signature }
      decls.push([line, decl])
      if (ts.isSourceFile(statement.parent)) topLevel.add(decl)
      if (!fn) return
      const parent = node.parent
      const prefix = ts.isClassLike(parent)
        ? (parent.name?.text ?? `class@${line + 1}`)
        : owner === "<module>"
          ? ""
          : owner
      owner = prefix ? `${prefix}.${name}` : name
      if (names.has(owner)) owner += `@${start}`
      names.add(owner)
      const symbol = {
        staticMember: ts.isMethodDeclaration(node) ? has(node, ts.SyntaxKind.StaticKeyword) : undefined,
        name: owner,
        kind,
        line: line + 1,
        end: source.getLineAndCharacterOfPosition(node.end).line + 1,
        exported,
        default: has(statement, ts.SyntaxKind.DefaultKeyword),
        namedExport: exported && !has(statement, ts.SyntaxKind.DefaultKeyword),
        referenced: false,
      }
      graph.symbols.push(symbol)
      definitions.set(node, symbol)
    }
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const reexport = ts.isExportDeclaration(node)
      const clause = reexport ? node.exportClause : node.importClause?.namedBindings
      const bindings: NonNullable<ImportInfo["bindings"]> = []
      if (!reexport && node.importClause?.name)
        bindings.push({ original: "default", local: node.importClause.name.text })
      if (clause && (ts.isNamedImports(clause) || ts.isNamedExports(clause))) {
        for (const e of clause.elements)
          bindings.push({ original: (e.propertyName ?? e.name).text, local: e.name.text, typeOnly: e.isTypeOnly })
      } else if (clause || reexport) bindings.push({ original: "*", local: clause?.name.text ?? "*" })
      if (node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
        const typeOnly =
          (reexport ? node.isTypeOnly : node.importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword) ||
          !!(bindings.length && bindings.every((b) => b.typeOnly))
        graph.imports.push({
          specifier: node.moduleSpecifier.text,
          line: pos(node).line + 1,
          reexport,
          bindings,
          typeOnly,
          aliases: bindings.flatMap((b) => [b.original, b.local]),
        })
      } else
        for (const b of bindings)
          if (!b.typeOnly && !(reexport && node.isTypeOnly))
            aliases.set(b.original, [...(aliases.get(b.original) ?? []), b.local])
      return
    }
    if (ts.isExportAssignment(node) && ts.isIdentifier(node.expression))
      aliases.set(node.expression.text, [...(aliases.get(node.expression.text) ?? []), "default"])
    if (ts.isFunctionDeclaration(node) && node.body) declare(node.name?.text ?? "default", "function", true)
    else if (ts.isMethodDeclaration(node) && node.body) declare(node.name.getText(source), "method", true)
    else if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      ts.isVariableDeclarationList(node.parent)
    ) {
      const kind =
        node.parent.flags & ts.NodeFlags.Const ? "const" : node.parent.flags & ts.NodeFlags.Let ? "let" : "var"
      const fn = !!node.initializer && callable(node.initializer)
      declare(node.name.text, fn ? "function" : kind, fn, node.parent.parent)
    } else if (ts.isClassDeclaration(node) && node.name) {
      declare(node.name.text, "class")
      if (ts.isSourceFile(node.parent)) {
        const parent = node.heritageClauses?.find((h) => h.token === ts.SyntaxKind.ExtendsKeyword)?.types[0]?.expression
        const exports = has(node, ts.SyntaxKind.ExportKeyword)
          ? [has(node, ts.SyntaxKind.DefaultKeyword) ? "default" : node.name.text]
          : []
        graph.classes ??= []
        graph.classes.push({
          name: node.name.text,
          parent: parent && ts.isIdentifier(parent) ? parent.text : undefined,
          exports,
        })
      }
      if (has(node, ts.SyntaxKind.DefaultKeyword)) graph.defaultClass = node.name.text
    } else if (ts.isInterfaceDeclaration(node)) declare(node.name.text, "interface")
    else if (ts.isTypeAliasDeclaration(node)) declare(node.name.text, "type")
    else if (ts.isEnumDeclaration(node)) declare(node.name.text, "enum")
    else if (ts.isModuleDeclaration(node)) declare(node.name.text, "namespace")
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const e = unwrapCallee(node.expression)
      if (ts.isNewExpression(node)) {
        if (ts.isIdentifier(e)) constructions.add(e)
        else if (ts.isPropertyAccessExpression(e) && ts.isIdentifier(e.name)) constructions.add(e.name)
      }
      const arg = node.arguments?.[0]
      if (
        (e.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(e) && e.text === "require")) &&
        arg &&
        ts.isStringLiteral(arg)
      ) {
        const p = node.parent
        const bindings = ts.isVariableDeclaration(p)
          ? ts.isIdentifier(p.name)
            ? [{ original: "*", local: p.name.text }]
            : p.name.elements.flatMap((el) =>
                ts.isBindingElement(el)
                  ? [{ original: (el.propertyName ?? el.name).getText(source), local: el.name.getText(source) }]
                  : [],
              )
          : []
        graph.imports.push({
          specifier: arg.text,
          bindings,
          aliases: bindings.map((b) => b.local),
          line: pos(node).line + 1,
        })
      } else if (ts.isIdentifier(e)) pending.push({ token: e, owner, reference: false })
      else if (ts.isPropertyAccessExpression(e) && ts.isIdentifier(e.name)) {
        const receiver = unwrapCallee(e.expression)
        pending.push({
          token: e.name,
          owner,
          receiver: ts.isIdentifier(receiver) ? receiver.text : "?",
          reference: false,
        })
      }
    } else if (
      ts.isIdentifier(node) &&
      ((ts.isCallExpression(node.parent) && node.parent.arguments.includes(node)) ||
        ts.isReturnStatement(node.parent) ||
        (ts.isVariableDeclaration(node.parent) && node.parent.initializer === node))
    ) {
      pending.push({ token: node, owner, reference: true })
    }
    ts.forEachChild(node, (child) => visit(child, owner))
  }
  visit(source)
  for (const cls of graph.classes ?? []) cls.exports.push(...(aliases.get(cls.name) ?? []))
  for (const s of graph.symbols) {
    s.aliases = aliases.get(s.name)
    if (s.aliases) {
      s.exported = true
      s.default ||= s.aliases.includes("default")
    }
  }
  for (const decl of topLevel) if (aliases.has(decl.name)) decl.exported = true
  for (const { token, owner, receiver, reference } of pending) {
    const symbol = checker.getSymbolAtLocation(token)
    const decl = symbol?.valueDeclaration
    const local = decl && definitions.get(decl)
    if (local) local.referenced = true
    // A parameter or non-callable local shadows any same-named import/global.
    if (
      !receiver &&
      decl &&
      !local &&
      !ts.isImportSpecifier(decl) &&
      !ts.isImportClause(decl) &&
      !graph.imports.some((i) => i.bindings?.some((b) => b.local === token.text) && i.line === pos(decl).line + 1)
    )
      continue
    let className: string | undefined
    let staticAccess: boolean | undefined
    if (receiver && !local && ts.isPropertyAccessExpression(token.parent)) {
      const obj = unwrapCallee(token.parent.expression)
      if (obj.kind === ts.SyntaxKind.ThisKeyword || obj.kind === ts.SyntaxKind.SuperKeyword) {
        const method = ts.findAncestor(obj, (n) => ts.isFunctionLike(n) && !ts.isArrowFunction(n))
        if (method && ts.isMethodDeclaration(method) && ts.isClassDeclaration(method.parent)) {
          const enclosing = method.parent.name?.text
          const cls = graph.classes?.find((item) => item.name === enclosing)
          className = obj.kind === ts.SyntaxKind.SuperKeyword ? cls?.parent : cls?.name
          staticAccess = has(method, ts.SyntaxKind.StaticKeyword)
        }
      }
      const base = checker.getSymbolAtLocation(obj)?.valueDeclaration
      const initializer = base && ts.isVariableDeclaration(base) ? base.initializer : obj
      if (initializer && ts.isNewExpression(initializer) && ts.isIdentifier(initializer.expression))
        className = initializer.expression.text
      else if (
        base &&
        (ts.isParameter(base) || ts.isVariableDeclaration(base)) &&
        base.type &&
        ts.isTypeReferenceNode(base.type) &&
        ts.isIdentifier(base.type.typeName)
      )
        className = base.type.typeName.text
      if (base && ts.isParameter(base) && !className) continue
    }
    const { line, character } = pos(token)
    graph.calls.push({
      name: token.text,
      line: line + 1,
      col: character + 1,
      owner,
      receiver,
      className,
      staticAccess,
      local: local?.name,
      construct: constructions.has(token) || undefined,
      reference,
    })
  }
  return { graph, decls, incomplete: limited || incomplete }
}
