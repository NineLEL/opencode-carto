import { native, type NativeCompiledGlob, type NativeIgnoreRule } from "./native"

export interface IgnoreRule {
  regex: { source: string }
  pattern: string
  dirOnly: boolean
  negate: boolean
  prefix: string
}

export interface CompiledGlob {
  regex: { source: string }
  pattern: string
  dirOnly: boolean
}

export function compileGlob(pattern: string): CompiledGlob | undefined {
  const compiled = native.compileGlob(pattern)
  if (!compiled) return undefined
  return { regex: { source: compiled.pattern }, pattern: compiled.pattern, dirOnly: compiled.dirOnly }
}

export function parseIgnoreLine(raw: string, prefix: string): IgnoreRule | undefined {
  const rule = native.parseIgnoreLine(raw, prefix)
  if (!rule) return undefined
  return {
    regex: { source: rule.pattern },
    pattern: rule.pattern,
    dirOnly: rule.dirOnly,
    negate: rule.negate,
    prefix: rule.prefix,
  }
}

export function isIgnoredByRules(rules: IgnoreRule[], relPath: string, directory: boolean): boolean {
  if (!rules.length) return false
  const payload: NativeIgnoreRule[] = rules.map((r) => ({
    pattern: r.pattern,
    dirOnly: r.dirOnly,
    negate: r.negate,
    prefix: r.prefix,
  }))
  return native.isIgnoredByRules(payload, relPath, directory)
}

export function matchesGlobs(globs: CompiledGlob[], relPath: string, directory: boolean): boolean {
  if (!globs.length) return false
  const payload: NativeCompiledGlob[] = globs.map((g) => ({
    pattern: g.pattern,
    dirOnly: g.dirOnly,
  }))
  return native.matchesGlobs(payload, relPath, directory)
}

export function normalizePosix(path: string): string {
  return native.normalizePosix(path)
}
