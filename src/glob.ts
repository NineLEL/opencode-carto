export interface IgnoreRule {
  regex: RegExp
  dirOnly: boolean
  negate: boolean
  prefix: string
}

export function compileGlob(pattern: string): { regex: RegExp; dirOnly: boolean } | undefined {
  let line = pattern
    .replace(/\r$/, "")
    .replace(/(?<!\\)[ \t]+$/, "")
    .trimStart()
  if (!line || line.startsWith("#")) return undefined
  if (line.startsWith("\\#") || line.startsWith("\\!")) line = line.slice(1)
  const dirOnly = line.endsWith("/")
  if (dirOnly) line = line.slice(0, -1)
  const anchored = line.startsWith("/") || line.includes("/")
  if (line.startsWith("/")) line = line.slice(1)
  if (!line) return undefined
  const escaped = line
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*\//g, "\0D")
    .replace(/\*\*/g, "\0S")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]")
    .replace(/\0D/g, "(?:.*/)?")
    .replace(/\0S/g, ".*")
  const regex = new RegExp(anchored ? `^${escaped}(?:$|/)` : `(?:^|/)${escaped}(?:$|/)`)
  return { regex, dirOnly }
}

export function parseIgnoreLine(raw: string, prefix: string): IgnoreRule | undefined {
  const trimmed = raw
    .replace(/\r$/, "")
    .replace(/(?<!\\)[ \t]+$/, "")
    .trimStart()
  if (!trimmed || trimmed.startsWith("#")) return undefined
  const negate = trimmed.startsWith("!")
  const body = negate ? trimmed.slice(1) : trimmed
  const compiled = compileGlob(body)
  if (!compiled) return undefined
  return { regex: compiled.regex, dirOnly: compiled.dirOnly, negate, prefix }
}

export function isIgnoredByRules(rules: IgnoreRule[], relPath: string, directory: boolean): boolean {
  let skip = false
  for (const rule of rules) {
    if (rule.dirOnly && !directory) continue
    if (rule.prefix && !relPath.startsWith(rule.prefix + "/")) continue
    const target = rule.prefix ? relPath.slice(rule.prefix.length + 1) : relPath
    if (rule.regex.test(target)) skip = !rule.negate
  }
  return skip
}

export function matchesGlobs(
  globs: { regex: RegExp; dirOnly: boolean }[],
  relPath: string,
  directory: boolean,
): boolean {
  return globs.some((g) => (!g.dirOnly || directory) && g.regex.test(relPath))
}

export function normalizePosix(path: string): string {
  return path.replace(/\\/g, "/")
}
