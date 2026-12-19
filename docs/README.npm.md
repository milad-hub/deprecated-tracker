# deprecated-tracker

Find deprecated code — and everywhere you still use it — in TypeScript and JavaScript projects, from the command line.

**See it before you install it:** [scan any public GitHub repository in your browser](https://milad-hub.github.io/deprecated-tracker/) — the same scanner, running in a page. The CLI adds your dependencies, the standard library, and an exit code CI can gate on.

Most "find deprecated code" tools grep for `@deprecated` and show you the declarations. This one uses the TypeScript type checker, so it also finds every **usage** of a deprecated symbol, including calls into deprecated APIs from your dependencies. That's the part you need when planning a migration: not "what is deprecated", but "where am I still using it".

```bash
npm install --save-dev deprecated-tracker
```

No peer dependencies to install — the TypeScript compiler ships inside the bundle.

## The ratchet

Failing a build on *any* deprecated code is useless once a codebase already has hundreds. This records today's count as a **baseline** and fails only when the number **rises**, so debt becomes something a team ratchets down instead of a wall it can never clear.

```bash
npx deprecated-tracker --update-baseline   # commit .deprecated-tracker-baseline.json
npx deprecated-tracker .                   # exits 1 only if the count went up
```

A first run with no baseline **passes** and tells you to record one. When the count falls it passes and prints how stale the baseline has become.

## Gate a commit

Works with every popular Git hooks manager. It scans only the staged files and, by default, reports only the lines that commit actually wrote — so touching a legacy file is free, and adding a deprecated call to it is not.

```json
// .lintstagedrc — lint-staged appends the staged paths
{ "src/**/*.{ts,tsx,js,jsx,mts,cts,mjs,cjs,svelte}": "deprecated-tracker --files" }
```

```sh
# simple-git-hooks, a bare .husky/pre-commit, or .git/hooks/pre-commit —
# managers that pass no paths, so the CLI asks git itself
npx deprecated-tracker --staged
```

Recipes for husky, lefthook and the `pre-commit` framework (which has a `.pre-commit-hooks.yaml` manifest here) are in the [full CLI reference](https://github.com/milad-hub/deprecated-tracker/blob/main/docs/CLI.md).

## For AI coding agents

Register it once and Claude Code or Codex can call the scanner by name:

```bash
# Just you, every project you open
npx deprecated-tracker mcp install --agent claude-code --scope user
npx deprecated-tracker mcp install --agent codex --scope user

# The whole team, committed with the repo — run it from inside the repo
npx deprecated-tracker mcp install --agent claude-code --scope project
npx deprecated-tracker mcp install --agent codex --scope project

npx deprecated-tracker mcp install --agent all --scope project   # both at once
npx deprecated-tracker mcp uninstall --agent all --scope user    # same flags to undo
```

That exposes three tools — `scan_project`, `scan_changes` and `scan_files` — with schemas the agent can read, structured results, and no shell-approval prompt per call.

`--scope user` registers it for every project you open. `--scope project` is the default and registers it for **the directory you run the command in**, which is meant to be committed so a teammate has it after a clone — so run that one from inside the repo, not from your home folder, or you register a "project" no agent will ever open. The CLI prints which scope it used and where the entry went, and warns when a project install is happening outside a git repository. Where each lands:

| Agent | `--scope project` | `--scope user` |
|---|---|---|
| `claude-code` | `.mcp.json` at the repo root | `mcpServers` in `~/.claude.json` |
| `codex` | `.codex/config.toml` in the repo | `~/.codex/config.toml` |

The agent's own CLI (`claude mcp add`, `codex mcp add`) is used when it is on PATH; otherwise the config file is merged, never replaced. Then **restart the agent** — and with project scope, Claude Code asks you to approve the server the first time it sees it (`/mcp` if you miss the prompt). `mcp uninstall` removes only the scope you name.

No install needed either way: point `--files` at what the agent just wrote and read the JSON off stdout. Unstaged edits are covered, since a file with no staged hunks is read as entirely changed.

```bash
npx deprecated-tracker --files src/a.ts src/b.ts --format json
```

```json
{
  "passed": false,
  "total": 1,
  "summary": { "documented": 1, "bare": 0, "unused": 0 },
  "items": [
    { "name": "oldApi", "kind": "usage", "file": "src/a.ts",
      "line": 12, "character": 10, "reason": "Use newApi instead",
      "declaration": { "name": "oldApi", "file": "src/api.ts", "line": 4 } }
  ]
}
```

`items[].reason` carries the `@deprecated` text — usually the replacement instruction, and the field to act on. `declaration` is present on a usage and points at the symbol it reaches, so a call site can be traced without a second scan.

`summary` counts **declarations**, not items, so it does not add up to `total`: *documented* has a reason and is still called, *bare* is deprecated with no explanation, *unused* is called nowhere and is the cheapest thing to delete. The `text` report prints the same three counts under the headline.

## Options

| Option | Effect |
|---|---|
| `--files <file...>` | Scan only these files; everything after is a path |
| `--staged` | Ask git for the staged files, for hook managers that pass none |
| `--changed` | Everything uncommitted: staged, unstaged and untracked |
| `--whole-files` | With `--files` / `--staged`, scan each whole file and ratchet it per-file instead of reporting only changed lines |
| `--root <dir>` | Project root, so paths can follow `--files` |
| `--baseline <file>` | Baseline location (default `.deprecated-tracker-baseline.json`) |
| `--update-baseline` | Record the current counts and exit 0 |
| `--max-new <n>` | Allow a deliberate increase of `n` |
| `--fail-on-any` | Ignore the baseline; fail if anything is found |
| `--format text\|json\|sarif\|markdown\|shields` | Report shape (default `text`); `shields` writes a shields.io endpoint document for a README badge |
| `--output <file>` | Write the report to a file instead of stdout |
| `--annotate github\|azure` | Emit inline CI annotations for files that rose |
| `--quiet`, `--help`, `--version` | — |

Exit codes: **0** at or below the baseline · **1** above it · **2** bad usage or unreadable baseline · **3** the scan failed. `1` is a verdict, not a crash.

## On GitHub, one step

```yaml
- uses: actions/checkout@v5
- uses: milad-hub/deprecated-tracker@v3.0.0
```

The composite action installs this package, ratchets against the baseline,
annotates the pull request, writes a job summary and uploads SARIF to code
scanning. It needs `security-events: write` for the upload, and on a fork's
pull request it skips that upload rather than failing. Inputs and outputs:
[docs/CLI.md](https://github.com/milad-hub/deprecated-tracker/blob/main/docs/CLI.md#github-actions).

## Requirements

Node 18+, and a `tsconfig.json` or `jsconfig.json` somewhere in the project — or just a `package.json`, in which case the JavaScript is scanned with a built-in config. Scans `.ts`, `.tsx`, `.js`, `.jsx`, `.mts`, `.cts`, `.mjs` and `.cjs`.

Configuration comes from `.deprecatedtrackerrc` or a `deprecatedTracker` key in `package.json` — suppressed packages, include/exclude globs, severity. See the [full reference](https://github.com/milad-hub/deprecated-tracker/blob/main/docs/CLI.md).

## Configuration

`.deprecatedtrackerrc`, or a `deprecatedTracker` key in `package.json`:

```json
{
  "suppressPackages": ["my-internal-lib"],
  "excludePatterns": ["**/*.spec.ts"],
  "customTags": [{ "tag": "@legacy", "description": "Kept for compatibility" }],
  "ignoreMethods": ["^internal_"]
}
```

- **`customTags`** tracks tags beyond `@deprecated`. Reserved JSDoc tags are refused.
- **`ignoreMethods`** takes regex sources, matched against the bare method name in every file.
- **`scanTemplates`** set to `true` also scans the `<script>` blocks of `.svelte` files — SvelteKit's deprecated `$app/stores` imports, for example. Off by default because it can only add findings.
- **`excludePatterns`** is how you ignore whole files.
- **`suppressPackages`** lists npm packages whose deprecated APIs are not reported. Empty by default, so every dependency is reported. `trustedPackages` is the older name; both are read and merged.

A rejected key warns on stderr and the run continues — a typo should not fail a commit, but it should not be silent either. An unknown key is named too, so `trustedPackage` cannot read as applied while doing nothing.

### In CI, the rules should not come from the tree

A scanned repository writes its own `.deprecatedtrackerrc`, so on a fork's pull request the code
under test supplies the rules that judge it — and `{"excludePatterns": ["**/*"]}` passes cleanly.

```bash
deprecated-tracker . --config ci/rules.json   # rules from a file outside the scanned tree
deprecated-tracker . --no-project-config      # ignore the project's config entirely
```

Every report names the config it read, its exclude-pattern count, its suppressed-package count, and
what the suppression actually removed.

## Optionally, a VS Code extension

The same scanner with an interactive results table, a statistics dashboard, editor squiggles and scan history: [Deprecated Tracker on the Marketplace](https://marketplace.visualstudio.com/items?itemName=milad445.deprecated-tracker). It is not required — this package is complete on its own — and the two are configured separately: tags and ignore rules set in the editor live in VS Code workspace storage, which nothing headless can read.

## License

MIT
