export function traversalPriority(
  query: string,
  targets: (string | undefined)[],
  intent: string,
  source: RegExp,
  supportingFile: (path: string) => unknown,
) {
  const subject = query.trim().slice(0, 200).replaceAll("\\", "/")
  const paths = targets.filter((v): v is string => !!v).map((v) => v.replaceAll("\\", "/"))
  if (subject.includes("/") || source.test(subject)) paths.push(subject)
  const tokens = (s: string): string[] =>
    s
      .replace(/(\p{Ll}|\d)(\p{Lu})/gu, "$1 $2")
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu) ?? []
  const words = tokens(subject.slice(subject.lastIndexOf("/") + 1).replace(source, ""))
  const key = words.join("")
  const parts = new Set(words.filter((word) => word.length >= 3))
  return (path: string, directory: boolean) => {
    if (paths.some((p) => p === path || (directory && p.startsWith(path + "/")))) return 6
    if (!key) return 0
    const name = path.slice(path.lastIndexOf("/") + 1)
    const stem = tokens(directory ? name : name.replace(source, ""))
    const whole = stem.join("")
    const rank = whole === key ? 5 : stem.includes(key) || parts.has(whole) ? 4 : stem.some((s) => parts.has(s)) ? 3 : 0
    if (rank && intent !== "test" && intent !== "tests" && supportingFile(path)) return 1
    return rank
  }
}
