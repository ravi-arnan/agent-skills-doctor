# agent-skills-doctor

[![npm version](https://img.shields.io/npm/v/agent-skills-doctor.svg)](https://www.npmjs.com/package/agent-skills-doctor)
[![license](https://img.shields.io/npm/l/agent-skills-doctor.svg)](LICENSE)
![zero dependencies](https://img.shields.io/badge/dependencies-0-brightgreen.svg)
![node >=20](https://img.shields.io/badge/node-%3E%3D20-blue.svg)

Zero-dependency health check, linter, and token auditor for AI coding agent skills.

Works across **Claude Code**, **Cursor**, **Codex**, **OpenCode**, **Windsurf**, **Gemini CLI**, **Antigravity**, **Hermes**, **OpenClaw**, **Goose**, **Junie**, **Kilo Code**, **Factory Droid**, **Pi**, **Cline**, **Command Code**, and 7 other agent harnesses.

```bash
npx agent-skills-doctor
```

Example output:

```text
skills-doctor

roots: 4 present, 26 absent
  ~/.claude/skills    42 skills  (38 dirs + 4 symlinks)
  ~/.cursor/skills    18 skills  (14 dirs + 4 symlinks)
  ~/.agents/skills    12 skills  (all dirs)
  ~/.codex/skills      8 skills  (4 dirs + 4 symlinks)

Skills catalog (claude-code)
  absent  .claude/skills
  42 skills  ~/.claude/skills
  loads 42 skills: ~3840 tokens metadata (1.9% of a 200k window) | ~91200 tokens full payload (~2171 avg/skill)

top 3 skills by catalog metadata token cost:
   1. architecture-review  ~ 245 metadata  |  ~ 3180 payload tokens (12720 chars)
   2. frontend-audit       ~ 198 metadata  |  ~ 2840 payload tokens (11360 chars)
   3. db-migrations        ~ 164 metadata  |  ~ 2110 payload tokens (8440 chars)

skills-doctor: 2 problem(s)
  missing: 1 referenced companion asset(s) not found on disk
      ~/.claude/skills/db-migrations: references "scripts/migrate.sh" (missing script or companion file)
  drift: 1 skill(s) have copies with different content
      frontend-audit (2 copies)
        [1] ~/.claude/skills (0fb2855c, 2026-11-29, newest)
        [1] ~/.cursor/skills (7ae2ce6d, 2026-10-01)
```

---

## Why this exists

Modern AI agent harnesses discover and load skills dynamically from user and project directories. As developers accumulate skills from various kits, several silent problems emerge:

1. **Silent Drops**: If a skill's frontmatter `name` does not match its folder name, or if the name violates agent naming constraints, harnesses silently skip it without warning. You assume the agent has the skill, but it does not.
2. **Context Window Bloat**: Every skill catalog entry injected into your agent's system prompt costs tokens on every single turn.
3. **Skill Drift**: Multiple tools often keep separate copies of the same skill. Edits made in one folder leave other agent environments running stale or conflicting versions.
4. **Dangling Symlinks**: Deleted or moved skill sources leave broken links that can cause runtime exceptions.

`agent-skills-doctor` performs a fast, read-only audit by default across all agent directories on your machine, reporting these silent failures and calculating the exact token footprint of your loaded skills catalog.

---

## Quickstart

Run directly without installing:

```bash
npx agent-skills-doctor
```

Or install globally (exposes both `skills-doctor` and `agent-skills-doctor`):

```bash
npm install -g agent-skills-doctor
skills-doctor
```

---

## Common Workflows

**1. Audit token bloat in Claude Code or Cursor (with a CI budget cap)**

```bash
npx agent-skills-doctor --harness claude-code --top 10 --budget 4000
```

**2. Deduplicate, link, or unlink skills safely across harnesses**

Preview changes safely first, deduplicate identical copies (`--safe` skips drifted copies, `--mode copy` avoids symlinks), link a skill to another harness, or unlink it:

```bash
npx agent-skills-doctor --sync --safe --dry-run
npx agent-skills-doctor --sync --prefer ~/.agents/skills --skill frontend-audit
npx agent-skills-doctor --sync --mode copy --skill frontend-audit
npx agent-skills-doctor link frontend-audit --to cursor
npx agent-skills-doctor unlink frontend-audit --from cursor
```

**3. Inspect, check, search, lock, or view a cross-harness matrix**

```bash
npx agent-skills-doctor check ./skills/my-skill ./skills/other-skill
npx agent-skills-doctor inspect frontend-audit
npx agent-skills-doctor diff frontend-audit
npx agent-skills-doctor search cloudflare
npx agent-skills-doctor matrix
npx agent-skills-doctor overlaps
npx agent-skills-doctor rules
npx agent-skills-doctor lock
npx agent-skills-doctor verify
```

**4. Adopt in CI with baseline ratchet mode and rule filtering**

```bash
npx agent-skills-doctor --strict --update-baseline
npx agent-skills-doctor --strict --baseline
npx agent-skills-doctor --rule pipe-to-shell --format md
```

**5. Scaffold a skill and auto-repair safe issues**

```bash
npx agent-skills-doctor init my-new-skill
npx agent-skills-doctor --fix
```

**6. Run strict security audit across installed skills**

```bash
npx agent-skills-doctor --security
```

---

## What it checks

- **Invalid Skills**: Flags skills skipped by harnesses due to invalid frontmatter, mismatched directory names, missing descriptions, invalid characters, or malformed optional `agentskills.io` fields (`compatibility` >500 chars, non-map `metadata`, invalid `license`/`allowed-tools`).
- **Missing Assets & Scripts**: Detects referenced companion scripts (e.g. `scripts/run.sh`) or relative markdown links pointing to files missing on disk.
- **Quality & Progressive Disclosure Lint**: Flags bloated `SKILL.md` files (>500 lines), short descriptions (<12 chars), orphaned companion files in `scripts/`/`references/`, shell scripts with shebangs missing `+x` permissions, Windows backslash paths (`windows-path`), deeply nested `references/` links (`nested-reference`), unknown non-portable frontmatter fields (`unknown-frontmatter-field`), and overlapping descriptions across skills (`trigger-overlap`) (`--strict` fails on warnings too; `--fix` repairs permissions).
- **Security & Risk Audit**: Scans `SKILL.md`, frontmatter, symlinks, and companion scripts for hidden/bidi Unicode control characters, prompt-override instructions, obfuscated `base64 | sh` execution, hardcoded secrets/API keys/private keys (`hardcoded-secret`), symlink escapes outside the skill directory (`symlink-escape`), reverse shells (`reverse-shell`), environment exfiltration (`env-exfil`), credential exfiltration, destructive system commands (`destructive-command`), staged temp-file execution (`download-and-exec`), direct reads of sensitive files (`sensitive-read`), XML/HTML tags in frontmatter (`xml-in-frontmatter`), unconstrained wildcard `allowed-tools` (`unconstrained-tools`), and `curl | sh` pipes (`--security` fails on warnings too).
- **Health Score & Grade**: Computes a deterministic 0-100 health score and A-F grade per audit, per `check`, per `inspect` copy, and in JSON/GitHub Action outputs.
- **Dangling Symlinks**: Finds symlinks pointing to non-existent targets.
- **Skill Drift**: Detects skills with identical names but different content (SHA-256 hash comparison across agent directories).
- **Shadowed Skills**: Identifies duplicate skills across project and global roots where higher-precedence roots override lower-precedence ones.
- **Token Footprint & Payload**: Measures both the catalog metadata token cost (injected every turn) and the full activation payload cost when skills are invoked, with per-harness breakdown and configurable `--window` sizes.

---

## Supported Harnesses

`agent-skills-doctor` automatically discovers skills across 23 agent harnesses:

| Harness | Global Path | Project Path |
|---|---|---|
| **Claude Code** | `~/.claude/skills` | `.claude/skills` |
| **Command Code** | `~/.commandcode/skills` | `.commandcode/skills` |
| **OpenCode** | `~/.config/opencode/skills` | `.config/opencode/skills` |
| **Cursor** | `~/.cursor/skills` | `.cursor/skills` |
| **Windsurf** | `~/.codeium/windsurf/skills`, `~/.windsurf/skills` | `.windsurf/skills` |
| **Cline** | `~/.cline/skills` | `.cline/skills` |
| **Antigravity** | `~/.gemini/config/skills` | - |
| **Gemini CLI** | `~/.gemini/skills` | `.gemini/skills` |
| **Codex** | `~/.codex/skills` | `.codex/skills` |
| **GitHub Copilot** | `~/.copilot/skills` | `.github/skills` |
| **Roo Code** | `~/.roo/skills` | `.roo/skills` |
| **Continue** | `~/.continue/skills` | `.continue/skills` |
| **Augment** | `~/.augment/skills` | `.augment/skills` |
| **Kiro** | `~/.kiro/skills` | `.kiro/skills` |
| **Qwen Code** | `~/.qwen/skills` | `.qwen/skills` |
| **Hermes** | `~/.hermes/skills` | `.hermes/skills` |
| **OpenClaw** | `~/.openclaw/skills` | `.openclaw/skills` |
| **Goose** | `~/.config/goose/skills` | `.goose/skills` |
| **Junie** | `~/.junie/skills` | `.junie/skills` |
| **Kilo Code** | `~/.kilocode/skills` | `.kilocode/skills` |
| **Factory Droid** | `~/.factory/skills` | `.factory/skills` |
| **Pi** | `~/.pi/agent/skills` | `.pi/skills` |
| **Shared Agents** | `~/.agents/skills` | `.agents/skills` |
| **Project Repo** | - | `skills/` |

---

## CLI Options

```text
usage: skills-doctor [options]
       skills-doctor check [path...] [options]
       skills-doctor inspect <skill> [options]
       skills-doctor diff <skill> [options]
       skills-doctor search [query] [options]
       skills-doctor list [query] [options]
       skills-doctor matrix [options]
       skills-doctor overlaps [options]
       skills-doctor rules [options]
       skills-doctor link <skill> --to <harness|dir> [options]
       skills-doctor unlink <skill> --from <harness|dir> [options]
       skills-doctor lock [--out <file>] [options]
       skills-doctor verify [--lock <file>] [options]
       skills-doctor init [name] [options]

Health check, linter, and token auditor for agent skills across every harness root.

Options:
  --fix                   repair safe issues (rename folders, remove broken links, chmod +x, windows paths)
  --sync                  replace duplicate/stale skill copies with symlinks (or copies with --mode copy)
  --mode <symlink|copy>   sync strategy for --sync (default: symlink)
  --safe                  with --sync, only sync identical copies (skip drifted copies)
  --prefer <root>         preferred source root for --sync or link (e.g. ~/.agents/skills or agents)
  --to <harness|dir>      target harness or directory for link subcommand
  --from <harness|dir>    target harness or directory for unlink subcommand
  --force                 overwrite existing target in link/init, or remove real dir in unlink
  --dry-run               preview --sync, link, or unlink changes without modifying files
  --harness <name>        audit catalog/budget for a specific harness (e.g. claude-code, cursor, all)
  --budget <n>            fail with exit code 1 if metadata exceeds token limit
  --window <n>            context window size for percentage display (default: 200000)
  --top <n>               display top N skills by token cost
  --by <metric>           metric to sort top skills by: catalog (default) or payload
  --max-lines <n>         line limit before bloat lint warning (default: 500)
  --overlap-threshold <n> description overlap threshold 0-1 (default: 0.5)
  --strict                fail with exit code 1 on quality lint warnings (or added skills in verify)
  --no-lint               skip quality lint checks
  --security              fail on security warnings (e.g. curl | sh) in addition to high-severity risks
  --no-security           skip security scan of skill files and scripts
  --format <fmt>          output format: text (default), json, md, github, or sarif
  --json                  machine-readable output (alias for --format json)
  --baseline [file]       ignore findings recorded in baseline JSON (default: .skills-doctor.baseline.json)
  --update-baseline       write current findings to baseline JSON and exit 0
  --out <file>            output path for lock subcommand (default: .skills-doctor.lock.json)
  --lock <file>           lockfile path for verify subcommand (default: .skills-doctor.lock.json)
  --project <dir>         directory to resolve project roots against (default: cwd)
  --no-global             skip user-level global roots
  --no-project            skip project-level roots
  --root <dir>            extra root to scan (repeatable)
  --skill <name>          only report/sync specific skill(s) (repeatable)
  --rule <rule>           only report specific security or lint rule(s) (repeatable)
  --ignore <name>         ignore all issues for a skill (repeatable)
  --ignore-rule <rule>    ignore a specific security or lint rule globally (repeatable)
  --config                with init, generate a starter .skills-doctor.json file
  -v, --version           show version number
  -h, --help              show this help text
```

### Configuration File (`.skills-doctor.json`)

You can persist project defaults in a `.skills-doctor.json` file at the project root (CLI flags always take precedence):

```json
{
  "harness": "claude-code",
  "budget": 4000,
  "window": 200000,
  "maxLines": 500,
  "noGlobal": true,
  "security": true,
  "strict": false,
  "format": "text",
  "ignore": ["intentional-override"],
  "ignoreRules": {
    "notion": ["pipe-to-shell"],
    "*": ["weak-description"]
  },
  "roots": ["custom/skills"]
}
```

### Exit Codes
- `0`: Clean tree, no problems found (`diff`/`inspect` target found).
- `1`: Problems detected (invalid skills, missing assets, broken symlinks, content drift, exceeded token budget, or `diff`/`inspect` target not found).
- `2`: Usage or configuration error.

---

## CI / GitHub Action Integration

You can use `agent-skills-doctor` directly as a GitHub Action in your workflows. By default (`format: github`), it emits inline PR annotations (`::error` / `::warning`), writes a Markdown summary table to `$GITHUB_STEP_SUMMARY`, and exposes step outputs (`problem-count`, `skills-count`, `metadata-tokens`, `payload-tokens`, `security-warnings`, `lint-warnings`, `health-score`, `health-grade`):

```yaml
# .github/workflows/skills-doctor.yml
name: Lint Skills
on: [push, pull_request]

jobs:
  lint:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: ravi-arnan/agent-skills-doctor@v1
        with:
          budget: 4000
          no-global: 'true'
          security: 'true'
```

Or run via `npx`:

```bash
npx agent-skills-doctor --no-global --budget 4000
```


---

## Design Principles

- **Zero Dependencies**: Built entirely with Node.js standard library (`node:fs`, `node:crypto`, `node:path`).
- **Safe by Default**: Strictly read-only unless `--fix` or `--sync` is explicitly passed.
- **Fast**: Audits thousands of skills across all directories in under 50 milliseconds.

---

## License

[MIT](LICENSE) © 2026 Ravi Arnan
