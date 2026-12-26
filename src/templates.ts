// Project template value reads into the same UTF-16 window as the script.
// Both graph and semantic queries then use OXC's normal import/alias resolution.
type Range = { start: number; end: number }
type Attribute = { name: string; value: string; start: number }
type Frame = { tag: string; locals: Set<string>; skip: boolean }
const voidTag = /^(?:area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)$/
const identifier = /[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*/gu

function bind(frame: Frame, pattern: string) {
  for (const id of pattern.matchAll(identifier)) {
    if (!/^\s*:/.test(pattern.slice(id.index + id[0].length))) frame.locals.add(id[0])
  }
}

// Quoted literals, property names and object keys are not lexical references.
const tokens =
  /'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`|\/\*[^]*?\*\/|\/\/[^\n]*|[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*|\S/gu
const reserved =
  /^(?:true|false|null|undefined|this|new|typeof|instanceof|in|void|delete|return|if|else|await|async|function|let|var|const|class|throw|yield|of|as|default|import|export|super|switch|case|for|while|break|continue|try|catch|finally|do|with|debugger|enum|extends)$/

export function projectTemplate(source: string, script: string, blocks: Range[], dialect: "vue" | "svelte") {
  const svelte = dialect === "svelte"
  const stack: Frame[] = []
  const spans: (Range & { name: string })[] = []
  const shadowed = (name: string) => stack.some((frame) => frame.locals.has(name))
  const add = (name: string, start: number, width = name.length) => {
    if (shadowed(name) || reserved.test(name) || !/^[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*$/u.test(name))
      return
    spans.push({ start, end: start + width, name })
  }
  const expression = (text: string, start: number) => {
    const parts = [...text.matchAll(tokens)]
    const params = new Set<string>()
    for (const m of text.matchAll(/(?:\(([^()]*)\)|(?<![\w$])([\w$]+))\s*=>/g)) {
      for (const param of (m[1] ?? m[2]).matchAll(identifier)) params.add(param[0])
    }
    for (const [i, token] of parts.entries()) {
      const name = token[0]
      const prev = parts[i - 1]?.[0]
      if (prev === "." || params.has(name) || (parts[i + 1]?.[0] === ":" && (prev === "{" || prev === ","))) continue
      add(name, start + token.index)
    }
  }
  const vue = (attrs: Attribute[], frame: Frame) => {
    const loop = attrs.find((a) => a.name === "v-for")
    if (loop) {
      const match = /^(.*?\S)\s+(?:in|of)\s+([^]+)$/s.exec(loop.value.trimStart())
      if (!match) return
      expression(match[2], loop.start + loop.value.length - match[2].length)
      bind(frame, match[1])
    }
    for (const a of attrs) {
      if (
        /^(?:v-bind(?:[.:]|$)|v-on(?:[.:]|$)|v-model(?:[.:]|$)|[:@.]|v-(?:if|else-if|show|html|text)$)/.test(a.name)
      ) {
        expression(a.value, a.start)
      }
    }
    for (const a of attrs) if (/^(?:#|v-slot(?:[:.]|$))/.test(a.name)) bind(frame, a.value)
  }

  const directive = (body: string, start: number) => {
    const parent = stack.at(-1)
    if (body.startsWith("/")) {
      if (parent?.tag === "#" + body.slice(1).trim()) stack.pop()
      return
    }
    if (body.startsWith(":")) {
      if (!parent?.tag.startsWith("#")) return
      parent.locals.clear()
      if (/^:(?:then|catch)\s/.test(body)) bind(parent, body.slice(body.indexOf(" ") + 1))
      if (body.startsWith(":else if ")) expression(body.slice(9), start + 9)
      return
    }
    if (body.startsWith("#")) {
      const tag = body.split(/\s/, 1)[0]
      const frame: Frame = { tag, locals: new Set(), skip: false }
      const value = body.slice(tag.length)
      const separator =
        tag === "#each" ? /\s+as\s+/.exec(value) : tag === "#await" ? /\s+(?:then|catch)\s+/.exec(value) : null
      expression(value.slice(0, separator?.index), start + tag.length)
      if (separator) {
        const pattern = value.slice(separator.index + separator[0].length)
        bind(frame, pattern.split("(", 1)[0])
        stack.push(frame)
        if (pattern.includes("(")) {
          const key = pattern.slice(pattern.indexOf("("))
          expression(key, start + body.length - key.length)
        }
      } else stack.push(frame)
      return
    }
    if (body.startsWith("@const ") && parent) {
      const eq = body.indexOf("=")
      if (eq > 0) {
        expression(body.slice(eq + 1), start + eq + 1)
        bind(parent, body.slice(7, eq))
      }
    } else expression(body, start)
  }

  const tags = svelte
    ? /<!--[^]*?(?:-->|$)|<\/?([a-zA-Z][\w:.-]*)(?=[\s/>])((?:[^<>"'{]|"[^"]*"|'[^']*'|\{(?:[^{}]|\{[^{}]*\})*\})*)>|\{((?:[^{}]|\{[^{}]*\})*)\}/g
    : /<!--[^]*?(?:-->|$)|<\/?([a-zA-Z][\w:.-]*)(?=[\s/>])((?:[^<>"']|"[^"]*"|'[^']*')*)>|\{\{([^]*?)(?:\}\}|$)/g
  let block = 0
  for (let m; (m = tags.exec(source));) {
    if (tags.lastIndex === blocks[block]?.start && m[1]?.toLowerCase() === "script") {
      tags.lastIndex = blocks[block++].end + 1
      continue
    }
    if (m[0].startsWith("<!--")) continue
    const parent = stack.at(-1)
    if (m[3] !== undefined) {
      if (stack.length >= 128) break
      if (svelte && !parent?.skip) directive(m[3], m.index + 1)
      else if (parent && !parent.skip) expression(m[3], m.index + 2)
      continue
    }
    const tag = m[1]
    if (m[0][1] === "/") {
      if (parent?.tag === tag) stack.pop()
      continue
    }
    if (stack.length >= 128) break
    const frame: Frame = {
      tag,
      locals: new Set(),
      skip: svelte ? !!parent?.skip || tag === "style" || tag === "script" : parent ? parent.skip : tag !== "template",
    }
    stack.push(frame)
    if (svelte) {
      if (!frame.skip) {
        if (/^[A-Z]/.test(tag)) add(tag, m.index + 1)
        const offset = m.index + 1 + tag.length
        const locals: string[] = []
        for (const a of m[2].matchAll(
          /(?:let:([\w$]+)\s*=\s*)?\{((?:[^{}]|\{[^{}]*\})*)\}|(?:let|bind|class):([\w$]+)(?![\w$]|\s*=)/g,
        )) {
          if (a[1] || a[0].startsWith("let:")) locals.push(a[2] ?? a[3])
          else if (a[3]) add(a[3], offset + a.index + a[0].indexOf(":") + 1)
          else expression(a[2], offset + a.index + 1)
        }
        for (const local of locals) bind(frame, local)
      }
      if (m[0].endsWith("/>") || voidTag.test(tag)) stack.pop()
      continue
    }
    const attrs: Attribute[] = []
    for (const a of m[2].matchAll(/([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) {
      const value = a[2] ?? a[3] ?? a[4] ?? ""
      const end = m.index + 1 + tag.length + a.index + a[0].length
      attrs.push({ name: a[1], value, start: end - value.length - (a[2] !== undefined || a[3] !== undefined ? 1 : 0) })
      if (a[1] === "v-pre") frame.skip = true
    }
    if (!frame.skip) {
      vue(attrs, frame)
      if (/^[A-Z]|-/.test(tag)) {
        const component = tag.replace(/(?:^|-)([a-z])/g, (_, c) => c.toUpperCase())
        add(component, m.index + 1, tag.length)
      }
    }
    if (m[0].endsWith("/>") || voidTag.test(tag)) stack.pop()
  }

  // One array per group of adjacent identifiers; commas and brackets occupy
  // masked delimiters. No injected function calls or extra lines.
  const out = (script + source.slice(script.length).replace(/[^\r\n]/g, " ")).split("")
  let last = -1
  for (const { start, end, name } of spans.sort((a, b) => a.start - b.start)) {
    if (start <= last || start < 1 || end >= out.length) continue
    let left = start - 1
    let right = end
    while (left > last && /[\r\n]/.test(out[left])) left--
    while (right < out.length && /[\r\n]/.test(out[right])) right++
    if (right === out.length || out[right] !== " " || left < 0) continue
    if (
      last >= 0 &&
      (left - last < 2 || out[last + 1] !== " ") &&
      !blocks.some((b) => last < b.start && b.start < start)
    ) {
      out[last] = ","
    } else {
      if (last >= 0 && out[last + 1] === " ") out[last + 1] = ";"
      out[left] = "["
    }
    for (let i = 0; i < name.length; i++) out[start + i] = name[i]
    out[right] = "]"
    last = right
  }
  if (last >= 0 && last + 1 < out.length && out[last + 1] === " ") out[last + 1] = ";"
  return out.join("")
}
