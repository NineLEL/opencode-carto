# Carto quality checks

For the next major release, use the [v4.0.0 acceptance criteria and evidence checklist](v4-acceptance.md). The measurements below describe the earlier baseline.

Baseline (3.2.0, Bun 1.4.5, Windows): 89 tests passed, 0 failed, 806 assertions. Lint reported zero errors and warnings. Formatting and type checking passed. The original ten caller fixtures returned all five expected locations and no extras.

| Query on `src` | Warm median (ms) | Warm p95 (ms) | Maximum bytes |
| --- | ---: | ---: | ---: |
| trace | 12.18 | 18.14 | 198 |
| callers | 11.64 | 17.76 | 135 |
| dependents | 13.34 | 18.59 | 143 |

Repeat `bun run bench` on the same machine and compare multiple runs. Only the very first query starts in a fresh process. Treat these figures as observations for this checkout.

## Review findings and acceptance checks

- `src/syntax.ts` inspects the immediate callee. Parentheses and TypeScript assertions hide an otherwise direct call. Check imported aliases, namespace members and shadowed parameters together.
- `src/budget.ts` always adds a header for shared prefixes of four characters or more. Two short paths can grow. Compare the UTF-8 lengths including line breaks.
- Cursor storage repeatedly counts the graph of every retained page when saving a new one. Check eviction order, replacement and consumption against the existing limits.
- `bench/accuracy.ts` scores file and line. Require every expected location exactly once and a completed traversal, including when the page budget forces multiple calls.

Run `bun run release:check` before packaging. Check the package from a clean installation as well. For scale testing run `bun run bench:scale` separately; file traversal and synthetic module lookup measure different operations. Real projects with path aliases, generated code and multiple languages require separate evaluation.
