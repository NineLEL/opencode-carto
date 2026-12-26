import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { realpath } from "node:fs/promises"

export interface LspQuery {
  expectedPath?: string
  file: string
  absPath: string
  line: number
  character?: number
  symbol?: string
  kind: "decl" | "import" | "call"
}

export interface LspBridge {
  verify(query: LspQuery, signal: AbortSignal): Promise<boolean>
  discovery?: RawLspProvider
}

type Authorize = (action: "glob" | "read", path: string) => Promise<void>

export interface RawLspProvider {
  verify?: (query: LspQuery) => Promise<unknown> | unknown
  documentSymbol?: (args: unknown) => Promise<unknown> | unknown
  documentSymbols?: (args: unknown) => Promise<unknown> | unknown
  symbols?: (args: unknown) => Promise<unknown> | unknown
  definition?: (args: unknown) => Promise<unknown> | unknown
  goToDefinition?: (args: unknown) => Promise<unknown> | unknown
  references?: (args: unknown) => Promise<unknown> | unknown
  findReferences?: (args: unknown) => Promise<unknown> | unknown
  prepareCallHierarchy?: (args: unknown) => Promise<unknown> | unknown
  incomingCalls?: (args: unknown) => Promise<unknown> | unknown
}

function asProvider(value: unknown): RawLspProvider | undefined {
  if (!value || typeof value !== "object") return undefined
  const obj = value as RawLspProvider
  if (
    typeof obj.verify === "function" ||
    typeof obj.documentSymbol === "function" ||
    typeof obj.documentSymbols === "function" ||
    typeof obj.symbols === "function" ||
    typeof obj.definition === "function" ||
    typeof obj.goToDefinition === "function" ||
    typeof obj.references === "function" ||
    typeof obj.findReferences === "function" ||
    typeof obj.incomingCalls === "function"
  ) {
    return obj
  }
  return undefined
}

function extractProvider(hostContext: unknown): RawLspProvider | undefined {
  if (!hostContext || typeof hostContext !== "object") return undefined
  const ctx = hostContext as Record<string, unknown>
  const exp =
    ctx.experimental && typeof ctx.experimental === "object" ? (ctx.experimental as Record<string, unknown>) : undefined
  const client = ctx.client && typeof ctx.client === "object" ? (ctx.client as Record<string, unknown>) : undefined
  return asProvider(ctx.lsp) ?? asProvider(exp?.lsp) ?? asProvider(client?.lsp) ?? asProvider(ctx.languageServer)
}

function hasSymbolMatch(result: unknown, symbol: string | undefined, line: number): boolean {
  if (!Array.isArray(result) || !result.length) return false
  for (const item of result) {
    if (!item || typeof item !== "object") continue
    const rec = item as Record<string, unknown>
    const range = (rec.selectionRange ??
      rec.range ??
      (rec.location && typeof rec.location === "object"
        ? (rec.location as Record<string, unknown>).range
        : undefined)) as Record<string, unknown> | undefined
    const start = range?.start as Record<string, unknown> | undefined
    if (
      typeof start?.line === "number" &&
      typeof rec.name === "string" &&
      rec.name === symbol &&
      start.line + 1 === line
    )
      return true
    if (Array.isArray(rec.children) && hasSymbolMatch(rec.children, symbol, line)) return true
  }
  return false
}

async function hasLocationResult(result: unknown, expectedPath: string, authorize?: Authorize): Promise<boolean> {
  if (!result) return false
  if (Array.isArray(result)) return result.length === 1 && hasLocationResult(result[0], expectedPath, authorize)
  if (typeof result === "object") {
    const rec = result as Record<string, unknown>
    const start = (rec.range as { start?: { line: number; character: number } })?.start
    if (
      typeof rec.uri !== "string" ||
      !rec.uri.startsWith("file:") ||
      !start ||
      !Number.isInteger(start.line) ||
      start.line < 0 ||
      !Number.isInteger(start.character) ||
      start.character < 0
    )
      return false
    const candidate = fileURLToPath(rec.uri)
    if (candidate === expectedPath) return true
    if (!authorize) return false
    await authorize("glob", candidate)
    return (await realpath(candidate)) === expectedPath
  }
  return false
}

async function withTimeout<T>(work: Promise<T>, timeoutMs: number, signal: AbortSignal): Promise<T | undefined> {
  if (signal.aborted || timeoutMs <= 0) return undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let onAbort: (() => void) | undefined
  try {
    return await Promise.race<T | undefined>([
      work,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), timeoutMs)
        onAbort = () => resolve(undefined)
        signal.addEventListener("abort", onAbort, { once: true })
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
    if (onAbort) signal.removeEventListener("abort", onAbort)
  }
}

export function probeLspBridge(hostContext: unknown, authorize?: Authorize): LspBridge | undefined {
  const provider = extractProvider(hostContext)
  if (!provider) return undefined
  return {
    discovery: provider,
    async verify(query: LspQuery, signal: AbortSignal): Promise<boolean> {
      if (signal.aborted) return false
      try {
        if (authorize) await authorize("read", query.absPath)
      } catch {
        return false
      }
      if (signal.aborted) return false
      try {
        const position = {
          file: query.absPath,
          path: query.file,
          line: Math.max(0, query.line - 1),
          character: Math.max(0, (query.character ?? 1) - 1),
          symbol: query.symbol,
        }
        if (typeof provider.verify === "function") {
          const out = await withTimeout(Promise.resolve(provider.verify(query)), 150, signal)
          return out === true
        }
        if (query.kind === "decl") {
          const symFn = provider.documentSymbol ?? provider.documentSymbols ?? provider.symbols
          if (typeof symFn === "function") {
            const out = await withTimeout(Promise.resolve(symFn.call(provider, position)), 150, signal)
            if (hasSymbolMatch(out, query.symbol, query.line)) return true
          }
          return false
        }
        const defFn = provider.definition ?? provider.goToDefinition
        if (typeof defFn === "function" && query.expectedPath && query.kind === "call" && query.character) {
          if (authorize) await authorize("read", query.expectedPath)
          const out = await withTimeout(Promise.resolve(defFn.call(provider, position)), 150, signal)
          if (await hasLocationResult(out, query.expectedPath, authorize)) return true
        }
        return false
      } catch {
        return false
      }
    },
  }
}

export async function promoteHitsWithLsp<
  T extends {
    expectedFile?: string
    file: string
    text: string
    score: number
    conf?: "D" | "R" | "H"
    line?: number
    col?: number
    symbol?: string
    kind?: string
  },
>(
  base: string,
  hits: T[],
  bridge: LspBridge | undefined,
  signal: AbortSignal,
  maxProbes = 6,
  totalBudgetMs = 400,
): Promise<void> {
  if (!bridge || signal.aborted || maxProbes <= 0 || totalBudgetMs <= 0) return
  const candidates = hits
    .filter(
      (h) =>
        (h.conf === "H" || h.text.startsWith("H ")) &&
        h.line !== undefined &&
        (h.kind === "decl" || h.kind === "import" || h.kind === "call"),
    )
    .sort((a, b) => b.score - a.score || (a.text < b.text ? -1 : a.text > b.text ? 1 : 0))
    .slice(0, maxProbes)
  const deadline = performance.now() + totalBudgetMs
  for (const hit of candidates) {
    if (signal.aborted || performance.now() >= deadline) break
    try {
      const ok = await withTimeout(
        bridge.verify(
          {
            file: hit.file,
            absPath: join(base, hit.file),
            expectedPath: hit.expectedFile ? join(base, hit.expectedFile) : undefined,
            line: hit.line!,
            character: hit.col,
            symbol: hit.symbol,
            kind: hit.kind as "decl" | "import" | "call",
          },
          signal,
        ),
        deadline - performance.now(),
        signal,
      )
      if (!ok) continue
      hit.conf = "R"
      hit.text = hit.text.replace(/^H /, "R ").replace(/\b(calls|imports|re-exports|tests)\?/, "$1")
      hit.score += 6
    } catch {
      continue
    }
  }
}
