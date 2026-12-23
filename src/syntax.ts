import type { GraphFile } from "./graph"
import { native } from "./native"
import type { DeclInfo } from "./scan"

export function parseTypeScript(
  file: string,
  text: string,
): { graph: GraphFile; decls: [number, DeclInfo][]; incomplete: boolean } {
  const result = native.parseTypescript(file, text)
  return {
    graph: result.graph,
    decls: result.decls.map((entry) => [entry.line, entry.decl]),
    incomplete: result.incomplete,
  }
}
