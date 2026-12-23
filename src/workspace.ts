import { lstat, open, opendir, realpath } from "node:fs/promises"
import { dirname, join, relative } from "node:path"
import { loadTsPaths, resolveModule, type TsPaths } from "./resolve"
import { normalizePosix } from "./glob"
import { native } from "./native"

type Allow = (action: "read" | "glob", path: string) => Promise<void>

// Resolution is memoized per traversal, never across permission or config changes.
export function workspaceResolver(base: string, allow: Allow, signal: AbortSignal) {
  const configs = new Map<string, TsPaths | undefined>()
  const packages = new Map<string, { dir: string; manifest: Record<string, unknown> }>()
  const results = new Map<string, string | undefined>()
  let discovered = false
  async function manifest(dir: string) {
    const path = join(dir, "package.json")
    await allow("glob", path)
    const stat = await lstat(path).catch(() => undefined)
    if (!stat?.isFile() || stat.size > 32768 || (await realpath(path).catch(() => "")) !== path) return
    await allow("read", path)
    signal.throwIfAborted()
    const handle = await open(path, "r")
    try {
      const buffer = Buffer.alloc(stat.size)
      await handle.read(buffer)
      const data = JSON.parse(buffer.toString())
      if (typeof data?.name === "string") packages.set(data.name, { dir, manifest: data })
      return data?.workspaces?.packages ?? data?.workspaces
    } catch {
      return
    } finally {
      await handle.close()
    }
  }
  async function discover() {
    discovered = true
    const declared = await manifest(base)
    const patterns: unknown[] = Array.isArray(declared) ? [...declared] : []
    const pnpm = join(base, "pnpm-workspace.yaml")
    await allow("glob", pnpm)
    const stat = await lstat(pnpm).catch(() => undefined)
    if (stat?.isFile() && stat.size <= 65536 && (await realpath(pnpm).catch(() => "")) === pnpm) {
      await allow("read", pnpm)
      const handle = await open(pnpm, "r")
      const data = Buffer.alloc(stat.size)
      await handle.read(data).finally(() => handle.close())
      for (const row of native.parsePnpmWorkspace(data.toString())) patterns.push(row)
    }
    let remaining = 256
    for (const pattern of patterns.slice(0, 32)) {
      if (typeof pattern !== "string" || !/^[\w@-]+(?:\/[\w@-]+)*(?:\/\*)?$/.test(pattern)) continue
      const dir = join(base, pattern.replace(/\/\*$/, ""))
      await allow("glob", dir)
      if ((await realpath(dir).catch(() => "")) !== dir) continue
      if (!pattern.endsWith("/*")) {
        await manifest(dir)
        continue
      }
      const stream = await opendir(dir).catch(() => undefined)
      if (!stream) continue
      for await (const item of stream) {
        signal.throwIfAborted()
        if (--remaining < 0) return
        if (item.isDirectory() && !item.isSymbolicLink() && /^[\w@-]/.test(item.name))
          await manifest(join(dir, item.name))
      }
    }
  }
  async function resolve(file: string, spec: string) {
    if (file.endsWith(".py") && /^[.\w]+$/.test(spec)) {
      const dots = spec.match(/^\.+/)?.[0].length ?? 0
      const path = "../".repeat(Math.max(0, dots - 1)) + spec.slice(dots).replaceAll(".", "/")
      for (const from of dots ? [file] : ["__root__.py", file]) {
        for (const ext of [".py", "/__init__.py"]) {
          const target = await resolveModule(base, from, "./" + path + ext, undefined, signal, allow)
          if (target) return target
        }
      }
      return
    }
    if (!spec.startsWith(".") && !spec.startsWith("node:")) {
      let dir = dirname(join(base, file))
      for (let n = 0; n < 12; n++) {
        if (!configs.has(dir)) {
          const co = await loadTsPaths(dir, allow, signal, base)
          configs.set(dir, co && { ...co, baseUrl: join(relative(base, dir), co.baseUrl) })
        }
        const config = configs.get(dir)
        if (config) {
          const target = await resolveModule(base, file, spec, config, signal, allow)
          if (target) return target
        }
        if (dir === base) break
        dir = dirname(dir)
      }
      if (!discovered) await discover()
      const name = spec
        .split("/")
        .slice(0, spec.startsWith("@") ? 2 : 1)
        .join("/")
      const pkg = packages.get(name)
      if (!pkg) return
      const choices = native.resolvePackageExportChoices(pkg.manifest, spec, name)
      for (const choice of choices) {
        const target = await resolveModule(
          base,
          normalizePosix(relative(base, join(pkg.dir, "package.json"))),
          choice,
          undefined,
          signal,
          allow,
        )
        if (target) return target
      }
      return
    }
    return resolveModule(base, file, spec, undefined, signal, allow)
  }
  return async (file: string, spec: string) => {
    const key = `${file.endsWith(".py")}\0${dirname(file)}\0${spec}`
    if (!results.has(key)) results.set(key, await resolve(file, spec))
    return results.get(key)
  }
}
