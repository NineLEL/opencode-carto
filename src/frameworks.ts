import { stripCommentsAndStrings } from "./scan"
export const CONFIG_FILE =
  /^(?:package\.json|tsconfig(?:\.\w+)?\.json|pnpm-workspace\.yaml|go\.work|go\.mod|Cargo\.toml|pyproject\.toml|turbo\.json|lerna\.json|Dockerfile|docker-compose\.ya?ml|wrangler\.(?:jsonc?|toml)|(?:vite|next|nuxt|astro|webpack|rollup|vitest|jest|eslint|prettier|tailwind)\.config\.(?:[cm]?[jt]s|mjs)|composer\.json|Gemfile|pom\.xml|build\.gradle(?:\.kts)?)$/i
export const WORKSPACE_FILE = /^(?:pnpm-workspace\.yaml|go\.work|turbo\.json|lerna\.json)$/i
export const NEXT_ROUTE_FILE = /(?:^|\/)(?:app|src\/app)\/.*(?:page|layout|route)\.[jt]sx?$/i

export interface FrameworkHit {
  line: number
  label: string
  scoreBoost: number
}

const HTTP_ROUTE =
  /\b(?:app|router|fastify|server|api|hono)\.(get|post|put|delete|patch|use)\(\s*["'`](\/[^"'`]{0,80})["'`]/
const PY_ROUTE = /^@(?:app|router|bp)\.(?:get|post|put|delete|patch|route)\(\s*["'](\/[^"']{0,80})["']/
const NEST_DEC = /^@(Controller|Module|Injectable)\(/
const OPENCODE_HOOK = /\b(Plugin\.define|ctx\.tool\.transform|ctx\.agent\.transform|ctx\.session\.hook)\b/
const DJANGO_URL = /\b(?:re_)?path\(\s*["']([^"']{0,80})["']/
const REACT_HOOK = /^(?:export\s+)?function\s+(use[A-Z]\w*)\s*\(/

export function detectFrameworkHits(
  filePath: string,
  rawLines: string[],
  mode: "routes" | "architecture",
): FrameworkHit[] {
  const hits: FrameworkHit[] = []
  if (mode === "routes" && NEXT_ROUTE_FILE.test(filePath)) {
    hits.push({ line: 1, label: "next route", scoreBoost: 36 })
  }
  const code = stripCommentsAndStrings(rawLines.join("\n"), filePath)
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i].trim().slice(0, 4096)
    const masked = (code[i] ?? "").trimStart()
    const visible = (m: RegExpExecArray | null) => (m && masked[m.index] === line[m.index] ? m : null)
    if (!line) continue
    if (mode === "routes") {
      const http = visible(HTTP_ROUTE.exec(line))
      if (http) {
        hits.push({ line: i + 1, label: `route ${http[1].toUpperCase()} ${http[2]}`, scoreBoost: 40 })
        continue
      }
      const py = visible(PY_ROUTE.exec(line))
      if (py) {
        hits.push({ line: i + 1, label: `endpoint ${py[1]}`, scoreBoost: 40 })
        continue
      }
      const dj = visible(DJANGO_URL.exec(line))
      if (dj && filePath.endsWith(".py")) {
        hits.push({ line: i + 1, label: `django route ${dj[1]}`, scoreBoost: 36 })
        continue
      }
      const hook = REACT_HOOK.exec(masked)
      if (hook) {
        hits.push({ line: i + 1, label: `react hook ${hook[1]}`, scoreBoost: 24 })
        continue
      }
    } else {
      const oc = OPENCODE_HOOK.exec(masked)
      if (oc) {
        hits.push({ line: i + 1, label: `opencode ${oc[1]}`, scoreBoost: 42 })
        continue
      }
      const nest = NEST_DEC.exec(masked)
      if (nest) {
        hits.push({ line: i + 1, label: `nestjs @${nest[1]}`, scoreBoost: 36 })
        continue
      }
    }
  }
  return hits
}
