# Carto 4.0.0 release criteria

> **Historical note:** This checklist documents the original acceptance criteria for `4.0.0` (published). For the current **v5.0.0** Rust-core architecture, verification gates, and benchmark baselines, see [architecture.md](architecture.md), [quality.md](quality.md), and [workload.md](workload.md).

Decision: **Blocked pending evidence.** Baseline: [v3.2.7](https://github.com/NineLEL/opencode-carto/tree/v3.2.7) (`ef34cb7`). This document sets the targets for the next major release. All eight gates must pass on the release candidate. A missing result, skipped required check or open release blocker keeps the decision blocked.

## How to use this checklist

Before implementation, record the intended breaking changes, supported languages and features, exact host versions, benchmark inputs and expected answers. Review these choices before tuning. Record any later change to a threshold or exclusion with its rationale and reviewer. Rerun both versions when the comparison changes.

For each candidate, copy the table into its release report. Record the full commit, package checksum, operating systems, hardware, tool versions, date and commands. Replace each pending entry with a result, reviewer and link to reproducible evidence. A source change requires new candidate verification. Keep raw benchmark samples and failed runs with the report.

| Gate | Required evidence | Status |
| --- | --- | --- |
| 1. Correctness | Module and intent review, regression tests, resolved findings | Pending |
| 2. Accuracy | Independent labels, expected and actual hits, scores per language | Pending |
| 3. Performance | Paired baseline and candidate runs, raw samples and comparison | Pending |
| 4. Compatibility | CI matrix and live OpenCode results for the packed plugin | Pending |
| 5. Reliability | Repeatable stress runs, seeds and failure traces | Pending |
| 6. Migration | Verified examples, change log, upgrade and rollback results | Pending |
| 7. Agent discoverability and adoption | Paired agent runs, tool choices, task scores and context costs by model | Pending |
| 8. Release | Clean build, complete test totals, artifact identity and sign-off | Pending |

## 1. Correctness

- Inventory every source module and every public intent from `validIntents`. An independent reviewer records file, behavior, test coverage and findings for each. Confirm each finding against source and reproduce it before changing behavior. Keep a failing regression case and its passing result after the fix.
- For every intent, test a matching query, an empty result, invalid input, applicable filters, and each supported output format. Check both budget boundaries. Require valid JSON, UTF-8 byte counts including footers within budget, and explicit reporting of incomplete coverage.
- Require all supported deterministic fixtures to match exactly. Document each intentional behavior change and its migration path. Block on crashes, incorrect confirmed relationships in regression cases, silent truncation, stale results, permission failures or changes to user files during read-only searches.

## 2. Accuracy

Run `bun run bench:heldout ../labels.json > ../accuracy.jsonl` on reviewed, trusted Git checkouts. Paths are relative to the labels file. The input shape below illustrates one case; repeat across the required projects and languages. Supply every expected resolved hit for each query. Negative labels identify inspected non-calls at their potential target. Coordinates are one-based. Keep labels and logs outside the measured trees. Reviewers must check repository identity, coverage, label quality and independence. The runner verifies clean commits and scores observed returns, with a separate heuristic count.

```json
{
  "reviewer": "reviewer name",
  "projects": [{
    "repository": "owner/project", "root": "./project", "commit": "full Git commit", "monorepo": true,
    "cases": [{
      "query": "save", "targetFile": "src/api.ts", "scope": "src",
      "positive": [{"file":"src/client.ts","line":3,"col":1,"target":"src/api.ts:save"}],
      "negative": [{"file":"src/client.ts","line":5,"col":9,"target":"src/api.ts:save"}]
    }]
  }]
}
```

Retain the 210 TypeScript examples as a regression suite. Build a separate held-out set from at least three pinned external repositories, including a monorepo. For each language advertised with resolved caller support, label at least 100 real call sites and 100 negative examples across at least two projects. Include aliases, shadowing, same-name symbols, callbacks and indirect calls. For scanner-only languages, test each advertised capability on positive and negative examples and publish its limits.

Have a reviewer independent of the implementation confirm labels before scoring. Compare complete result sets using query, caller path, line, column and target identity. Count incorrect targets as a false positive and a missed expected hit. Count duplicate returns as errors. Report heuristic results separately. For resolved callers require **precision ≥99% and recall ≥98% per supported language**. Publish TP, FP and FN counts: precision = TP/(TP+FP), recall = TP/(TP+FN). Missing denominators block scoring. Never use a pooled score to hide a failing language.

## 3. Performance and context size

Use the [workload guide](workload.md) and run `bun run bench`, `bun run bench:workload` and `bun run bench:scale`. Include Carto and the external repositories. Pin the same queries, budgets, source revisions, machine and runtime for both versions. Alternate execution order. Verify answers and page completion before comparing speed.

- Per workload and version, collect at least five fresh-process searches and five batches of 100 warm searches. Report first-search median, warm p50/p95/p99, peak process RSS, page count and total UTF-8 bytes across all pages. Record OS cache conditions. Use `bun run bench:paired` as described in the [workload guide](workload.md#paired-40-measurements) for the full caller sample count. The 20-round workload script alone is insufficient.
- Compare medians of batch metrics. Require cold median, warm p50 and p95, peak RSS and total bytes within 10% of baseline for equivalent results. Investigate and record every p99 regression over 10%. Report workloads with changed answers separately and agree on an absolute budget before measuring them.
- Require complete traversal of 10,000 synthetic files and correct path lookup in the 100,000-module graph. Report token counts only with the tokenizer and version named.

## 4. Compatibility

`bun run test:host` builds, packs and installs the plugin, repeats the simulated host tests, then uses `opencode debug agents --standalone` in a temporary project to verify one Carto agent from the installed package directory. Record the CLI version. This registration check covers only part of the live host matrix.

After building, run `bun bench/installed.ts --live 2.6.2 2.6.7`. The first pin matches our plugin dependency and the second was the latest V2 CLI on 2026-12-22. CI runs this command on each OS. It installs platform binaries into temporary directories with install scripts disabled. A standalone server loads the installed package, then a test driver captures its registered executor and invokes it with an allowed and a denied session. It verifies caller coordinates, denial, cancellation, registry reload and disposal. The driver supplies the invocation context and abort signal. No model credentials are required. Confirm the supported version range again at candidate freeze.

Run the full checks on Windows and Linux. Retain package smoke tests on Node 20, 22 and 24 unless a reviewed breaking change revises the supported matrix. Pin the oldest and newest supported OpenCode V2 versions at candidate freeze. Run the packed plugin on each supported host and OS combination in a clean project.

Verify installation, single tool and agent registration, an actual caller query with known output, a denied read, cancellation, reload without duplicate registration, and cleanup. Save host versions, transcripts and pass/fail counts. The simulated host in `bun run test:installed` provides separate regression evidence.

## 5. Reliability

Run `bun run bench:reliability > ../reliability.jsonl` for seeds 1–100 in each of four modes: disabled, memory, host fact storage and standalone persistence. Every seed checks parallel and foreign sessions, conflicting resumes, cancellation before and after consumption, restart, same-size and same-mtime edits, renames, deletion, recreation, eviction and fresh-scan parity. The CLI stops on failure and logs a replay command, for example `bun run bench:reliability 1 1 persistent`. CI runs one seed per mode as a smoke test.

Run at least 100 seeded repetitions per scenario. Exercise parallel sessions, duplicate resumes, cancellation before and after cursor consumption, recovery, cache eviction, edits preserving size and timestamp, renames, deletion and recreation. Test caches disabled, memory reuse and supported persistent modes. Use `checkStale` for the content verification guarantee.

Compare results with a fresh scan of the same snapshot. Require zero mixed snapshots, cross-session results, duplicated or missing rows on unchanged complete traversals, hangs or unhandled rejections. Require at most one successful consumer per cursor. Verify explicit restart instructions after invalidation. Record every seed and a reproduction command for failures.

## 6. Documentation and migration

List each incompatible change and its replacement in the changelog. Provide a short installation example, a first query with expected output, explanations of confidence and pagination, supported language limits, configuration changes, cache handling and rollback to 3.2.7. Run every documented example in a clean fixture. Have a second person follow the upgrade and rollback instructions using a working 3.2.7 project. Record any manual steps and verify the original query after rollback.

## 7. Agent discoverability and adoption

Agents should discover Carto from ordinary questions like “What calls this function?” or “What changes if I rename it?” Users should be able to ask these questions without naming a tool.

### Planned changes

- Lead the tool description with tasks: find implementations, trace callers, explore unfamiliar code and assess change impact. Explain when to delegate multi-file exploration to the Carto subagent and what evidence it returns.
- Support a first call with just a natural-language `query`. Evaluate intent inference while preserving explicit intent choices. Give concise next steps for incomplete or ambiguous results.
- Offer an optional `AGENTS.md` example covering intent selection, cursor continuation and verification of heuristic results. Preserve existing project instructions and require user approval for edits.
- Evaluate three guidance modes where the host supports them: `passive` registers the tool and subagent only, `balanced` recommends Carto for relevant questions, and `preferred` suggests it as the first navigation step. Respect explicit user and project instructions in every mode.

### Benchmark and acceptance targets

Before testing, label navigation tasks, tasks where Carto is an appropriate first choice, and unrelated controls. Record expected evidence and correct answers. Include direct lookups, multi-file investigations and tasks requiring no repository access. Keep competing tools enabled. Use prompts that never name Carto.

Run paired trials in fresh sessions across multiple models on the same repository revisions. Compare v3.2.7 with the candidate's default configuration, then test each guidance mode separately. Keep model settings, prompts, tool availability and budgets fixed. Test the default without a custom `AGENTS.md` snippet. Report optional guidance separately. Apply these targets to the candidate default for each tested model:

| Metric | Target |
| --- | ---: |
| Navigation tasks using Carto directly or through its subagent | ≥90% |
| Carto selected as the first navigation tool when appropriate | ≥80% |
| First Carto queries returning relevant evidence without reformulation | ≥95% of tasks using Carto |
| Unrelated tasks invoking Carto | ≤5% |
| Total context tokens on paired navigation tasks | ≥30% reduction from baseline |
| Total navigation tool calls on paired navigation tasks | ≥30% reduction from baseline |
| Correct task answers across the full suite | At least the baseline count |

Include subagent calls and tokens in totals. Keep failed trials in the results. Save prompts, model versions, tokenizer, tool traces, latency, counts, denominators and independently scored answers. Missing measurements or undefined comparisons leave the gate pending.

## 8. Release decision

### Automated publication checks

The tag workflow (`.github/workflows/publish.yml`) verifies that the tag matches `package.json` and runs `bun run release:verify`, `bun run bench:scale`, `bun run bench:workload`, `bun run bench`, and `npm pack --dry-run` before publishing. To validate an optional full release report locally, run `bun bench/evidence.ts report.json 4.0.0 <full-commit>` using the following fields:

- `version`, `commit`: exact package version and full Git commit.
- `gates`: entries for `correctness`, `accuracy`, `performance`, `compatibility`, `reliability`, `migration`, `adoption`, `release`. Each needs `status` equal to `pass`, a named `reviewer` and an HTTPS `evidence` link.
- `models`: keyed by exact model version. For each model supply arrays `baseline` (3.2.7), `balanced`, `passive`, `preferred`. Use the same unique `task` IDs and `category` labels across all runs. Use `first` for a navigation task where Carto should lead, `navigation` for other navigation tasks and `control` for unrelated tasks. Give repeated trials distinct IDs.
- Each trial records `task`, `category`, `trace` (HTTPS), integer `tokens` and `calls` including delegated work, and booleans `correct`, `used` (Carto invoked), `first` (Carto selected first), `useful` (first Carto response provided relevant evidence). Score all tasks, including failures.

The checker calculates adoption thresholds from the supplied data. Reviewers must check trace authenticity, task labels, artifact identity and evidence links before approval. Keep private data out of the variable.

From a clean checkout run `bun install --frozen-lockfile`, `bun run release:verify`, `bun run bench:accuracy` and the performance checks above. Record exact pass, fail, skip and assertion counts separately for source and installed tests. Require zero lint errors or warnings, zero type errors, passing formatting and build checks, zero failed or skipped required tests, and all required CI jobs passing. Reproduce a clean build twice and compare unpacked file inventories and content hashes.

Record remaining limitations, issue links and reviewer sign-off. Confirm the package version, change log, candidate commit and tested artifact match. Mark ready only when all eight rows pass. Tagging and publication require explicit release authorization.
