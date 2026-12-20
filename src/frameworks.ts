import ts from "typescript"
import { isTypeScriptLike, stripCommentsAndStrings } from "./scan"
import { ERROR_ORIGIN } from "./git"
export const CONFIG_FILE =
  /^(?:package\.json|tsconfig(?:\.\w+)?\.json|pnpm-workspace\.yaml|go\.work|go\.mod|Cargo\.toml|pyproject\.toml|turbo\.json|lerna\.json|Dockerfile|docker-compose\.ya?ml|wrangler\.(?:jsonc?|toml)|(?:vite|next|nuxt|astro|webpack|rollup|vitest|jest|eslint|prettier|tailwind)\.config\.(?:[cm]?[jt]s|mjs)|composer\.json|Gemfile|pom\.xml|build\.gradle(?:\.kts)?)$/i
export const WORKSPACE_FILE = /^(?:pnpm-workspace\.yaml|go\.work|turbo\.json|lerna\.json)$/i
export const NEXT_ROUTE_FILE = /(?:^|\/)app\/(?:[^/]+\/)*(?:page|layout|route)\.[jt]sx?$/i

export interface FrameworkHit {
  line: number
  label: string
  scoreBoost: number
}

const HTTP_RECEIVER = /^(?:app|router|fastify|server|api|hono)$/
const HTTP_METHOD = /^(?:get|post|put|delete|patch|use|options|head|all)$/
const PY_ROUTE = /^@(?:app|router|bp)\.(?:get|post|put|delete|patch|route)\(\s*["'](\/[^"']{0,80})["']/
const NEST_DEC = /^@(Controller|Module|Injectable)\(/
const OPENCODE_HOOK = /\b(Plugin\.define|ctx\.tool\.transform|ctx\.agent\.transform|ctx\.session\.hook)\b/
const DJANGO_URL = /\b(?:re_)?path\(\s*["']([^"']{0,80})["']/

// Use syntax coordinates for multiline registrations and ignore source-like
// text in comments, regexes, templates and test fixtures.
function syntaxHits(file: string, text: string, mode: "routes" | "error" | "architecture", hits: FrameworkHit[]) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false)
  function visit(node: ts.Node) {
    function add(label: string, scoreBoost: number) {
      hits.push({ line: source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1, label, scoreBoost })
    }
    if (mode === "routes") {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const method = node.expression.name.text,
          receiver = node.expression.expression,
          path = node.arguments[0]
        if (
          ts.isIdentifier(receiver) &&
          HTTP_RECEIVER.test(receiver.text) &&
          HTTP_METHOD.test(method) &&
          path &&
          ts.isStringLiteralLike(path) &&
          /^\/[\P{Cc}]{0,255}$/u.test(path.text)
        ) {
          add(`route ${method.toUpperCase()} ${path.text}`, 40)
        }
      } else if (
        ((ts.isFunctionDeclaration(node) && node.body) ||
          (ts.isVariableDeclaration(node) &&
            node.initializer &&
            (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer)))) &&
        node.name &&
        ts.isIdentifier(node.name) &&
        /^use[A-Z]/.test(node.name.text)
      ) {
        add(`react hook ${node.name.text}`, 24)
      }
    } else if (mode === "architecture") {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const name = node.expression.getText(source)
        if (OPENCODE_HOOK.exec(name)?.[0] === name) add(`opencode ${name}`, 42)
      } else if (ts.isDecorator(node) && ts.isCallExpression(node.expression)) {
        const nest = NEST_DEC.exec(node.getText(source))
        if (nest) add(`nestjs @${nest[1]}`, 36)
      }
    } else if (
      ts.isThrowStatement(node) ||
      (ts.isNewExpression(node) && /^(?:[A-Z]\w*)?Error$/.test(node.expression.getText(source))) ||
      (ts.isCallExpression(node) && node.expression.getText(source) === "Promise.reject")
    ) {
      add("error origin", 36)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
}

export function detectFrameworkHits(
  filePath: string,
  rawLines: string[],
  mode: "routes" | "architecture" | "error",
): FrameworkHit[] {
  const hits: FrameworkHit[] = []
  if (mode === "routes" && NEXT_ROUTE_FILE.test(filePath)) {
    hits.push({ line: 1, label: "next route", scoreBoost: 36 })
  }
  const text = rawLines.join("\n")
  if (isTypeScriptLike(filePath)) {
    syntaxHits(filePath, text, mode, hits)
    return hits
  }
  if (mode === "architecture" || (mode === "routes" && !filePath.endsWith(".py"))) return hits
  const code = stripCommentsAndStrings(text, filePath)
  for (let i = 0; i < rawLines.length; i++) {
    const line = rawLines[i].slice(0, 4096)
    const masked = code[i] ?? ""
    const visible = (m: RegExpExecArray | null) => (m && masked[m.index] === line[m.index] ? m : null)
    if (!line) continue
    if (mode === "routes") {
      const py = masked.trimStart().startsWith("@") && PY_ROUTE.exec(line.trimStart())
      if (py) {
        hits.push({ line: i + 1, label: `endpoint ${py[1]}`, scoreBoost: 40 })
        continue
      }
      const dj = visible(DJANGO_URL.exec(line))
      if (dj && filePath.endsWith(".py")) {
        hits.push({ line: i + 1, label: `django route ${dj[1]}`, scoreBoost: 36 })
        continue
      }
    } else if (ERROR_ORIGIN.test(masked)) {
      hits.push({ line: i + 1, label: "error origin", scoreBoost: 36 })
    }
  }
  return hits
}
