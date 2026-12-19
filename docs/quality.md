# Code quality — Bun Harness

Status: **Proposal**. Nothing here is implemented yet. The limits and tools below become rules when marked as decided in `docs/decisions.md` (D17).

## Principles

1. **Greenfield, zero debt.** The repo starts with no violations. Any new rule enters with the gate active from the first commit. There is no long-term "warning" mode.
2. **Single gate, source of truth.** `bun run check` runs everything. CI runs the same command. If it passes locally and fails in CI, the bug is in the gate, not in the developer.
3. **Failures must be actionable.** Each rule has a clear message and a fix path. No silent suppression.
4. **Mechanical rules, not opinions.** If a rule cannot be checked by a tool, it goes to human review and lives in `AGENTS.md`, not here.
5. **The agent is the main user.** Gate errors must be readable by an agent that can fix them without extra context.

## Tools (proposal)

| Area                   | Tool                                                                                                                                            | Why                                                                                                                                |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Types                  | `tsc --noEmit` with `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`                                                          | Base already exists in `tsconfig.json`.                                                                                            |
| General and typed lint | ESLint + `typescript-eslint` (`strict-type-checked`)                                                                                            | Type-aware rules (`no-floating-promises`, `no-misused-promises`) are essential in async queue code.                                |
| Complexity             | ESLint core (`complexity`, `max-depth`, `max-params`, `max-lines-per-function`, `max-lines`) + `eslint-plugin-sonarjs` (`cognitive-complexity`) | Core covers mechanical limits; sonarjs measures cognitive complexity, which catches nested code that cyclomatic complexity misses. |
| Formatting             | Prettier (or Biome formatter, see Q2)                                                                                                           | Formatting is not discussed in review.                                                                                             |
| Modules                | `dependency-cruiser`                                                                                                                            | Layer and cycle rules (`madge` covers only cycles).                                                                                |
| Dead code              | `knip`                                                                                                                                          | Unused exports, files, and dependencies.                                                                                           |
| Duplication            | `jscpd`                                                                                                                                         | Catches copied blocks that complexity does not see.                                                                                |
| Secrets                | `gitleaks`                                                                                                                                      | Anthropic, WhatsApp, and AWS keys never enter the history.                                                                         |
| Coverage               | `bun test --coverage` with a threshold                                                                                                          | See the Tests section.                                                                                                             |
| Hooks                  | `lefthook` (see Q4)                                                                                                                             | Feedback before the commit, without replacing CI.                                                                                  |

## Proposed limits

Line counts ignore blank lines and comments.

| Metric                  | Limit                                | Note                                           |
| ----------------------- | ------------------------------------ | ---------------------------------------------- |
| Lines per file          | 300                                  | A large file usually has two responsibilities. |
| Lines per function      | 50                                   |                                                |
| Parameters per function | 4                                    | Above this, use a named object.                |
| Cyclomatic complexity   | 10                                   | ESLint `complexity`.                           |
| Cognitive complexity    | 15                                   | `sonarjs/cognitive-complexity`.                |
| Block depth             | 3                                    | `max-depth`.                                   |
| Statements per function | 20                                   | `max-statements`.                              |
| Duplication             | 10 lines or more, max 2% of the code | `jscpd`.                                       |

The numbers are a starting point. Change them only with a written justification in `docs/decisions.md`, never with a local `eslint-disable`.

## Type and code safety rules

Forbidden, with a lint error:

- Explicit `any` and `@ts-ignore`. Use `@ts-expect-error` with a description if it is unavoidable.
- Non-null assertion (`!`).
- Type assertion (`as`) outside edge parsers. At the edge (SQS, Lambda, WhatsApp, Anthropic responses, Mongo), data goes through schema validation before becoming a domain type (see Q3).
- An empty `catch`, or one that swallows the error without logging or re-throwing.
- `console.*` in `src/`. Use the project logger.
- Promise without `await`, `return`, or handling (`no-floating-promises`).
- `.only` and `.skip` in tests.
- Export without an explicit return type on public functions.

## Layered architecture

`dependency-cruiser` enforces these rules (layers in `docs/architecture.md`, section 3a):

- `domain/` imports no other layer.
- `repositories/` and `dtos/` import only `domain/` (dtos also use zod).
- `services/` does not import `controllers/` or `dtos/`.
- Nothing imports `index.ts`.
- No dependency cycles.
- Test code does not go into `src/`.

Verified: a temporary `domain/` file importing `dtos/` fails the gate with `domain-is-isolated`.

This separation is what makes the dedupe and reply logic testable without network.

## Suppressions

- `eslint-disable` requires a description (`eslint-comments/require-description`).
- `reportUnusedDisableDirectives` is active: a suppression that is no longer needed fails the gate.
- The gate reports the suppression count. Initial budget: **zero** suppressions in `src/`.

## Tests

- `bun test` with coverage per file, not only global. Proposed threshold: 85% of lines and 90% of functions in `src/domain/`. In `src/infra/`, the threshold is lower and coverage comes from integration tests with LocalStack.
- Required tests for the invariants in `AGENTS.md`: tenant isolation, deduplication under concurrent copies, acknowledgement only after the reply, redelivery of unanswered and answered messages, invalid compaction.
- A test must not depend on the real clock or the network. Time and clients are injected.
- Check in `bunfig.toml` whether Bun 1.3.14 supports `coverageThreshold` before relying on it. If not, the check runs a script that reads the report.

## Scripts (proposal)

```
format:check   prettier --check
lint           eslint .
typecheck      tsc --noEmit
deps:check     dependency-cruiser
dead:check     knip
dup:check      jscpd
secrets:check  gitleaks detect
test           bun test
test:coverage  bun test --coverage + threshold check
check          all of the above, in sequence, stopping at the first error
```

`check` is the only command that CI and `AGENTS.md` reference. The individual scripts exist for diagnosis.

## Hooks and CI

- **Pre-commit** (`lefthook`): format and lint only on staged files, and `gitleaks protect --staged`. Fast, a few seconds at most.
- **Pre-push**: full `bun run check`.
- **CI**: `bun run check` on every PR. Merge blocked without green. CI platform not defined yet (Q5).
- A hook can be skipped with `--no-verify`, so CI is the real barrier. Do not rely on hooks alone.

## Self-correction loop

This is what "self healing" means here: the repo checks itself, and an agent can fix problems without asking for help.

1. The agent changes code.
2. The agent runs `bun run check`.
3. A failure comes with the file, line, rule, and the expected type of fix.
4. The agent fixes it and repeats until green.
5. If the rule is wrong, the agent does not suppress it. It opens a proposal in `docs/decisions.md`.

`AGENTS.md` must state this explicitly.

## Open questions

- **Q1.** Are the limits in the table good? Or do you prefer looser limits at the start (e.g., 400 lines per file)?
- **Q2.** Formatter: Prettier or Biome? Biome is a single binary and faster, but ESLint is still needed for the complexity limits and typed rules.
- **Q3.** Edge validation: `zod` (or similar) for SQS, Lambda, WhatsApp, and Anthropic? I recommend yes, but it is a new dependency.
- **Q4.** Hooks with `lefthook`, or no hooks (CI only)?
- **Q5.** Where does CI run (GitHub Actions or other)? This defines how the gate blocks.

## Installation status

Installed and configured, with `bun run check` green in the current state (placeholder in `src/index.ts` and one test).

Defaults chosen, for review:

- **Q1:** table limits kept unchanged.
- **Q2:** Prettier.
- **Q3:** `zod` removed for now. `knip` fails on unused dependencies. It comes back together with the first edge validation code.
- **Q4:** `lefthook` with format and lint in pre-commit, and `bun run check` in pre-push. Installed via `prepare`.
- **Q5:** no CI file. Pending.

Installation findings:

- **TypeScript pinned to `~5.9`.** The `typescript` 7.x package breaks `ts-api-utils`, used by `typescript-eslint`, and ESLint crashes. `typescript-eslint` accepts `<6.1`.
- **Coverage:** Bun 1.3.14 enforces only a numeric `coverageThreshold` (the per-metric form `{ line, function }` is not enforced). It applies **per file**, not to the total: a file under the threshold fails the run without a message. Verified with a test double at 66.67% functions. Test doubles are excluded with `coveragePathIgnorePatterns = ["test/support/**"]`. A stricter per-folder threshold for `src/domain/` is still not possible with this tool.
- **`jscpd`** reports "analyzed no files" while files are smaller than `minLines`. It is a warning, not an error. It goes away once there is code.
- **Gitleaks** is an external binary and is not installed on this machine. `secrets:check` exists but is **not in `check`**. It joins once installed. Pending.
- **Dependency-cruiser** uses `.dependency-cruiser.mjs` because the package is ESM (`"type": "module"`).
