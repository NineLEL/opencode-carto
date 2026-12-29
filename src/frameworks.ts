import { native } from "./native"

export const CONFIG_FILE =
  /^(?:package\.json|tsconfig(?:\.\w+)?\.json|pnpm-workspace\.yaml|go\.work|go\.mod|Cargo\.toml|rust-toolchain(?:\.toml)?|\.?rustfmt\.toml|\.?clippy\.toml|deny\.toml|Cross\.toml|build\.rs|pyproject\.toml|turbo\.json|lerna\.json|Dockerfile|docker-compose\.ya?ml|wrangler\.(?:jsonc?|toml)|(?:vite|next|nuxt|astro|webpack|rollup|vitest|jest|eslint|prettier|tailwind)\.config\.(?:[cm]?[jt]s|mjs)|composer\.json|Gemfile|pom\.xml|build\.gradle(?:\.kts)?|project\.godot|export_presets\.cfg|plugin\.cfg|[\w.-]+\.project\.json|wally\.toml|pesde\.toml|aftman\.toml|rokit\.toml|selene\.toml|stylua\.toml|\.luaurc|\.darklua\.json5?|\.eslintrc(?:\.(?:js|cjs|mjs|json|ya?ml))?|\.prettierrc(?:\.(?:js|cjs|mjs|json|ya?ml|toml))?|\.babelrc(?:\.json)?|\.editorconfig|\.npmrc|\.nvmrc|\.carto\.json)$/i
export const WORKSPACE_FILE = /^(?:pnpm-workspace\.yaml|go\.work|turbo\.json|lerna\.json)$/i
export const ENTRY_FILE =
  /(?:^|\/)(?:index|main|lib|mod|build|app|server|bootstrap|cli|__main__)\.|(?:^|\/)init\.luau?$|\.(?:server|client)\.luau?$/i

export interface FrameworkHit {
  line: number
  label: string
  scoreBoost: number
}

export function detectFrameworkHits(
  filePath: string,
  rawLines: string[],
  mode: "routes" | "architecture" | "error",
): FrameworkHit[] {
  return native.detectFrameworkHits(filePath, rawLines, mode)
}
