import type { GraphHit } from "./graph"
import type { BindingRef, Facts, Resolve, Site } from "./relationships"

type Endpoint = { file: string; line: number; path: string; verb: string; server: string; known: boolean }
type Mount = { parent: string; prefix?: string | null }
const key = (ref: BindingRef) => `${ref.file}:${ref.id}`
const verb = /^(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)$/
const join = (a: string, b: string) => a.replace(/\/$/, "") + "/" + b.replace(/^\//, "")
const clean = (s: string) => s.replace(/\/$/, "") || "/"
const valid = (s: string) =>
  /^\/(?!\/)/.test(s) && !/[\\\s?#]/.test(s) && !s.split("/").some((p) => p === ".." || p === ".")

function request(site: Site, ref: BindingRef, resolve: Resolve) {
  const { value, file, id } = ref
  const axios = value?.factory && value.method === "create" ? resolve(file, value.factory)?.value : value
  const fetch = id === "global:fetch" && !site.method
  if (!fetch && !(id === "global:axios" || (axios?.source === "axios" && axios.name === "default"))) return
  if (!site.url || site.base === null || site.child) return
  const method = (site.verb ?? site.method).toUpperCase()
  if (!verb.test(method)) return
  const base = site.base || value?.base
  const raw = base && !/^(?:\w+:)?\/\//.test(site.url) ? join(base, site.url) : site.url
  if (/^http:\/\//i.test(raw)) {
    try {
      const url = new URL(raw)
      if (url.username || url.password || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) return
      return { method, path: clean(url.pathname), origin: url.origin }
    } catch {
      return
    }
  }
  const path = raw.split(/[?#]/, 1)[0]
  if (valid(path)) return { method, path: clean(path), origin: "" }
}

function server(ref: BindingRef, resolve: Resolve) {
  const { value, file, id } = ref
  const factory = value?.factory ?? value?.new
  const source = factory && resolve(file, factory)
  if (
    source &&
    ((source.value?.source === "express" && ["Router", "default"].includes(source.value.name!)) ||
      (source.value?.source === "fastify" && ["fastify", "default"].includes(source.value.name!)) ||
      (source.value?.source === "hono" && source.value.name === "Hono"))
  )
    return { known: true, base: value?.base || "" }
  if (
    /^global:(app|router|fastify|server|api|hono)$/.test(id) ||
    (source && /^global:(express|fastify|Hono|Router)$/.test(source.id))
  )
    return { known: false, base: value?.base || "" }
}

function accepts(pattern: string, path: string) {
  const params = pattern.split("/")
  const parts = path.split("/")
  return params.length === parts.length && params.every((p, i) => p === parts[i] || (/^:\w+$/.test(p) && !!parts[i]))
}

export function httpHits(
  files: Map<string, Facts>,
  resolve: Resolve,
  matches: (s: string) => boolean,
  target?: string,
) {
  const endpoints: Endpoint[] = []
  const mounts = new Map<string, Mount[]>()
  const origins = new Map<string, Set<string>>()
  const requests = []
  for (const [file, facts] of files) {
    const next = file.match(/(?:^|\/)app\/(.*?)route\.[jt]sx?$/)
    if (next && (!next[1] || next[1].endsWith("/"))) {
      const path = clean("/" + next[1].replace(/\([^/]+\)\//g, "").replace(/\[(\w+)\]/g, ":$1"))
      if (!path.includes("["))
        for (const [method, line] of Object.entries(facts.lines)) {
          if (verb.test(method)) endpoints.push({ file, line, path, verb: method, server: file, known: true })
        }
    }
    for (const site of facts.calls) {
      if (site.delegate) continue
      const ref = resolve(file, site.recv)
      if (!ref) continue
      const req = request(site, ref, resolve)
      if (req) {
        requests.push({ ...req, file, line: site.line, col: site.col })
        continue
      }
      const owner = server(ref, resolve)
      if (!owner) continue
      const id = key(ref)
      if (site.port && ["localhost", "127.0.0.1", "::1"].includes(site.host ?? "")) {
        const allowed = origins.get(id) ?? new Set<string>()
        allowed.add(`http://${site.host === "::1" ? "[::1]" : site.host}${site.port === 80 ? "" : `:${site.port}`}`)
        origins.set(id, allowed)
      } else if (site.child) {
        const child = resolve(file, site.child)
        if (!child) continue
        const parents = mounts.get(key(child)) ?? []
        parents.push({ parent: id, prefix: site.url === null ? null : owner.base + (site.url ?? "") })
        mounts.set(key(child), parents)
      } else if (site.url && valid(site.url) && (site.handler || site.method === "route")) {
        const method = (site.verb ?? site.method).toUpperCase()
        if (verb.test(method) || method === "ALL")
          endpoints.push({
            file,
            line: site.line,
            path: clean(owner.base + site.url),
            verb: method,
            server: id,
            known: owner.known,
          })
      }
    }
  }
  // Expand only known literal mounts. Never invent an unprefixed path for an unknown mount.
  const routes = new Map<string, Endpoint[]>()
  for (const endpoint of endpoints) {
    const queue = [endpoint]
    for (let i = 0; i < queue.length && i < 32; i++) {
      const e = queue[i]
      const parents = mounts.get(e.server)
      if (parents) {
        for (const { parent, prefix } of parents) {
          if (queue.length >= 32) break
          if (prefix != null && (!prefix || valid(prefix)))
            queue.push({ ...e, server: parent, path: clean(join(prefix, e.path)) })
        }
      } else {
        const bucket = `${e.verb}:${e.path.split("/").length}`
        const group = routes.get(bucket) ?? []
        group.push(e)
        routes.set(bucket, group)
      }
    }
  }
  const hits: GraphHit[] = []
  for (const { file, line, col, path, method, origin } of requests) {
    const length = path.split("/").length
    const candidates = [...(routes.get(`${method}:${length}`) ?? []), ...(routes.get(`ALL:${length}`) ?? [])].filter(
      (e) => (!origin || origins.get(e.server)?.has(origin)) && accepts(e.path, path),
    )
    for (const e of candidates.slice(0, 16)) {
      if (target && target !== file && target !== e.file) continue
      if (![method, path, e.path, file, e.file, `${method} ${path}`].some(matches)) continue
      const conf = candidates.length === 1 && e.known && e.verb !== "ALL" ? "R" : "H"
      const symbol = `${method} ${e.path}`
      hits.push({
        file,
        line,
        col,
        symbol,
        kind: "http",
        conf,
        target: e.file,
        score: conf === "R" ? 85 : 65,
        text: `${conf} ${file}:${line} http${conf === "H" ? "?" : ""} ${symbol} -> ${e.file}:${e.line}`,
      })
      if (hits.length >= 4096) return hits
    }
  }
  return hits
}
