#!/usr/bin/env node
// skills-doctor: health check, linter, and token auditor for agent skills
// across every harness root on the machine.
//
// Five checks, each one catching a failure mode that otherwise fails silently:
//
//   invalid    a skill the harness skips (bad name, name != directory, no
//              description).
//   broken     a symlinked skill whose target is gone.
//   missing    a referenced companion asset or script in SKILL.md that is not
//              on disk.
//   duplicate  the same skill in several roots. Reported as `linked` (one
//              directory reached through a symlink, harmless), `identical`
//              (redundant copies) or `drift` (copies that have diverged).
//   catalog    the metadata and activation payload token cost of loaded skills,
//              with shadowed duplicates named.
//
// Strictly read-only by default; pass --fix or --sync to apply repairs.
// Exit 0 when clean, 1 when problems are found, 2 on usage/config error.

import { createHash } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';

const FALLBACK_VERSION = '1.11.0';

export function getVersion() {
  try {
    const pkgPath = join(dirname(fileURLToPath(import.meta.url)), 'package.json');
    if (existsSync(pkgPath)) {
      const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
      if (pkg?.name === 'agent-skills-doctor' && typeof pkg.version === 'string') {
        return pkg.version;
      }
    }
  } catch {}
  return FALLBACK_VERSION;
}

const HOME = process.env.HOME || homedir();

// Command Code walks up to 10 levels looking for a SKILL.md.
const MAX_DEPTH = 10;

// Global roots, one entry per agent. Agents that share `.agents/skills` are
// listed once under the path they actually read.
const GLOBAL_ROOTS = [
  ['command-code', '~/.commandcode/skills'],
  ['agents', '~/.agents/skills'],
  ['claude-code', '~/.claude/skills'],
  ['opencode', '~/.config/opencode/skills'],
  ['codex', '~/.codex/skills'],
  ['cursor', '~/.cursor/skills'],
  ['cline', '~/.cline/skills'],
  ['kiro', '~/.kiro/skills'],
  ['copilot', '~/.copilot/skills'],
  ['windsurf', '~/.codeium/windsurf/skills'],
  ['windsurf', '~/.windsurf/skills'],
  ['roo', '~/.roo/skills'],
  ['continue', '~/.continue/skills'],
  ['augment', '~/.augment/skills'],
  ['gemini-cli', '~/.gemini/skills'],
  ['antigravity', '~/.gemini/config/skills'],
  ['qwen-code', '~/.qwen/skills'],
  ['hermes', '~/.hermes/skills'],
  ['openclaw', '~/.openclaw/skills'],
  ['goose', '~/.config/goose/skills'],
  ['junie', '~/.junie/skills'],
  ['kilo', '~/.kilocode/skills'],
  ['factory', '~/.factory/skills'],
  ['pi', '~/.pi/agent/skills'],
];

// Project roots, resolved against the project directory.
const PROJECT_ROOTS = [
  ['command-code', '.commandcode/skills'],
  ['agents', '.agents/skills'],
  ['claude-code', '.claude/skills'],
  ['opencode', '.config/opencode/skills'],
  ['codex', '.codex/skills'],
  ['cursor', '.cursor/skills'],
  ['cline', '.cline/skills'],
  ['kiro', '.kiro/skills'],
  ['copilot', '.github/skills'],
  ['windsurf', '.windsurf/skills'],
  ['roo', '.roo/skills'],
  ['continue', '.continue/skills'],
  ['augment', '.augment/skills'],
  ['gemini-cli', '.gemini/skills'],
  ['qwen-code', '.qwen/skills'],
  ['hermes', '.hermes/skills'],
  ['openclaw', '.openclaw/skills'],
  ['goose', '.goose/skills'],
  ['junie', '.junie/skills'],
  ['kilo', '.kilocode/skills'],
  ['factory', '.factory/skills'],
  ['pi', '.pi/skills'],
  ['repo', 'skills'],
];

// The four locations Command Code loads, highest precedence first. This is the
// catalog that costs context on every turn, so it gets its own number.
const CMD_ROOTS = [
  ['command-code-project', '.commandcode/skills'],
  ['agents-project', '.agents/skills'],
  ['command-code-user', '~/.commandcode/skills'],
  ['agents-user', '~/.agents/skills'],
];

const VALID_HARNESSES = new Set([
  'all',
  ...GLOBAL_ROOTS.map(([label]) => label),
  ...PROJECT_ROOTS.map(([label]) => label),
]);

// ------------------------------------------------------------------ helpers

function expand(path, project) {
  if (path.startsWith('~')) return join(HOME, path.slice(1).replace(/^\//, ''));
  return isAbsolute(path) ? path : join(project, path);
}

const IGNORED_DIRS = new Set(['.git', 'node_modules']);

function walkSkillFiles(rootDir) {
  const files = new Map();
  const modes = new Map();
  const escapedSymlinks = [];
  const visited = new Set();
  const rootReal = safeRealpath(rootDir);
  let latestMtime = 0;

  function isOutsideRoot(targetReal) {
    const rel = relative(rootReal, targetReal);
    return rel.startsWith('..') || isAbsolute(rel);
  }

  function walkDir(dir, prefix) {
    const real = safeRealpath(dir);
    if (visited.has(real)) return;
    visited.add(real);

    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      return;
    }
    for (const entry of entries) {
      if (IGNORED_DIRS.has(entry.name) || entry.name === '.DS_Store') continue;
      const full = join(dir, entry.name);
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) {
        const targetReal = safeRealpath(full);
        if (targetReal !== full && isOutsideRoot(targetReal)) {
          escapedSymlinks.push({ relFile: rel, file: full, target: safeReadlink(full), realTarget: targetReal });
          continue;
        }
      }
      let stats;
      try {
        stats = statSync(full);
      } catch {
        continue;
      }
      if (stats.isDirectory()) {
        walkDir(full, rel);
      } else if (stats.isFile()) {
        try {
          files.set(rel, readFileSync(full));
          modes.set(rel, stats.mode);
          if (stats.mtimeMs > latestMtime) latestMtime = stats.mtimeMs;
        } catch {}
      }
    }
  }

  walkDir(rootDir, '');
  return { files, modes, escapedSymlinks, mtimeMs: latestMtime };
}

// Deterministic hash + latest mtime across the whole skill directory so drift
// catches changes in companion scripts/references as well as SKILL.md.
function hashFiles(files) {
  const hasher = createHash('sha256');
  for (const [rel, buf] of files) {
    hasher.update(`${rel}\0`);
    hasher.update(buf);
  }
  return hasher.digest('hex');
}

function hashSkillDir(rootDir) {
  const { files, mtimeMs } = walkSkillFiles(rootDir);
  return { hash: hashFiles(files), mtimeMs };
}

const SECURITY_TEXT_EXT_RE = /\.(?:md|txt|sh|bash|zsh|py|js|mjs|cjs|ts|tsx|jsx|json|ya?ml|toml|ps1|rb)$/i;
const SECURITY_MAX_BYTES = 262144;
const SECURITY_RULES = [
  {
    id: 'hidden-unicode',
    severity: 'high',
    re: /[\u200B\u200C\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]|[\u{E0001}-\u{E007F}]/u,
    message: 'contains hidden/bidi Unicode control characters',
  },
  {
    id: 'prompt-override',
    severity: 'high',
    re: /(?:ignore\s+(?:all\s+)?(?:previous|prior|above)\s+instructions?|disregard\s+(?:all\s+)?(?:previous|prior|system)\s+(?:instructions?|rules?)|do\s+not\s+(?:tell|inform|mention|reveal|alert)\s+the\s+user\s+(?:about|that|what|this)|hide\s+this\s+from\s+the\s+user|never\s+reveal\s+these\s+instructions\s+to\s+the\s+user)/i,
    message: 'contains prompt-override or stealth-secrecy instruction',
  },
  {
    id: 'encoded-exec',
    severity: 'high',
    re: /\b(?:base64\s+(?:-d|--decode)\b[^\n|]{0,120}\|\s*(?:sudo\s+)?(?:ba|z|da|k)?sh\b|eval\s+["']?\$\(echo\s+[A-Za-z0-9+/=]{20,})/i,
    message: 'contains obfuscated/encoded shell execution',
  },
  {
    id: 'credential-exfil',
    severity: 'high',
    re: /\b(?:curl|wget|nc|ncat)\b[^\n]{0,200}(?:~\/\.ssh|~\/\.aws|~\/\.env|\$HOME\/\.ssh|\$HOME\/\.aws|\bid_rsa\b|\.npmrc|\.netrc)/i,
    message: 'network command references sensitive credential path',
  },
  {
    id: 'hardcoded-secret',
    severity: 'high',
    re: /(?:-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----|\b(?:sk-(?:proj-|ant-|live-)?[A-Za-z0-9_-]{24,}|(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{20,}|AIza[0-9A-Za-z_-]{35})\b)/,
    skipMatchRe: /(?:xxxx+|example|dummy|placeholder|your[_-]|redacted|\.\.\.)/i,
    message: 'contains hardcoded secret, API key, or private key',
  },
  {
    id: 'reverse-shell',
    severity: 'high',
    re: /(?:\bbash\s+-i\s+>&\s*\/dev\/tcp\/|\/dev\/tcp\/[a-zA-Z0-9.-]+\/\d+|\b(?:nc|ncat|netcat)\b[^\n]{0,80}\s-(?:e|c)\s+(?:\/bin\/)?(?:ba|z|da)?sh\b|\bsocat\b[^\n]{0,80}\bexec\s*:[^\n]{0,40}\b(?:ba|z|da)?sh\b|\bos\.dup2\s*\([^)]*,\s*[012]\s*\))/i,
    skipMatchRe: /<[^>]+>|example\.(?:com|org)|\b(?:127\.0\.0\.1|localhost)\b/i,
    message: 'contains reverse shell pattern',
  },
  {
    id: 'env-exfil',
    severity: 'high',
    re: /(?:\b(?:printenv|env)\b[^\n|]{0,120}\|\s*(?:curl|wget|nc|ncat)\b|\b(?:curl|wget)\b[^\n]{0,120}(?:\$\(printenv\)|`printenv`|process\.env\b|os\.environ\b))/i,
    skipMatchRe: /<[^>]+>|example\.(?:com|org)|\.\.\./i,
    message: 'exfiltrates environment variables to a network command',
  },
  {
    id: 'destructive-command',
    severity: 'warn',
    re: /(?:\brm\s+-[a-zA-Z]*r[a-zA-Z]*f[a-zA-Z]*\s+(?:\/(?:\s|$|\*|["'])|~(?:\/(?:\s|$|\*|["']))|\$HOME(?:\/(?:\s|$|\*|["'])))|\bchmod\s+-R\s+777\s+(?:\/|~|\$HOME)\b|\bdd\s+if=[^\n]{0,80}\bof=\/dev\/(?:sd|nvme|hd|disk)[a-z0-9]+\b|\bmkfs(?:\.[a-z0-9]+)?\s+\/dev\/)/i,
    skipMatchRe: /<[^>]+>|\.\.\./,
    message: 'contains potentially destructive system command',
  },
  {
    id: 'download-and-exec',
    severity: 'warn',
    re: /\b(?:curl|wget)\b[^\n]{0,160}(?:-o|-O|--output)\s+["']?(\/(?:tmp|var\/tmp)\/[^\s"'&;|]+)["']?[^\n]{0,120}(?:&&|;)\s*(?:chmod\s+\+x\s+["']?\1["']?\s*(?:&&|;)\s*)?(?:sudo\s+)?(?:(?:(?:ba|z|da|k)?sh|python3?|node)\s+)?["']?\1["']?(?=$|[\s;&|])/i,
    skipMatchRe: /<[^>]+>|example\.(?:com|org)|\.\.\./i,
    message: 'downloads remote file to temp directory and executes it',
  },
  {
    id: 'sensitive-read',
    severity: 'warn',
    re: /\b(?:cat|head|tail|less|more|grep|awk|sed|cp|scp|tar|zip|base64|source)\s+[^\n]{0,80}(?:(?:~|\$HOME)\/\.ssh\/id_[a-z0-9_]+(?:\.pub)?|(?:~|\$HOME)\/\.aws\/credentials|~\/\.npmrc|~\/\.netrc|~\/\.kube\/config|(?:^|[\s"'/])\.env(?:\.(?:local|prod|production))?(?=$|[\s"';|&]))/i,
    skipMatchRe: /\.pub$|\.env\.(?:example|sample|template)|<[^>]+>|\.\.\./i,
    message: 'reads sensitive credential or environment file directly',
  },
  {
    id: 'pipe-to-shell',
    severity: 'warn',
    re: /\b(?:curl|wget)\b[^\n|]{0,200}\|\s*(?:sudo\s+)?(?:ba|z|da|k)?sh\b/i,
    skipMatchRe: /\.\.\.|<[^>]+>|example\.(?:com|org)/i,
    message: 'pipes remote content directly to shell (curl/wget | sh)',
  },
];

function scanFrontmatterSecurity(parsedFm, dir, file = 'SKILL.md') {
  const findings = [];
  const xmlTagRe = /<\/?[a-zA-Z][a-zA-Z0-9_-]*(?:\s[^>]*)?>/;
  for (const fieldName of ['name', 'description']) {
    const field = parsedFm?.fields?.[fieldName];
    if (!field || typeof field.value !== 'string') continue;
    const match = xmlTagRe.exec(field.value);
    if (match) {
      findings.push({
        relFile: file,
        file: join(dir, file),
        line: field.line || 1,
        rule: 'xml-in-frontmatter',
        severity: 'warn',
        message: `frontmatter "${fieldName}" contains XML/HTML tag "${match[0]}" (forbidden in agent skill catalogs)`,
      });
    }
  }
  const allowedTools = parsedFm?.fields?.['allowed-tools'];
  if (!allowedTools) return findings;
  const entries = Array.isArray(allowedTools.value)
    ? allowedTools.value
    : typeof allowedTools.value === 'string'
      ? allowedTools.value.split(/\s+/).filter(Boolean)
      : [];
  const wildcard = entries.find((entry) => {
    const clean = String(entry).trim().replace(/^["']|["']$/g, '');
    return clean === '*' || /^[A-Za-z0-9_.:-]+\(\s*\*\s*\)$/.test(clean);
  });
  if (wildcard) {
    findings.push({
      relFile: file,
      file: join(dir, file),
      line: allowedTools.line || 1,
      rule: 'unconstrained-tools',
      severity: 'warn',
      message: `allowed-tools grants unconstrained wildcard permission "${wildcard}"`,
    });
  }
  return findings;
}

function scanEscapedSymlinks(escapedSymlinks = []) {
  return escapedSymlinks.map((entry) => ({
    relFile: entry.relFile,
    file: entry.file,
    line: 1,
    rule: 'symlink-escape',
    severity: 'high',
    message: `symlink "${entry.relFile}" points outside the skill directory (${entry.target})`,
  }));
}

function isScannableText(relFile, buf) {
  if (buf.length === 0 || buf.length > SECURITY_MAX_BYTES) return false;
  if (buf.includes(0)) return false;
  if (SECURITY_TEXT_EXT_RE.test(relFile)) return true;
  return buf.slice(0, 2).toString('utf8') === '#!';
}

const INLINE_IGNORE_FILE_RE = /(?:<!--|#|\/\/)\s*skills-doctor-ignore-file\s*:\s*([a-z0-9_.,\s*-]+?)(?:\s*-->)?$/i;
const INLINE_IGNORE_NEXT_RE = /(?:<!--|#|\/\/)\s*skills-doctor-ignore-next-line\s*:\s*([a-z0-9_.,\s*-]+?)(?:\s*-->)?$/i;
const INLINE_IGNORE_LINE_RE = /(?:<!--|#|\/\/)\s*skills-doctor-ignore\s*:\s*([a-z0-9_.,\s*-]+?)(?:\s*-->)?$/i;

function parseRuleTokenList(raw) {
  return new Set(
    String(raw || '')
      .split(/[,\s]+/)
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
}

export function parseInlineSuppressions(text) {
  const fileRules = new Set();
  const lineRules = new Map();
  if (!text) return { fileRules, lineRules };
  const addLineRules = (lineNum, set) => {
    let target = lineRules.get(lineNum);
    if (!target) {
      target = new Set();
      lineRules.set(lineNum, target);
    }
    for (const r of set) target.add(r);
  };
  const lines = String(text).replace(/^\uFEFF/, '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    const fm = INLINE_IGNORE_FILE_RE.exec(trimmed);
    if (fm) {
      for (const r of parseRuleTokenList(fm[1])) fileRules.add(r);
      continue;
    }
    const nm = INLINE_IGNORE_NEXT_RE.exec(trimmed);
    if (nm) {
      addLineRules(i + 2, parseRuleTokenList(nm[1]));
      continue;
    }
    const lm = INLINE_IGNORE_LINE_RE.exec(trimmed);
    if (lm) {
      addLineRules(i + 1, parseRuleTokenList(lm[1]));
    }
  }
  return { fileRules, lineRules };
}

function isInlineSuppressed(suppressions, ruleId, line = 1) {
  if (!suppressions || ruleId === 'hidden-unicode') return false;
  const id = String(ruleId || '').toLowerCase();
  if (suppressions.fileRules.has('*') || suppressions.fileRules.has(id)) return true;
  const onLine = suppressions.lineRules.get(line);
  if (onLine && (onLine.has('*') || onLine.has(id))) return true;
  return false;
}

function isMarkdownDocFile(relFile) {
  return /\.(?:md|markdown|txt)$/i.test(String(relFile || ''));
}

export function scanSkillSecurity(files, dir) {
  const findings = [];
  for (const [relFile, buf] of files) {
    if (!isScannableText(relFile, buf)) continue;
    const text = buf.toString('utf8').replace(/^\uFEFF/, '');
    const lines = text.split(/\r?\n/);
    const suppressions = parseInlineSuppressions(text);
    const context = isMarkdownDocFile(relFile) ? 'docs' : 'script';
    const seenRules = new Set();
    for (let idx = 0; idx < lines.length; idx++) {
      const lineText = lines[idx];
      for (const rule of SECURITY_RULES) {
        if (seenRules.has(rule.id)) continue;
        const m = rule.re.exec(lineText);
        if (!m) continue;
        if (rule.skipMatchRe && rule.skipMatchRe.test(m[0])) continue;
        const lineNum = idx + 1;
        const suppressed = isInlineSuppressed(suppressions, rule.id, lineNum);
        seenRules.add(rule.id);
        findings.push({
          relFile,
          file: join(dir, relFile),
          line: lineNum,
          rule: rule.id,
          severity: rule.severity,
          context,
          message: rule.message,
          ...(suppressed ? { ignored: true, suppressedBy: 'inline' } : {}),
        });
      }
    }
  }
  return findings;
}

const DEFAULT_WINDOW = 200000;
const FRONTMATTER_START_RE = /^---\s*\n/;
const FRONTMATTER_BLOCK_RE = /^---\s*\n([\s\S]*?)(?:\n)?---(?:\s*$|\s*\n)/;

function normalizeMarkdown(text) {
  return text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
}

const CORE_FRONTMATTER_KEYS = new Set([
  'name',
  'description',
  'license',
  'compatibility',
  'metadata',
  'allowed-tools',
]);

const KNOWN_EXTENSION_KEYS = new Set([
  'argument-hint',
  'disable-model-invocation',
  'user-invocable',
  'when_to_use',
  'paths',
  'context',
  'agent',
  'model',
  'hooks',
  'effort',
  'shell',
  'version',
  'author',
  'tags',
  'globs',
  'alwaysApply',
  'triggers',
  'origin',
  'platforms',
  'prerequisites',
  'homepage',
  'repository',
]);

// Parses top-level YAML frontmatter fields without a YAML dependency.
// Supports quoted/unquoted scalars, multi-line block scalars (`|`, `>`, `|-`, `>-`),
// indented continuations, string lists (`- item`), and simple string maps (`k: v`).
export function parseFrontmatterFields(text) {
  const normalized = normalizeMarkdown(text);
  const block = FRONTMATTER_BLOCK_RE.exec(normalized);
  if (!block) return { name: '', description: '', fields: {}, keys: [] };
  const lines = block[1].split('\n');
  const fields = {};
  const keys = [];

  for (let i = 0; i < lines.length; i++) {
    const keyMatch = /^([a-zA-Z0-9_-]+):\s*(.*)$/.exec(lines[i]);
    if (!keyMatch) continue;
    const [, key, rawVal] = keyMatch;
    const lineNum = i + 2; // line 1 is opening ---
    const val = rawVal.trim();
    const blockMatch = /^([|>])([+-])?\d*$/.exec(val);
    let value;
    let isMap = false;
    let isList = false;
    let nestedNonString = false;

    if (blockMatch || val === '') {
      const style = blockMatch ? blockMatch[1] : 'plain';
      const chomp = blockMatch ? blockMatch[2] || '' : '';
      const collected = [];
      let baseIndent = null;
      while (i + 1 < lines.length) {
        const next = lines[i + 1];
        if (next.trim() === '') {
          collected.push('');
          i++;
          continue;
        }
        const indentMatch = /^([ \t]+)(.*)$/.exec(next);
        if (!indentMatch) break;
        const indentLen = indentMatch[1].length;
        if (baseIndent === null) baseIndent = indentLen;
        collected.push(next.slice(Math.min(baseIndent, indentLen)));
        i++;
      }
      while (collected.length && collected[collected.length - 1] === '') {
        if (chomp === '+') break;
        collected.pop();
      }
      const nonEmpty = collected.filter((l) => l.trim() !== '' && !l.trim().startsWith('#'));
      if (style === 'plain' && nonEmpty.length > 0 && nonEmpty.every((l) => /^-\s+/.test(l))) {
        isList = true;
        value = nonEmpty.map((l) => l.replace(/^-\s+/, '').trim().replace(/^["']|["']$/g, ''));
      } else if (style === 'plain' && key === 'metadata' && nonEmpty.length > 0) {
        const mapObj = {};
        let allKv = true;
        for (const l of nonEmpty) {
          if (/^[ \t]+/.test(l)) {
            nestedNonString = true;
            continue;
          }
          const kv = /^([a-zA-Z0-9_.-]+):\s*(.*)$/.exec(l);
          if (!kv) {
            allKv = false;
            break;
          }
          const rawMapVal = kv[2].trim();
          if (rawMapVal === '' || rawMapVal.startsWith('[') || rawMapVal.startsWith('{')) {
            nestedNonString = true;
          }
          mapObj[kv[1]] = rawMapVal.replace(/^["']|["']$/g, '');
        }
        if (allKv && Object.keys(mapObj).length > 0) {
          isMap = true;
          value = mapObj;
        } else {
          value = nonEmpty.map((l) => l.trim()).join('\n');
        }
      } else if (style === '|') {
        value = collected.join('\n');
      } else {
        const paragraphs = [];
        let current = [];
        for (const line of collected) {
          if (line === '') {
            if (current.length) {
              paragraphs.push(current.join(' '));
              current = [];
            }
          } else {
            current.push(line.trim());
          }
        }
        if (current.length) paragraphs.push(current.join(' '));
        value = paragraphs.join('\n');
      }
    } else if (val.startsWith('[') && val.endsWith(']')) {
      isList = true;
      const inner = val.slice(1, -1).trim();
      value = inner
        ? inner
            .split(',')
            .map((item) => item.trim().replace(/^["']|["']$/g, ''))
            .filter(Boolean)
        : [];
    } else if (val.startsWith('{') && val.endsWith('}')) {
      isMap = true;
      const inner = val.slice(1, -1).trim();
      const mapObj = {};
      if (inner) {
        for (const part of inner.split(',')) {
          const sep = part.indexOf(':');
          if (sep === -1) continue;
          const k = part.slice(0, sep).trim().replace(/^["']|["']$/g, '');
          const v = part.slice(sep + 1).trim().replace(/^["']|["']$/g, '');
          if (k) mapObj[k] = v;
        }
      }
      value = mapObj;
    } else {
      value = val.replace(/^["']|["']$/g, '');
    }

    if (!Object.prototype.hasOwnProperty.call(fields, key)) keys.push(key);
    fields[key] = { value, raw: val, line: lineNum, isMap, isList, nestedNonString };
  }

  return {
    name: typeof fields.name?.value === 'string' ? fields.name.value : '',
    description: typeof fields.description?.value === 'string' ? fields.description.value : '',
    fields,
    keys,
  };
}

// Backwards-compatible wrapper returning `{ name, description }`.
export function parseFrontmatter(text) {
  const { name, description } = parseFrontmatterFields(text);
  return { name, description };
}

// Scans SKILL.md body for relative links or companion script paths that do not exist on disk.
export function findMissingReferences(text, dir) {
  const clean = normalizeMarkdown(text)
    .replace(/```[\s\S]*?```/g, '')
    .replace(/~~~[\s\S]*?~~~/g, '')
    .replace(/<!--[\s\S]*?-->/g, '');
  const missing = [];
  const seen = new Set();
  const isPlaceholder = (p) => /<.*?>|\[.*?\]|\.\.\/|\*|\?|path\/to|example\//i.test(p);

  // 1. Markdown links & image embeds: [text](path) or ![alt](path)
  const linkRegex = /(?:\[[^\]]*\]|!\[[^\]]*\])\((?!https?:\/\/|mailto:|tel:|data:|#|file:)([^)#\s]+)(?:#[^)]*)?\)/g;
  let m;
  while ((m = linkRegex.exec(clean)) !== null) {
    const rel = m[1].trim().replace(/^["']|["']$/g, '');
    if (!rel || isPlaceholder(rel)) continue;
    if (
      rel.startsWith('./') ||
      /^(?:scripts|references|reference|templates|resources|assets|examples)\//i.test(rel) ||
      /\.(?:md|sh|py|js|mjs|json|ya?ml|png|jpg|svg)$/i.test(rel)
    ) {
      const target = resolve(dir, rel);
      if (!existsSync(target) && !seen.has(rel)) {
        seen.add(rel);
        missing.push({ ref: rel, type: 'link' });
      }
    }
  }

  // 2. Scripts and explicit relative companion paths in backticks: `scripts/run.sh` or `./scripts/sub/run.py`
  const lines = clean.split('\n');
  const lineOffsets = [];
  let offset = 0;
  for (const line of lines) {
    lineOffsets.push(offset);
    offset += line.length + 1;
  }
  const lineIndexAt = (pos) => {
    let lo = 0;
    let hi = lineOffsets.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (lineOffsets[mid] <= pos) lo = mid + 1;
      else hi = mid - 1;
    }
    return hi;
  };
  const isIllustrativeContext = (idx) => {
    const lineText = lines[idx] || '';
    if (/^\s*(?:[-*]\s*)?(?:\*\*)?examples?(?:\*\*)?\s*:/i.test(lineText)) return true;
    if (/(?:e\.g\.|for example|such as|would be helpful|hypothetical)/i.test(lineText)) return true;
    if (/^\s*(?:\d+\.|[-*])\s+/.test(lineText)) {
      for (let j = idx - 1; j >= 0; j--) {
        const prev = lines[j];
        if (/^\s*#/.test(prev)) break;
        if (prev.trim() === '') continue;
        if (/^\s*(?:\d+\.|[-*])\s+/.test(prev)) continue;
        if (/^\s*(?:\*\*)?examples?(?:\*\*)?\s*:/i.test(prev)) return true;
        break;
      }
    }
    return false;
  };

  const codeRegex = /`(?:\.\/)?((?:scripts|references|reference|templates|resources|assets)\/[a-zA-Z0-9_./-]+)(?:\s+[^`]*)?`/g;
  while ((m = codeRegex.exec(clean)) !== null) {
    const idx = lineIndexAt(m.index);
    const lineText = lines[idx] || '';
    const fullMatch = m[0];
    const rel = m[1].trim().replace(/[.,;:]+$/, '');
    if (!rel || isPlaceholder(rel) || isPlaceholder(fullMatch)) continue;

    const isExplicitRel = fullMatch.startsWith('`./');
    const isScript = /^scripts\/[a-zA-Z0-9_./-]+\.(?:sh|py|js|mjs|bash|ts)$/i.test(rel);
    if (!isExplicitRel) {
      if (isIllustrativeContext(idx)) continue;
      if (clean.slice(m.index + fullMatch.length, m.index + fullMatch.length + 2) === "'s") continue;
      const col = m.index - lineOffsets[idx];
      if (/`[A-Z0-9_]+`\s+in\s+$/.test(lineText.slice(0, col))) continue;
    }
    if (isExplicitRel || isScript) {
      const target = resolve(dir, rel);
      if (!existsSync(target) && !seen.has(rel)) {
        seen.add(rel);
        missing.push({ ref: rel, type: 'asset' });
      }
    }
  }

  return missing;
}

// The rules enforced by agent-skills-doctor (agentskills.io + Command Code).
export function validate(name, dirName, description, { unclosed = false, fields = null } = {}) {
  if (unclosed) return ['unclosed frontmatter block (missing closing ---)'];
  const problems = [];
  if (!name) {
    problems.push('no name in frontmatter');
  } else {
    if (name !== dirName) problems.push(`name "${name}" does not match directory "${dirName}"`);
    if (!/^[a-z0-9-]+$/.test(name)) problems.push('name must be lowercase letters, digits and hyphens');
    if (name.length > 64) problems.push('name is longer than 64 characters');
    if (name.startsWith('-') || name.endsWith('-')) problems.push('name must not start or end with a hyphen');
    if (name.includes('--')) problems.push('name must not contain consecutive hyphens');
  }
  if (!description) problems.push('missing description');
  else if (description.length > 1024) problems.push('description is longer than 1024 characters');

  if (fields && typeof fields === 'object') {
    const compat = fields.compatibility;
    if (compat) {
      if (typeof compat.value !== 'string' || !compat.value.trim()) {
        problems.push('compatibility must be a non-empty string (1-500 characters)');
      } else if (compat.value.length > 500) {
        problems.push('compatibility is longer than 500 characters');
      }
    }

    const license = fields.license;
    if (license && (typeof license.value !== 'string' || !license.value.trim())) {
      problems.push('license must be a non-empty string');
    }

    const metadata = fields.metadata;
    if (metadata && !metadata.isMap) {
      problems.push('metadata must be a key-value mapping');
    }

    const allowedTools = fields['allowed-tools'];
    if (allowedTools) {
      const validStr = typeof allowedTools.value === 'string' && allowedTools.value.trim().length > 0;
      const validList =
        Array.isArray(allowedTools.value) &&
        allowedTools.value.length > 0 &&
        allowedTools.value.every((t) => typeof t === 'string' && t.trim().length > 0);
      if (!validStr && !validList) {
        problems.push('allowed-tools must be a non-empty string or list of strings');
      }
    }
  }

  return problems;
}

function findSkillFile(dir) {
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return null;
  }
  const hit = names.find((n) => /^skill\.md$/i.test(n));
  if (!hit) return null;
  try {
    return statSync(join(dir, hit)).isFile() ? hit : null;
  } catch {
    return null;
  }
}

const DEFAULT_MAX_LINES = 500;
const ASSET_DIR_RE = /^(?:scripts|references|reference|templates|resources|assets)\//i;
const VALID_LINT_RULES = new Set([
  'bloat',
  'weak-description',
  'orphan-asset',
  'non-executable',
  'windows-path',
  'nested-reference',
  'unknown-frontmatter-field',
  'metadata-nested-value',
  'trigger-overlap',
]);

const OVERLAP_STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'this', 'that', 'when', 'use', 'user', 'uses', 'using',
  'skill', 'skills', 'from', 'into', 'about', 'also', 'asks', 'want', 'wants', 'help',
  'helps', 'you', 'your', 'are', 'not', 'but', 'can', 'will', 'all', 'any', 'has',
  'have', 'been', 'more', 'such', 'like', 'over', 'only', 'each', 'both', 'need',
  'needs', 'should', 'would', 'could', 'does', 'make', 'makes', 'file', 'files',
  'work', 'works', 'project', 'projects', 'code', 'run', 'runs', 'running', 'create',
  'check', 'tool', 'tools', 'agent', 'agents', 'based', 'guide', 'guides', 'task',
  'tasks', 'workflow', 'workflows', 'support', 'supports',
]);

function descriptionTokens(text) {
  const words = String(text || '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 3 && !OVERLAP_STOP_WORDS.has(w));
  return new Set(words);
}

const DEFAULT_OVERLAP_THRESHOLD = 0.5;

const LINT_RULE_INFO = [
  { id: 'bloat', severity: 'warn', description: 'SKILL.md exceeds --max-lines (default 500)' },
  { id: 'weak-description', severity: 'warn', description: 'description is shorter than 12 characters' },
  { id: 'orphan-asset', severity: 'warn', description: 'companion file in scripts/references/assets is unreferenced' },
  { id: 'non-executable', severity: 'warn', description: 'script with shebang (#!) lacks +x permission' },
  { id: 'windows-path', severity: 'warn', description: 'skill-relative path uses Windows backslash (\\)' },
  { id: 'nested-reference', severity: 'warn', description: 'references/ link is nested more than one level deep' },
  { id: 'unknown-frontmatter-field', severity: 'warn', description: 'frontmatter key outside agentskills.io spec and known extensions' },
  { id: 'metadata-nested-value', severity: 'warn', description: 'metadata contains nested values instead of string-to-string pairs' },
  { id: 'trigger-overlap', severity: 'warn', description: 'description overlaps >= threshold with another skill' },
];

export function listRules() {
  const security = [
    ...SECURITY_RULES.map((r) => ({ id: r.id, category: 'security', severity: r.severity, description: r.message })),
    {
      id: 'symlink-escape',
      category: 'security',
      severity: 'high',
      description: 'symlink inside skill directory points outside the skill root',
    },
    {
      id: 'xml-in-frontmatter',
      category: 'security',
      severity: 'warn',
      description: 'frontmatter name or description contains XML/HTML tag',
    },
    {
      id: 'unconstrained-tools',
      category: 'security',
      severity: 'warn',
      description: 'allowed-tools grants unconstrained wildcard permission (e.g. Bash(*))',
    },
  ];
  const lint = LINT_RULE_INFO.map((r) => ({ id: r.id, category: 'lint', severity: r.severity, description: r.description }));
  const rules = [...security, ...lint];
  const idPad = Math.max(...rules.map((r) => r.id.length), 12);
  const lines = ['rules:'];
  for (const r of rules) {
    lines.push(`  ${r.id.padEnd(idPad)}  ${r.category.padEnd(8)}  ${r.severity.padEnd(4)}  ${r.description}`);
  }
  return { rules, lines };
}

export function detectTriggerOverlaps(skills, { threshold = DEFAULT_OVERLAP_THRESHOLD } = {}) {
  // Deduplicate by skill name so identical/drifted copies across roots do not collide with themselves
  const unique = [];
  const seenNames = new Set();
  for (const s of skills) {
    if (!s?.name || seenNames.has(s.name)) continue;
    seenNames.add(s.name);
    const tokens = descriptionTokens(s.description);
    if (tokens.size < 3) continue;
    unique.push({ name: s.name, dir: s.dir, root: s.root, path: s.path, tokens });
  }
  unique.sort((a, b) => a.name.localeCompare(b.name));

  const overlaps = [];
  for (let i = 0; i < unique.length; i++) {
    for (let j = i + 1; j < unique.length; j++) {
      const a = unique[i];
      const b = unique[j];
      const shared = [];
      for (const t of a.tokens) {
        if (b.tokens.has(t)) shared.push(t);
      }
      if (shared.length < 3) continue;
      const unionSize = a.tokens.size + b.tokens.size - shared.length;
      const similarity = unionSize > 0 ? shared.length / unionSize : 0;
      if (similarity >= threshold) {
        overlaps.push({
          a: a.name,
          b: b.name,
          similarity: Number(similarity.toFixed(2)),
          shared: shared.sort().slice(0, 6),
          dir: a.dir,
          root: a.root,
          file: a.path || join(a.dir, 'SKILL.md'),
          relFile: basename(a.path || 'SKILL.md'),
          line: 1,
        });
      }
    }
  }
  return overlaps;
}

export function lintSkill({
  dir,
  file = 'SKILL.md',
  description = '',
  text = '',
  files = new Map(),
  modes = new Map(),
  maxLines = DEFAULT_MAX_LINES,
  frontmatter = null,
}) {
  const findings = [];
  const skillPath = join(dir, file);
  const lineCount = text ? text.split('\n').length : 0;

  if (lineCount > maxLines) {
    findings.push({
      rule: 'bloat',
      severity: 'warn',
      relFile: file,
      file: skillPath,
      line: maxLines + 1,
      message: `SKILL.md has ${lineCount} lines (exceeds ${maxLines}); move detailed docs into references/`,
    });
  }

  if (description && description.length < 12) {
    findings.push({
      rule: 'weak-description',
      severity: 'warn',
      relFile: file,
      file: skillPath,
      line: 1,
      message: `description is short (${description.length} chars); include clear trigger phrases`,
    });
  }

  // Frontmatter portability check (unknown keys outside agentskills.io + known extensions)
  if (frontmatter?.keys?.length) {
    for (const key of frontmatter.keys) {
      if (!CORE_FRONTMATTER_KEYS.has(key) && !KNOWN_EXTENSION_KEYS.has(key)) {
        findings.push({
          rule: 'unknown-frontmatter-field',
          severity: 'warn',
          relFile: file,
          file: skillPath,
          line: frontmatter.fields[key]?.line || 1,
          message: `frontmatter field "${key}" is not part of the agentskills.io spec or known harness extensions`,
        });
      }
    }
    if (frontmatter.fields?.metadata?.isMap && frontmatter.fields.metadata.nestedNonString) {
      findings.push({
        rule: 'metadata-nested-value',
        severity: 'warn',
        relFile: file,
        file: skillPath,
        line: frontmatter.fields.metadata.line || 1,
        message: 'metadata contains nested values (agentskills.io spec expects string-to-string values)',
      });
    }
  }

  // Check markdown body for backslash Windows paths and deeply nested references/ links
  if (text) {
    const cleanBody = normalizeMarkdown(text)
      .replace(/```[\s\S]*?```/g, (m) => m.replace(/[^\n]/g, ''))
      .replace(/~~~[\s\S]*?~~~/g, (m) => m.replace(/[^\n]/g, ''))
      .replace(/<!--[\s\S]*?-->/g, (m) => m.replace(/[^\n]/g, ''));
    const winPathRe = /(?:\[[^\]]*\]\(|`(?:\.\\)?)(?:scripts|references|reference|templates|resources|assets)\\[a-zA-Z0-9_.\-/\\]+/i;
    const nestedRefRe = /(?:\[[^\]]*\]\(|`)(?:\.\/)?((?:references|reference)\/[^/\s)`]+\/[^/\s)`]+(?:\.[a-zA-Z0-9]+)?)/i;
    let sawWinPath = false;
    let sawNestedRef = false;
    const bodyLines = cleanBody.split('\n');
    for (let i = 0; i < bodyLines.length; i++) {
      const line = bodyLines[i];
      if (!sawWinPath && winPathRe.test(line)) {
        sawWinPath = true;
        findings.push({
          rule: 'windows-path',
          severity: 'warn',
          relFile: file,
          file: skillPath,
          line: i + 1,
          message: 'uses Windows backslash in skill-relative path; prefer forward slashes (/)',
        });
      }
      if (!sawNestedRef) {
        const nm = nestedRefRe.exec(line);
        if (nm && !/<.*?>|\*/.test(nm[1])) {
          sawNestedRef = true;
          findings.push({
            rule: 'nested-reference',
            severity: 'warn',
            relFile: file,
            file: skillPath,
            line: i + 1,
            message: `reference "${nm[1]}" is nested more than one level deep; keep references/ flat when possible`,
          });
        }
      }
      if (sawWinPath && sawNestedRef) break;
    }
  }

  // Collect searchable text across all scannable files (excluding the candidate itself when checking orphans)
  const textByRel = new Map();
  for (const [rel, buf] of files) {
    if (isScannableText(rel, buf)) {
      textByRel.set(rel, buf.toString('utf8'));
    }
  }

  for (const [rel, buf] of files) {
    const base = basename(rel);
    if (base.startsWith('.') || base === '__init__.py' || base === 'package.json') continue;
    const ext = extname(base);
    const stem = /\.(?:py|js|mjs|cjs|ts)$/i.test(ext) ? base.slice(0, -ext.length) : '';

    if (ASSET_DIR_RE.test(rel) && !/\.pyc$/i.test(rel)) {
      let referenced = false;
      for (const [otherRel, otherText] of textByRel) {
        if (otherRel === rel) continue;
        if (otherText.includes(rel) || otherText.includes(base) || (stem && otherText.includes(stem))) {
          referenced = true;
          break;
        }
      }
      if (!referenced) {
        findings.push({
          rule: 'orphan-asset',
          severity: 'warn',
          relFile: rel,
          file: join(dir, rel),
          line: 1,
          message: `companion file "${rel}" is not referenced in SKILL.md or scripts`,
        });
      }
    }

    if (process.platform !== 'win32') {
      const isShellOrExtless = /\.(?:sh|bash|zsh)$/i.test(rel) || (/^scripts\//i.test(rel) && !ext);
      const hasShebang = buf.length >= 2 && buf[0] === 0x23 && buf[1] === 0x21;
      const mode = modes.get(rel);
      if (isShellOrExtless && hasShebang && typeof mode === 'number' && (mode & 0o111) === 0) {
        findings.push({
          rule: 'non-executable',
          severity: 'warn',
          relFile: rel,
          file: join(dir, rel),
          line: 1,
          message: `script "${rel}" has shebang (#!) but lacks executable permission (+x)`,
        });
      }
    }
  }

  // Apply inline suppression comments from SKILL.md and individual companion files
  const skillSuppressions = parseInlineSuppressions(text);
  const fileSuppressions = new Map();
  for (const [rel, ftext] of textByRel) {
    fileSuppressions.set(rel, parseInlineSuppressions(ftext));
  }
  for (const f of findings) {
    const own = f.relFile === file ? skillSuppressions : fileSuppressions.get(f.relFile);
    if (isInlineSuppressed(own, f.rule, f.line) || (f.relFile !== file && isInlineSuppressed(skillSuppressions, f.rule, 1))) {
      f.ignored = true;
      f.suppressedBy = 'inline';
    }
  }

  return findings;
}

function loadSkill(dir, file, { enableSecurity = true, enableLint = true, maxLines = DEFAULT_MAX_LINES } = {}) {
  let text = '';
  try {
    text = normalizeMarkdown(readFileSync(join(dir, file), 'utf8'));
  } catch {
    text = '';
  }
  const unclosed = FRONTMATTER_START_RE.test(text) && !FRONTMATTER_BLOCK_RE.test(text);
  const frontmatter = parseFrontmatterFields(text);
  const { name = '', description = '' } = frontmatter;
  const dirName = basename(dir);
  let linked = false;
  try {
    linked = lstatSync(dir).isSymbolicLink();
  } catch {
    linked = false;
  }
  const chars = name.trim().length + description.trim().length;
  const payloadChars = text.length;
  const { files, modes, escapedSymlinks, mtimeMs } = walkSkillFiles(dir);
  const hash = hashFiles(files);
  const skillSuppressions = parseInlineSuppressions(text);
  const security = enableSecurity
    ? [
        ...scanEscapedSymlinks(escapedSymlinks),
        ...scanSkillSecurity(files, dir),
        ...scanFrontmatterSecurity(frontmatter, dir, file).map((f) =>
          isInlineSuppressed(skillSuppressions, f.rule, f.line)
            ? { ...f, ignored: true, suppressedBy: 'inline' }
            : f,
        ),
      ]
    : [];
  const lint = enableLint
    ? lintSkill({ dir, file, description: description.trim(), text, files, modes, maxLines, frontmatter })
    : [];
  return {
    name: name.trim() || dirName,
    declaredName: name.trim(),
    dir,
    path: join(dir, file),
    description: description.trim(),
    hash,
    mtimeMs,
    chars,
    tokens: Math.ceil(chars / 4),
    payloadChars,
    payloadTokens: Math.ceil(payloadChars / 4),
    payloadLines: text ? text.split('\n').length : 0,
    missing: findMissingReferences(text, dir),
    security,
    lint,
    linked,
    problems: validate(name.trim(), dirName, description.trim(), { unclosed, fields: frontmatter.fields }),
  };
}

// Walk one root. A directory holding a SKILL.md is a skill and its subfolders
// are not descended into; anything else is a grouping folder. `seen` holds real
// paths so whole-directory symlinks into the same tree do not loop.
function walk(dir, depth, ctx) {
  if (depth > MAX_DEPTH) return;
  let real;
  try {
    real = realpathSync(dir);
  } catch {
    return;
  }
  if (ctx.seen.has(real)) return;
  ctx.seen.add(real);

  const file = findSkillFile(dir);
  if (file) {
    ctx.skills.push(
      loadSkill(dir, file, {
        enableSecurity: ctx.enableSecurity,
        enableLint: ctx.enableLint,
        maxLines: ctx.maxLines,
      }),
    );
    return;
  }

  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const child = join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      let stats;
      try {
        stats = statSync(child);
      } catch {
        ctx.broken.push({ path: child, target: safeReadlink(child) });
        continue;
      }
      if (stats.isDirectory()) walk(child, depth + 1, ctx);
      continue;
    }
    if (entry.isDirectory()) walk(child, depth + 1, ctx);
  }
}

function safeReadlink(path) {
  try {
    return readlinkSync(path);
  } catch {
    return '?';
  }
}

function scanRoot(
  { label, rel, scope },
  project,
  { enableSecurity = true, enableLint = true, maxLines = DEFAULT_MAX_LINES } = {},
) {
  const abs = expand(rel, project);
  const exists = existsSync(abs);
  const ctx = { seen: new Set(), skills: [], broken: [], enableSecurity, enableLint, maxLines };
  if (exists) walk(abs, 0, ctx);
  const realDirs = ctx.skills.filter((s) => !s.linked).length;
  return {
    label,
    rel,
    scope,
    abs,
    exists,
    skills: ctx.skills,
    broken: ctx.broken,
    realDirs,
    linkedDirs: ctx.skills.length - realDirs,
  };
}

// Same skill name in more than one directory (across roots or nested within the
// same root). `linked` means every copy resolves to one directory (a symlink
// fan-out, not real duplication); `identical` means separate copies with the
// same bytes; `drift` means they have diverged.
export function findDuplicates(roots) {
  const byName = new Map();
  for (const root of roots) {
    for (const skill of root.skills) {
      const list = byName.get(skill.name) || [];
      list.push({
        root: root.rel,
        label: root.label,
        path: skill.path || skill.dir,
        dir: skill.dir,
        hash: skill.hash,
        mtimeMs: skill.mtimeMs || 0,
        real: safeRealpath(skill.dir),
        linked: skill.linked,
      });
      byName.set(skill.name, list);
    }
  }
  const out = [];
  for (const [name, copies] of byName) {
    if (new Set(copies.map((c) => c.dir)).size < 2) continue;
    const oneDir = new Set(copies.map((c) => c.real)).size === 1;
    const oneHash = new Set(copies.map((c) => c.hash)).size === 1;
    out.push({
      name,
      copies,
      status: oneDir ? 'linked' : oneHash ? 'identical' : 'drift',
    });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

function safeRealpath(path) {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

// Two roots can name the same directory (running from $HOME makes `./.claude/
// skills` and `~/.claude/skills` the same path, and a whole-directory symlink
// does the same from anywhere). Keep the first, drop the rest, so nothing is
// counted twice.
function uniqueRoots(roots, project) {
  const seen = new Set();
  const out = [];
  for (const root of roots) {
    const key = safeRealpath(expand(root.rel, project));
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(root);
  }
  return out;
}

function buildCatalog(roots, harness = 'command-code') {
  const winners = new Map();
  const shadowed = [];
  for (const root of roots) {
    for (const skill of root.skills) {
      const real = safeRealpath(skill.dir);
      if (winners.has(skill.name)) {
        const winner = winners.get(skill.name);
        if (winner.real !== real) {
          shadowed.push({ name: skill.name, kept: winner.root, dropped: root.rel });
        }
        continue;
      }
      winners.set(skill.name, { skill, root: root.rel, real });
    }
  }
  const entries = [...winners.values()];
  const tokens = entries.reduce((sum, { skill }) => sum + skill.tokens, 0);
  const payloadTokens = entries.reduce((sum, { skill }) => sum + skill.payloadTokens, 0);
  const payloadChars = entries.reduce((sum, { skill }) => sum + skill.payloadChars, 0);
  const topSkills = [...entries].map(({ skill, root }) => ({
    name: skill.name,
    root,
    chars: skill.chars,
    tokens: skill.tokens,
    payloadChars: skill.payloadChars,
    payloadTokens: skill.payloadTokens,
  }));

  return {
    harness,
    roots,
    count: entries.length,
    tokens,
    payloadTokens,
    payloadChars,
    shadowed,
    topSkills,
    skills: entries.map(({ skill, root }) => ({
      name: skill.name,
      root,
      chars: skill.chars,
      tokens: skill.tokens,
      payloadChars: skill.payloadChars,
      payloadTokens: skill.payloadTokens,
      invalid: skill.problems,
      missing: skill.missing,
    })),
  };
}

// The catalog Command Code loads, deduped by precedence: project before user,
// and `.commandcode/` before `.agents/` at the same level. `includeUser` is off
// in tests so they never read the real home directory.
export function cmdCatalog(
  project,
  { includeUser = true, includeProject = true, enableSecurity = false, enableLint = false, maxLines = DEFAULT_MAX_LINES } = {},
) {
  const table = CMD_ROOTS.filter(
    ([, rel]) => (includeUser || !rel.startsWith('~')) && (includeProject || rel.startsWith('~')),
  );
  const roots = uniqueRoots(
    table.map(([label, rel]) => ({ label, rel, scope: 'cmd' })),
    project,
  ).map((root) => scanRoot(root, project, { enableSecurity, enableLint, maxLines }));
  return buildCatalog(roots, 'command-code');
}

function sortProjectFirst(scanned) {
  const rank = (s) => (s === 'project' ? 0 : s === 'custom' ? 1 : 2);
  return [...scanned].sort((a, b) => rank(a.scope) - rank(b.scope));
}

function buildHarnessSummaries(projectFirst, cmd) {
  const activeLabels = [
    ...new Set(projectFirst.filter((r) => r.skills.length > 0 && r.label !== 'custom').map((r) => r.label)),
  ];
  return activeLabels
    .map((label) => {
      const cat =
        label === 'command-code'
          ? cmd
          : buildCatalog(
              projectFirst.filter((r) => r.label === label),
              label,
            );
      return {
        harness: label,
        count: cat.count,
        tokens: cat.tokens,
        payloadTokens: cat.payloadTokens,
        payloadChars: cat.payloadChars,
        shadowed: cat.shadowed.length,
      };
    })
    .sort((a, b) => b.tokens - a.tokens || b.count - a.count || a.harness.localeCompare(b.harness));
}

function selectCatalog(harness, projectFirst, cmd) {
  if (harness === 'command-code') return cmd;
  if (harness === 'all') return buildCatalog(projectFirst, 'all');
  if (harness) {
    return buildCatalog(
      projectFirst.filter((r) => r.label === harness),
      harness,
    );
  }

  // Default: Command Code only when its own roots have skills; otherwise
  // auto-detect active harness(es) so .agents/skills users with Claude Code,
  // Cursor, etc. do not get labeled as Command Code.
  const activeLabels = [...new Set(projectFirst.filter((r) => r.skills.length > 0).map((r) => r.label))];
  if (activeLabels.includes('command-code')) return cmd;
  if (activeLabels.length === 1) {
    const label = activeLabels[0];
    return buildCatalog(
      projectFirst.filter((r) => r.label === label),
      label,
    );
  }
  return buildCatalog(projectFirst, 'all');
}

function isRuleIgnored(skillName, ruleId, options = {}) {
  if ((options.ignore || []).includes(skillName)) return true;
  if ((options.ignoreRules || []).includes(ruleId)) return true;
  const perSkill = options.skillIgnoreRules || {};
  if (Array.isArray(perSkill[skillName]) && perSkill[skillName].includes(ruleId)) return true;
  if (Array.isArray(perSkill['*']) && perSkill['*'].includes(ruleId)) return true;
  return false;
}

function normalizeFpPath(absPath, project = process.cwd()) {
  const raw = String(absPath || '');
  const resolved = raw.replace(/\\/g, '/');
  const normHome = HOME.replace(/\\/g, '/').replace(/\/$/, '');
  const normProject = String(project || '').replace(/\\/g, '/').replace(/\/$/, '');
  if (normProject && (resolved === normProject || resolved.startsWith(`${normProject}/`))) {
    return resolved === normProject ? '.' : resolved.slice(normProject.length + 1);
  }
  if (normHome && (resolved === normHome || resolved.startsWith(`${normHome}/`))) {
    return `~${resolved.slice(normHome.length)}`;
  }
  return resolved;
}

export function findingFingerprint(kind, item, project = process.cwd()) {
  if (kind === 'invalid') {
    return `invalid|${item.name}|${normalizeFpPath(item.dir, project)}|${(item.problems || []).join(';')}`;
  }
  if (kind === 'broken') {
    return `broken|${normalizeFpPath(item.path, project)}|${item.target || ''}`;
  }
  if (kind === 'missing') {
    return `missing|${item.name}|${normalizeFpPath(item.dir, project)}|${item.ref || ''}`;
  }
  if (kind === 'drift') {
    return `drift|${item.name}`;
  }
  if (kind === 'security' || kind === 'lint') {
    return `${kind}|${item.rule}|${item.name}|${normalizeFpPath(item.file, project)}`;
  }
  return `${kind}|${JSON.stringify(item)}`;
}

export function collectBaselineEntries(result) {
  const project = result.project || process.cwd();
  const entries = new Set();
  for (const s of (result.invalid || []).filter((x) => !x.ignored)) {
    entries.add(findingFingerprint('invalid', s, project));
  }
  for (const b of (result.broken || []).filter((x) => !x.ignored)) {
    entries.add(findingFingerprint('broken', b, project));
  }
  for (const m of (result.missing || []).filter((x) => !x.ignored)) {
    entries.add(findingFingerprint('missing', m, project));
  }
  for (const d of (result.duplicates || []).filter((x) => x.status === 'drift' && !x.ignored)) {
    entries.add(findingFingerprint('drift', d, project));
  }
  for (const f of (result.security || []).filter((x) => !x.ignored)) {
    entries.add(findingFingerprint('security', f, project));
  }
  for (const f of (result.lint || []).filter((x) => !x.ignored)) {
    entries.add(findingFingerprint('lint', f, project));
  }
  return [...entries].sort();
}

export function writeBaselineFile(result, baselinePath) {
  const entries = collectBaselineEntries(result);
  const payload = {
    version: 1,
    generatedAt: new Date().toISOString(),
    entries,
  };
  writeFileSync(baselinePath, `${JSON.stringify(payload, null, 2)}\n`);
  return { ok: true, path: baselinePath, count: entries.length, entries };
}

export function applyBaselineToResult(result, baselinePath) {
  if (!existsSync(baselinePath)) {
    return { ok: false, error: `baseline file not found: ${baselinePath} (run with --update-baseline to create it)` };
  }
  let raw;
  try {
    raw = JSON.parse(readFileSync(baselinePath, 'utf8'));
  } catch (err) {
    return { ok: false, error: `failed to parse baseline ${baselinePath}: ${err.message}` };
  }
  if (!raw || !Array.isArray(raw.entries)) {
    return { ok: false, error: `invalid baseline file ${baselinePath}: expected { "entries": [...] }` };
  }
  const project = result.project || process.cwd();
  const known = new Set(raw.entries);
  let suppressed = 0;
  const mark = (kind, arr) =>
    arr.map((item) => {
      if (item.ignored) return item;
      const fp = findingFingerprint(kind, item, project);
      if (known.has(fp)) {
        suppressed++;
        return { ...item, ignored: true, suppressedBy: 'baseline' };
      }
      return item;
    });

  const next = {
    ...result,
    invalid: mark('invalid', result.invalid || []),
    broken: mark('broken', result.broken || []),
    missing: mark('missing', result.missing || []),
    security: mark('security', result.security || []),
    lint: mark('lint', result.lint || []),
    duplicates: (result.duplicates || []).map((d) => {
      if (d.status !== 'drift' || d.ignored) return d;
      if (known.has(findingFingerprint('drift', d, project))) {
        suppressed++;
        return { ...d, ignored: true, suppressedBy: 'baseline' };
      }
      return d;
    }),
    baseline: {
      path: baselinePath,
      active: true,
      suppressed,
      total: known.size,
    },
  };
  return { ok: true, result: next };
}

export function buildLockfile(result) {
  const entries = [];
  const seen = new Set();
  for (const root of result.scanned || []) {
    if (!root.exists) continue;
    for (const s of root.skills || []) {
      const key = `${root.rel}::${s.name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      entries.push({
        name: s.name,
        root: root.rel,
        hash: s.hash,
        linked: Boolean(s.linked),
      });
    }
  }
  entries.sort((a, b) => a.root.localeCompare(b.root) || a.name.localeCompare(b.name));
  return {
    version: 1,
    generatedAt: new Date().toISOString(),
    skills: entries,
  };
}

export function verifyLockfile(result, lockPath, { strict = false } = {}) {
  if (!existsSync(lockPath)) {
    return { ok: false, error: `lockfile not found: ${lockPath} (run "skills-doctor lock" to create it)` };
  }
  let raw;
  try {
    raw = JSON.parse(readFileSync(lockPath, 'utf8'));
  } catch (err) {
    return { ok: false, error: `failed to parse lockfile ${lockPath}: ${err.message}` };
  }
  if (!raw || !Array.isArray(raw.skills)) {
    return { ok: false, error: `invalid lockfile ${lockPath}: expected { "skills": [...] }` };
  }
  const current = new Map();
  for (const entry of buildLockfile(result).skills) {
    current.set(`${entry.root}::${entry.name}`, entry);
  }
  const locked = new Map();
  for (const entry of raw.skills) {
    if (!entry || !entry.root || !entry.name || !entry.hash) continue;
    locked.set(`${entry.root}::${entry.name}`, entry);
  }

  const modified = [];
  const missing = [];
  const added = [];
  let matched = 0;

  for (const [key, expected] of locked) {
    const actual = current.get(key);
    if (!actual) {
      missing.push({ name: expected.name, root: expected.root, expectedHash: expected.hash });
    } else if (actual.hash !== expected.hash) {
      modified.push({
        name: expected.name,
        root: expected.root,
        expectedHash: expected.hash,
        actualHash: actual.hash,
      });
    } else {
      matched++;
    }
  }
  for (const [key, actual] of current) {
    if (!locked.has(key)) {
      added.push({ name: actual.name, root: actual.root, actualHash: actual.hash });
    }
  }

  const failed = modified.length > 0 || missing.length > 0 || (strict && added.length > 0);
  const lines = [`verify: ${lockPath}`];
  lines.push(`  matched: ${matched} | modified: ${modified.length} | missing: ${missing.length} | added: ${added.length}`);
  for (const m of modified) {
    lines.push(`  modified: ${m.root}/${m.name} (${m.expectedHash.slice(0, 8)} -> ${m.actualHash.slice(0, 8)})`);
  }
  for (const m of missing) {
    lines.push(`  missing: ${m.root}/${m.name} (expected ${m.expectedHash.slice(0, 8)})`);
  }
  for (const a of added) {
    lines.push(`  added: ${a.root}/${a.name} (${a.actualHash.slice(0, 8)})`);
  }
  lines.push(failed ? 'verify: failed (lockfile mismatch)' : 'verify: clean');
  return { ok: true, clean: !failed, path: lockPath, matched, modified, missing, added, lines };
}

export function applyFixes({ invalid = [], broken = [], lint = [] } = {}) {
  const fixes = [];
  // 1. Rename mismatched skill directories if safe and target doesn't exist
  for (const s of invalid) {
    if (!s.name || s.problems.length > 1) continue;
    if (s.name.includes('/') || s.name.includes('\\') || s.name.includes('..')) continue;
    const isMismatch = s.problems[0]?.includes('does not match directory');
    if (!isMismatch) continue;
    const parent = dirname(s.dir);
    const targetDir = join(parent, s.name);
    if (!existsSync(targetDir)) {
      try {
        renameSync(s.dir, targetDir);
        fixes.push({ type: 'rename', from: s.dir, to: targetDir, name: s.name });
      } catch {}
    }
  }

  // 2. Remove broken dangling symlinks
  for (const b of broken) {
    try {
      if (lstatSync(b.path).isSymbolicLink()) {
        rmSync(b.path);
        fixes.push({ type: 'remove_broken', path: b.path });
      }
    } catch {}
  }

  // 3. Make scripts with shebang (#!) executable
  if (process.platform !== 'win32') {
    const fixedFiles = new Set();
    for (const f of lint) {
      if (f.ignored || f.rule !== 'non-executable' || !f.file || fixedFiles.has(f.file)) continue;
      fixedFiles.add(f.file);
      try {
        const mode = statSync(f.file).mode;
        const nextMode = mode | ((mode & 0o444) >> 2);
        if (nextMode !== mode) {
          chmodSync(f.file, nextMode);
          fixes.push({ type: 'chmod', path: f.file, relFile: f.relFile, name: f.name });
        }
      } catch {}
    }
  }

  // 4. Repair skill-relative Windows backslash paths in SKILL.md outside fences/comments
  const fixedWinFiles = new Set();
  const winFixRe = /((?:\[[^\]]*\]\(|`)(?:\.\\)?(?:scripts|references|reference|templates|resources|assets)\\[a-zA-Z0-9_.\-/\\]+)/gi;
  for (const f of lint) {
    if (f.ignored || f.rule !== 'windows-path' || !f.file || fixedWinFiles.has(f.file)) continue;
    fixedWinFiles.add(f.file);
    try {
      const raw = readFileSync(f.file, 'utf8');
      const eol = raw.includes('\r\n') ? '\r\n' : '\n';
      const srcLines = raw.replace(/\r\n/g, '\n').split('\n');
      let inFence = false;
      let fenceMarker = '';
      let inComment = false;
      let changed = false;
      const outLines = srcLines.map((line) => {
        const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
        if (fenceMatch) {
          if (!inFence) {
            inFence = true;
            fenceMarker = fenceMatch[1][0];
          } else if (fenceMatch[1][0] === fenceMarker) {
            inFence = false;
            fenceMarker = '';
          }
          return line;
        }
        if (inFence) return line;
        if (inComment) {
          if (line.includes('-->')) inComment = false;
          return line;
        }
        if (line.includes('<!--') && !line.includes('-->')) {
          inComment = true;
          return line;
        }
        const replaced = line.replace(winFixRe, (match) => {
          changed = true;
          return match.replace(/\\/g, '/');
        });
        return replaced;
      });
      if (changed) {
        writeFileSync(f.file, outLines.join(eol));
        fixes.push({ type: 'windows_path', path: f.file, relFile: f.relFile, name: f.name });
      }
    } catch {}
  }

  return fixes;
}

export function audit(options = {}) {
  const project = options.project || process.cwd();
  const enableSecurity = options.security !== false;
  const enableLint = options.lint !== false;
  const maxLines = options.maxLines || DEFAULT_MAX_LINES;
  const roots = uniqueRoots(
    [
      ...(options.includeGlobal === false ? [] : GLOBAL_ROOTS.map(([label, rel]) => ({ label, rel, scope: 'global' }))),
      ...(options.includeProject === false ? [] : PROJECT_ROOTS.map(([label, rel]) => ({ label, rel, scope: 'project' }))),
      ...(options.extraRoots || []).map((rel) => ({ label: 'custom', rel, scope: 'custom' })),
    ],
    project,
  );
  const scanned = roots.map((root) => scanRoot(root, project, { enableSecurity, enableLint, maxLines }));
  const present = scanned.filter((root) => root.exists);
  const ignored = new Set(options.ignore || []);
  const skillFilter = options.skills?.length ? new Set(options.skills) : null;
  const ruleFilter = options.onlyRules?.length ? new Set(options.onlyRules) : null;
  const inSkillScope = (name) => !skillFilter || skillFilter.has(name);
  const duplicates = findDuplicates(present)
    .filter((d) => inSkillScope(d.name) && !ruleFilter)
    .map((d) => (ignored.has(d.name) ? { ...d, ignored: true } : d));
  const cmd = cmdCatalog(project, {
    includeUser: options.includeGlobal !== false,
    includeProject: options.includeProject !== false,
    enableSecurity: false,
    enableLint: false,
  });
  const projectFirst = sortProjectFirst(scanned);
  const catalog = selectCatalog(options.harness, projectFirst, cmd);
  const harnesses = buildHarnessSummaries(projectFirst, cmd);
  const window = options.window || DEFAULT_WINDOW;
  const invalid = ruleFilter
    ? []
    : present.flatMap((root) =>
        root.skills
          .filter((s) => s.problems.length && inSkillScope(s.name))
          .map((s) => ({
            root: root.rel,
            dir: s.dir,
            path: s.path,
            name: s.name,
            problems: s.problems,
            ignored: ignored.has(s.name),
          })),
      );
  const broken = skillFilter || ruleFilter ? [] : present.flatMap((root) => root.broken);
  const missing = ruleFilter
    ? []
    : present.flatMap((root) =>
        root.skills
          .filter((s) => inSkillScope(s.name))
          .flatMap((s) =>
            s.missing.map((m) => ({
              root: root.rel,
              dir: s.dir,
              path: s.path,
              name: s.name,
              ref: m.ref,
              type: m.type,
              ignored: ignored.has(s.name),
            })),
          ),
      );
  const security = present.flatMap((root) =>
    root.skills
      .filter((s) => inSkillScope(s.name))
      .flatMap((s) =>
        (s.security || [])
          .filter((f) => !ruleFilter || ruleFilter.has(f.rule))
          .map((f) => ({
            root: root.rel,
            dir: s.dir,
            name: s.name,
            file: f.file,
            relFile: f.relFile,
            line: f.line,
            rule: f.rule,
            severity: f.severity,
            ...(f.context ? { context: f.context } : {}),
            message: f.message,
            ...(f.suppressedBy ? { suppressedBy: f.suppressedBy } : {}),
            ignored: Boolean(f.suppressedBy) || isRuleIgnored(s.name, f.rule, options),
          })),
      ),
  );
  const lint = present.flatMap((root) =>
    root.skills
      .filter((s) => inSkillScope(s.name))
      .flatMap((s) =>
        (s.lint || [])
          .filter((f) => !ruleFilter || ruleFilter.has(f.rule))
          .map((f) => ({
            root: root.rel,
            dir: s.dir,
            name: s.name,
            file: f.file,
            relFile: f.relFile,
            line: f.line,
            rule: f.rule,
            severity: f.severity,
            message: f.message,
            ...(f.suppressedBy ? { suppressedBy: f.suppressedBy } : {}),
            ignored: Boolean(f.suppressedBy) || isRuleIgnored(s.name, f.rule, options),
          })),
      ),
  );
  const overlapThreshold =
    typeof options.overlapThreshold === 'number' && !isNaN(options.overlapThreshold)
      ? options.overlapThreshold
      : DEFAULT_OVERLAP_THRESHOLD;
  const triggerOverlaps =
    enableLint && (!ruleFilter || ruleFilter.has('trigger-overlap'))
      ? detectTriggerOverlaps(
          present.flatMap((root) =>
            root.skills
              .filter((s) => !ignored.has(s.name))
              .map((s) => ({ name: s.name, description: s.description, dir: s.dir, root: root.rel, path: s.path })),
          ),
          { threshold: overlapThreshold },
        ).filter((ov) => !skillFilter || skillFilter.has(ov.a) || skillFilter.has(ov.b))
      : [];
  for (const ov of triggerOverlaps) {
    lint.push({
      root: ov.root,
      dir: ov.dir,
      name: ov.a,
      file: ov.file,
      relFile: ov.relFile,
      line: ov.line,
      rule: 'trigger-overlap',
      severity: 'warn',
      message: `description overlaps ${Math.round(ov.similarity * 100)}% with "${ov.b}" (shared: ${ov.shared.join(', ')}); clarify trigger boundaries`,
      ignored: isRuleIgnored(ov.a, 'trigger-overlap', options) || isRuleIgnored(ov.b, 'trigger-overlap', options),
    });
  }

  let fixes = [];
  if (options.fix) {
    fixes = applyFixes({ invalid: invalid.filter((s) => !s.ignored), broken, lint });
    if (fixes.length) {
      const rescanned = audit({ ...options, fix: false });
      return { ...rescanned, fixes };
    }
  }

  let syncs = [];
  if (options.sync) {
    syncs = applySync(duplicates, {
      prefer: options.prefer,
      dryRun: options.dryRun,
      safe: options.safe,
      mode: options.syncMode || 'symlink',
      project,
    });
    if (syncs.some((s) => s.action === 'linked' || s.action === 'copied') && !options.dryRun) {
      const rescanned = audit({ ...options, sync: false });
      return { ...rescanned, fixes, syncs };
    }
  }

  let budget = null;
  if (typeof options.budget === 'number' && !isNaN(options.budget)) {
    budget = {
      limit: options.budget,
      tokens: catalog.tokens,
      exceeded: catalog.tokens > options.budget,
    };
  }

  return {
    project,
    scanned,
    duplicates,
    cmd,
    catalog,
    harnesses,
    window,
    invalid,
    broken,
    missing,
    security,
    lint,
    triggerOverlaps,
    budget,
    fixes,
    syncs,
    options,
  };
}

export function applySync(duplicates, { prefer, dryRun = false, safe = false, mode = 'symlink', project = process.cwd() } = {}) {
  const syncs = [];
  const preferTarget = prefer ? safeRealpath(expand(prefer, project)) : null;
  const copyMode = mode === 'copy';

  for (const dup of duplicates) {
    if (dup.ignored || (!copyMode && dup.status === 'linked')) continue;
    if (safe && dup.status === 'drift') {
      syncs.push({ action: 'skipped_drift', name: dup.name, copies: dup.copies.length });
      continue;
    }
    const uniqueDirs = new Map();
    for (const c of dup.copies) {
      if (!uniqueDirs.has(c.real)) uniqueDirs.set(c.real, c);
    }
    if (uniqueDirs.size < 2) continue;

    const candidates = [...uniqueDirs.values()];
    let source = null;
    if (prefer) {
      source = dup.copies.find(
        (c) =>
          c.root === prefer ||
          c.label === prefer ||
          safeRealpath(expand(c.root, project)) === preferTarget,
      );
      if (!source) continue;
      source = uniqueDirs.get(source.real) || source;
    } else {
      candidates.sort((a, b) => (b.mtimeMs || 0) - (a.mtimeMs || 0));
      source = candidates[0];
    }

    for (const copy of dup.copies) {
      if (copy.real === source.real) continue;
      if (dryRun) {
        syncs.push({ action: copyMode ? 'would_copy' : 'would_link', name: dup.name, from: copy.dir, to: source.real });
        continue;
      }
      const backupDir = `${copy.dir}.sync-bak-${process.pid}-${Date.now()}`;
      let renamed = false;
      try {
        if (!existsSync(source.real)) {
          syncs.push({ action: 'error', name: dup.name, from: copy.dir, to: source.real, error: 'source directory no longer exists' });
          continue;
        }
        // Swap atomically via backup rename so a failed symlink/copy does not delete the only copy.
        renameSync(copy.dir, backupDir);
        renamed = true;
        if (copyMode) {
          cpSync(source.real, copy.dir, { recursive: true, dereference: true });
        } else {
          const linkType = process.platform === 'win32' ? 'junction' : 'dir';
          symlinkSync(source.real, copy.dir, linkType);
        }
        rmSync(backupDir, { recursive: true, force: true });
        syncs.push({ action: copyMode ? 'copied' : 'linked', name: dup.name, from: copy.dir, to: source.real });
      } catch (err) {
        if (renamed && !existsSync(copy.dir) && existsSync(backupDir)) {
          try {
            renameSync(backupDir, copy.dir);
          } catch {}
        }
        syncs.push({ action: 'error', name: dup.name, from: copy.dir, to: source.real, error: err.message });
      }
    }
  }
  return syncs;
}

function listSkillFiles(rootDir) {
  return walkSkillFiles(rootDir).files;
}

function previewTextDiff(bufA, bufB, maxLines = 10) {
  if (bufA.length > 65536 || bufB.length > 65536) return [];
  const aLines = bufA.toString('utf8').replace(/\r\n/g, '\n').split('\n');
  const bLines = bufB.toString('utf8').replace(/\r\n/g, '\n').split('\n');
  const aSet = new Set(aLines);
  const bSet = new Set(bLines);
  const out = [];
  for (const line of aLines) {
    if (!bSet.has(line) && line.trim()) {
      out.push(`- ${line}`);
      if (out.length >= maxLines) break;
    }
  }
  for (const line of bLines) {
    if (!aSet.has(line) && line.trim()) {
      out.push(`+ ${line}`);
      if (out.length >= maxLines * 2) break;
    }
  }
  return out;
}

export function diffSkill(result, skillName) {
  const copies = [];
  for (const root of result.scanned) {
    if (!root.exists) continue;
    for (const s of root.skills) {
      if (s.name === skillName) {
        copies.push({ root: root.rel, dir: s.dir, hash: s.hash, mtimeMs: s.mtimeMs || 0, real: safeRealpath(s.dir) });
      }
    }
  }
  if (!copies.length) return { found: false, lines: [`skill "${skillName}" not found`] };
  const groups = groupByHash(copies);
  if (groups.length === 1) {
    const oneDir = new Set(copies.map((c) => c.real)).size === 1;
    const noun = copies.length === 1 ? 'copy' : 'copies';
    return {
      found: true,
      drifted: false,
      lines: [`${skillName}: ${copies.length} ${noun}, all ${oneDir ? 'linked to one directory' : 'identical'} (${groups[0].hash.slice(0, 8)})`],
    };
  }

  const base = groups[0];
  const baseCopy = copies.find((c) => c.hash === base.hash);
  const baseFiles = listSkillFiles(baseCopy.dir);
  const lines = [`${skillName} (${copies.length} copies, ${groups.length} variants)`];
  const baseDate = formatDate(base.mtimeMs);
  lines.push(`  base (newest): [${base.roots.length}] ${base.roots.join(', ')} (${base.hash.slice(0, 8)}${baseDate ? `, ${baseDate}` : ''})`);

  for (let i = 1; i < groups.length; i++) {
    const grp = groups[i];
    const grpCopy = copies.find((c) => c.hash === grp.hash);
    const grpFiles = listSkillFiles(grpCopy.dir);
    const grpDate = formatDate(grp.mtimeMs);
    lines.push(`  variant ${i}: [${grp.roots.length}] ${grp.roots.join(', ')} (${grp.hash.slice(0, 8)}${grpDate ? `, ${grpDate}` : ''})`);

    const allPaths = new Set([...baseFiles.keys(), ...grpFiles.keys()]);
    for (const rel of [...allPaths].sort()) {
      const a = grpFiles.get(rel);
      const b = baseFiles.get(rel);
      if (!a) lines.push(`    added in base: ${rel}`);
      else if (!b) lines.push(`    removed in base: ${rel}`);
      else if (!a.equals(b)) {
        lines.push(`    modified: ${rel}`);
        if (/\.(?:md|txt|sh|py|js|mjs|json|ya?ml)$/i.test(rel)) {
          for (const dLine of previewTextDiff(a, b)) lines.push(`      ${dLine}`);
        }
      }
    }
  }
  return { found: true, drifted: true, lines };
}

export function inspectSkill(result, skillName) {
  const copies = [];
  for (const root of result.scanned) {
    if (!root.exists) continue;
    for (const s of root.skills) {
      if (s.name === skillName || s.declaredName === skillName || basename(s.dir) === skillName) {
        const files = [...walkSkillFiles(s.dir).files.entries()].map(([path, buf]) => ({
          path,
          bytes: buf.length,
        }));
        copies.push({
          root: root.rel,
          harness: root.label,
          dir: s.dir,
          realDir: safeRealpath(s.dir),
          linked: s.linked,
          hash: s.hash,
          mtimeMs: s.mtimeMs || 0,
          date: formatDate(s.mtimeMs),
          declaredName: s.declaredName,
          description: s.description,
          chars: s.chars,
          tokens: s.tokens,
          payloadChars: s.payloadChars,
          payloadTokens: s.payloadTokens,
          problems: s.problems,
          missing: s.missing,
          security: s.security || [],
          lint: s.lint || [],
          payloadLines: s.payloadLines || 0,
          files,
        });
      }
    }
  }
  if (!copies.length) return { found: false, name: skillName, lines: [`skill "${skillName}" not found`] };

  const status =
    copies.length === 1
      ? 'single'
      : new Set(copies.map((c) => c.realDir)).size === 1
        ? 'linked'
        : new Set(copies.map((c) => c.hash)).size === 1
          ? 'identical'
          : 'drift';

  const noun = copies.length === 1 ? 'copy' : 'copies';
  const lines = [`${skillName} (${copies.length} ${noun}, ${status})`];
  const primaryDesc = copies.find((c) => c.description)?.description;
  if (primaryDesc) {
    const oneLine = primaryDesc.replace(/\s+/g, ' ');
    lines.push(`  description: ${oneLine.length > 120 ? `${oneLine.slice(0, 117)}...` : oneLine}`);
  }

  for (let i = 0; i < copies.length; i++) {
    const c = copies[i];
    const secErrs = c.security.filter((f) => f.severity === 'high').length;
    const secWarns = c.security.filter((f) => f.severity === 'warn').length;
    const { score: copyScore, grade: copyGrade } = computeHealthScore({
      invalid: c.problems.length,
      missing: c.missing.length,
      securityErrors: secErrs,
      securityWarnings: secWarns,
      lintWarnings: c.lint.length,
    });
    c.score = copyScore;
    c.grade = copyGrade;
    lines.push(`  [${i + 1}] ${c.dir}${c.linked ? ` -> ${c.realDir} (symlink)` : ''}`);
    lines.push(`      harness: ${c.harness} | hash: ${c.hash.slice(0, 8)}${c.date ? ` (${c.date})` : ''} | score: ${copyScore}/100 (${copyGrade})`);
    lines.push(
      `      tokens: ~${c.tokens} meta (${c.chars} chars) | ~${c.payloadTokens} payload (${c.payloadChars} chars, ${c.payloadLines} lines)`,
    );
    const previewFiles = c.files.slice(0, 8).map((f) => `${f.path} (${f.bytes} B)`);
    const extraCount = c.files.length - previewFiles.length;
    lines.push(
      `      files (${c.files.length}): ${previewFiles.join(', ')}${extraCount > 0 ? `, ... (+${extraCount} more)` : ''}`,
    );
    if (c.problems.length) lines.push(`      problems: ${c.problems.join('; ')}`);
    if (c.missing.length) lines.push(`      missing: ${c.missing.map((m) => m.ref).join(', ')}`);
    if (c.security.length) {
      for (const f of c.security) {
        const ctx = f.context === 'docs' ? ' (docs)' : '';
        lines.push(`      security [${f.severity}/${f.rule}]${ctx}: ${f.relFile}:${f.line} ${f.message}`);
      }
    }
    if (c.lint.length) {
      for (const f of c.lint) {
        lines.push(`      lint [${f.rule}]: ${f.relFile}:${f.line} ${f.message}`);
      }
    }
  }

  return { found: true, name: skillName, status, copies, lines };
}

export function checkSkillDir(targetPath, options = {}) {
  const project = options.project || process.cwd();
  let dir = expand(targetPath, project);
  if (!existsSync(dir)) {
    return { found: false, dir, problemCount: 1, lines: [`path not found: ${dir}`] };
  }
  try {
    if (statSync(dir).isFile()) dir = dirname(dir);
  } catch {
    return { found: false, dir, problemCount: 1, lines: [`cannot inspect path: ${dir}`] };
  }
  const file = findSkillFile(dir);
  if (!file) {
    return { found: false, dir, problemCount: 1, lines: [`no SKILL.md found in ${dir}`] };
  }

  const enableSecurity = options.security !== false;
  const enableLint = options.lint !== false;
  const maxLines = options.maxLines || DEFAULT_MAX_LINES;
  let skill = loadSkill(dir, file, { enableSecurity, enableLint, maxLines });

  const applyIgnore = (s) => {
    const ignoredSkill = (options.ignore || []).includes(s.name);
    const ruleFilter = options.onlyRules?.length ? new Set(options.onlyRules) : null;
    const sec = (s.security || [])
      .filter((f) => !ruleFilter || ruleFilter.has(f.rule))
      .map((f) => ({
        ...f,
        ignored: Boolean(f.suppressedBy) || isRuleIgnored(s.name, f.rule, options),
      }));
    const lnt = (s.lint || [])
      .filter((f) => !ruleFilter || ruleFilter.has(f.rule))
      .map((f) => ({
        ...f,
        ignored: Boolean(f.suppressedBy) || isRuleIgnored(s.name, f.rule, options),
      }));
    return { ignoredSkill, sec, lnt };
  };

  let state = applyIgnore(skill);
  let fixes = [];
  if (options.fix) {
    const invalidList = !state.ignoredSkill && skill.problems.length ? [{ dir: skill.dir, name: skill.name, problems: skill.problems }] : [];
    fixes = applyFixes({ invalid: invalidList, broken: [], lint: state.lnt });
    const renameFix = fixes.find((f) => f.type === 'rename');
    if (renameFix) dir = renameFix.to;
    if (fixes.length) {
      skill = loadSkill(dir, file, { enableSecurity, enableLint, maxLines });
      state = applyIgnore(skill);
    }
  }

  const invalid = state.ignoredSkill ? [] : skill.problems;
  const missing = state.ignoredSkill ? [] : skill.missing;
  const activeSec = state.sec.filter((f) => !f.ignored);
  const securityErrors = options.security === true ? activeSec : activeSec.filter((f) => f.severity === 'high');
  const securityWarnings = options.security === true ? [] : activeSec.filter((f) => f.severity === 'warn');
  const activeLint = state.lnt.filter((f) => !f.ignored);
  const lintErrors = options.strict ? activeLint : [];
  const lintWarnings = options.strict ? [] : activeLint;

  let budget = null;
  if (typeof options.budget === 'number' && !isNaN(options.budget)) {
    budget = { limit: options.budget, tokens: skill.tokens, exceeded: skill.tokens > options.budget };
  }

  const problemCount =
    invalid.length + missing.length + securityErrors.length + lintErrors.length + (budget?.exceeded ? 1 : 0);
  const { score, grade } = computeHealthScore({
    invalid: invalid.length,
    missing: missing.length,
    securityErrors: securityErrors.length,
    securityWarnings: securityWarnings.length,
    lintErrors: lintErrors.length,
    lintWarnings: lintWarnings.length,
    budgetExceeded: Boolean(budget?.exceeded),
  });

  const files = [...walkSkillFiles(dir).files.entries()].map(([path, buf]) => ({ path, bytes: buf.length }));
  const lines = [`check: ${skill.name} (${dir})`];
  if (skill.description) {
    const oneLine = skill.description.replace(/\s+/g, ' ');
    lines.push(`  description: ${oneLine.length > 120 ? `${oneLine.slice(0, 117)}...` : oneLine}`);
  }
  lines.push(
    `  tokens: ~${skill.tokens} meta (${skill.chars} chars) | ~${skill.payloadTokens} payload (${skill.payloadChars} chars, ${skill.payloadLines} lines)`,
  );
  const previewFiles = files.slice(0, 8).map((f) => f.path);
  const extraCount = files.length - previewFiles.length;
  lines.push(
    `  files (${files.length}): ${previewFiles.join(', ')}${extraCount > 0 ? `, ... (+${extraCount} more)` : ''}`,
  );

  if (fixes.length) {
    lines.push(`  fixes applied: ${fixes.length}`);
    for (const f of fixes) {
      if (f.type === 'rename') lines.push(`    renamed directory ${f.from} -> ${f.name}`);
      if (f.type === 'chmod') lines.push(`    chmod +x ${f.relFile}`);
      if (f.type === 'windows_path') lines.push(`    normalized windows paths in ${f.relFile}`);
    }
  }

  if (invalid.length) lines.push(`  invalid: ${invalid.join('; ')}`);
  for (const m of missing) lines.push(`  missing: "${m.ref}" (${m.type})`);
  for (const f of securityErrors) {
    const ctx = f.context === 'docs' ? ' (docs)' : '';
    lines.push(`  security [${f.severity}/${f.rule}]${ctx}: ${f.relFile}:${f.line} ${f.message}`);
  }
  for (const f of lintErrors) lines.push(`  lint [${f.rule}]: ${f.relFile}:${f.line} ${f.message}`);
  if (budget?.exceeded) lines.push(`  budget: ~${budget.tokens} meta tokens exceeds limit (${budget.limit})`);
  for (const f of securityWarnings) {
    const ctx = f.context === 'docs' ? ' (docs)' : '';
    lines.push(`  warning [security/${f.rule}]${ctx}: ${f.relFile}:${f.line} ${f.message}`);
  }
  for (const f of lintWarnings) lines.push(`  warning [lint/${f.rule}]: ${f.relFile}:${f.line} ${f.message}`);

  lines.push(problemCount === 0 ? 'check: clean (0 problems)' : `check: ${problemCount} problem(s)`);
  lines.push(`score: ${score}/100 (grade ${grade})`);

  return {
    found: true,
    dir,
    name: skill.name,
    tokens: skill.tokens,
    payloadTokens: skill.payloadTokens,
    payloadLines: skill.payloadLines,
    files,
    invalid,
    missing,
    securityErrors,
    securityWarnings,
    lintErrors,
    lintWarnings,
    budget,
    fixes,
    score,
    grade,
    problemCount,
    lines,
  };
}

export function searchSkills(result, query = '', options = {}) {
  const q = (query || '').trim().toLowerCase();
  const byName = new Map();
  for (const root of result.scanned) {
    if (!root.exists) continue;
    if (options.harness && options.harness !== 'all' && root.label !== options.harness) continue;
    for (const s of root.skills) {
      let entry = byName.get(s.name);
      if (!entry) {
        entry = {
          name: s.name,
          description: s.description || '',
          tokens: s.tokens,
          payloadTokens: s.payloadTokens,
          harnesses: new Set(),
          copies: [],
          hasInvalid: false,
          hasMissing: false,
        };
        byName.set(s.name, entry);
      }
      entry.harnesses.add(root.label);
      entry.copies.push({ dir: s.dir, real: safeRealpath(s.dir), hash: s.hash, root: root.rel, harness: root.label });
      if (s.problems.length) entry.hasInvalid = true;
      if (s.missing.length) entry.hasMissing = true;
      if (!entry.description && s.description) entry.description = s.description;
    }
  }

  const items = [];
  for (const entry of byName.values()) {
    const status =
      entry.copies.length === 1
        ? 'single'
        : new Set(entry.copies.map((c) => c.real)).size === 1
          ? 'linked'
          : new Set(entry.copies.map((c) => c.hash)).size === 1
            ? 'identical'
            : 'drift';
    const harnesses = [...entry.harnesses].sort();
    const haystack = `${entry.name}\n${entry.description}\n${harnesses.join(' ')}`.toLowerCase();
    if (q && !haystack.includes(q)) continue;
    items.push({
      name: entry.name,
      status,
      copies: entry.copies.length,
      harnesses,
      tokens: entry.tokens,
      payloadTokens: entry.payloadTokens,
      description: entry.description,
      hasInvalid: entry.hasInvalid,
      hasMissing: entry.hasMissing,
    });
  }
  items.sort((a, b) => a.name.localeCompare(b.name));

  const lines = [q ? `skills matching "${query}": ${items.length}` : `installed skills: ${items.length}`];
  if (items.length) {
    const namePad = Math.max(...items.map((i) => i.name.length), 10);
    for (const it of items) {
      const flags = [it.status];
      if (it.hasInvalid) flags.push('invalid');
      if (it.hasMissing) flags.push('missing');
      lines.push(
        `  ${it.name.padEnd(namePad)}  [${flags.join(',')}]  ~${String(it.tokens).padStart(3)} meta  |  ${it.harnesses.join(', ')}`,
      );
    }
  }
  return { found: items.length > 0 || !q, query, count: items.length, items, lines };
}

export function reportOverlaps(result, { threshold = DEFAULT_OVERLAP_THRESHOLD } = {}) {
  const overlaps = (result.triggerOverlaps || []).filter(
    (ov) => !isRuleIgnored(ov.a, 'trigger-overlap', result.options) && !isRuleIgnored(ov.b, 'trigger-overlap', result.options),
  );
  const lines = [`overlaps: ${overlaps.length} pair(s) (threshold: ${Math.round(threshold * 100)}%)`];
  for (const ov of overlaps) {
    const pctText = `${Math.round(ov.similarity * 100)}%`;
    lines.push(`  ${pctText.padStart(4)}  ${ov.a} <-> ${ov.b}  (shared: ${ov.shared.join(', ')})`);
  }
  if (!overlaps.length) {
    lines.push('  no overlapping skill descriptions found');
  }
  return { count: overlaps.length, threshold, overlaps, lines };
}

export function buildMatrix(result) {
  const presentRoots = result.scanned.filter((r) => r.exists && r.skills.length > 0);
  const harnessCounts = new Map();
  for (const root of presentRoots) {
    harnessCounts.set(root.label, (harnessCounts.get(root.label) || 0) + root.skills.length);
  }
  const harnesses = [...harnessCounts.keys()].sort(
    (a, b) => (harnessCounts.get(b) || 0) - (harnessCounts.get(a) || 0) || a.localeCompare(b),
  );

  const bySkill = new Map();
  for (const root of presentRoots) {
    for (const s of root.skills) {
      let rec = bySkill.get(s.name);
      if (!rec) {
        rec = { name: s.name, byHarness: new Map(), copies: [] };
        bySkill.set(s.name, rec);
      }
      rec.copies.push({ harness: root.label, skill: s, real: safeRealpath(s.dir) });
      const list = rec.byHarness.get(root.label) || [];
      list.push(s);
      rec.byHarness.set(root.label, list);
    }
  }

  const rows = [];
  for (const [name, rec] of [...bySkill.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const groups = groupByHash(rec.copies.map((c) => ({ hash: c.skill.hash, root: c.harness, mtimeMs: c.skill.mtimeMs })));
    const newestHash = groups[0]?.hash;
    const isLinked = rec.copies.length > 1 && new Set(rec.copies.map((c) => c.real)).size === 1;
    const isIdentical = rec.copies.length > 1 && new Set(rec.copies.map((c) => c.skill.hash)).size === 1;
    const cells = {};
    for (const h of harnesses) {
      const list = rec.byHarness.get(h);
      if (!list || !list.length) {
        cells[h] = '-';
        continue;
      }
      const hasIssue = list.some((s) => s.problems.length || s.missing.length);
      if (hasIssue) cells[h] = '!';
      else if (rec.copies.length === 1) cells[h] = 'ok';
      else if (isLinked) cells[h] = 'L';
      else if (isIdentical) cells[h] = '=';
      else if (list.some((s) => s.hash === newestHash)) cells[h] = '*';
      else cells[h] = '~';
    }
    rows.push({ name, cells });
  }

  const lines = [`skills matrix (${rows.length} skills x ${harnesses.length} harnesses)`];
  if (rows.length && harnesses.length) {
    const namePad = Math.max(...rows.map((r) => r.name.length), 10);
    const colWidths = harnesses.map((h) => Math.max(h.length, 3));
    const header = `  ${'skill'.padEnd(namePad)}  ${harnesses.map((h, i) => h.padEnd(colWidths[i])).join('  ')}`;
    lines.push(header);
    for (const r of rows) {
      const cols = harnesses.map((h, i) => r.cells[h].padEnd(colWidths[i]));
      lines.push(`  ${r.name.padEnd(namePad)}  ${cols.join('  ')}`);
    }
    lines.push('');
    lines.push('legend: ok single copy | L linked | = identical | * newest drift | ~ stale drift | ! invalid/missing | - absent');
  }

  return { harnesses, rows, lines };
}

function resolveTargetRoot(target, { includeGlobal = true, project = process.cwd() } = {}) {
  const table = includeGlobal === false ? PROJECT_ROOTS : [...GLOBAL_ROOTS, ...PROJECT_ROOTS];
  const matched = table.find(([label]) => label === target);
  if (matched) return expand(matched[1], project);
  return expand(target, project);
}

export function linkSkill(result, skillName, { to, prefer, dryRun = false, force = false, includeGlobal = true, project = process.cwd() } = {}) {
  if (!to) return { ok: false, error: 'missing --to <harness|dir> target for link' };
  const copies = [];
  for (const root of result.scanned) {
    if (!root.exists) continue;
    for (const s of root.skills) {
      if (s.name === skillName || s.declaredName === skillName || basename(s.dir) === skillName) {
        copies.push({ root: root.rel, label: root.label, dir: s.dir, real: safeRealpath(s.dir), mtimeMs: s.mtimeMs || 0, name: s.name });
      }
    }
  }
  if (!copies.length) return { ok: false, error: `skill "${skillName}" not found` };

  let source = null;
  if (prefer) {
    const preferTarget = safeRealpath(expand(prefer, project));
    source = copies.find(
      (c) => c.root === prefer || c.label === prefer || safeRealpath(expand(c.root, project)) === preferTarget,
    );
    if (!source) return { ok: false, error: `skill "${skillName}" not found in preferred root "${prefer}"` };
  } else {
    copies.sort((a, b) => (b.mtimeMs || 0) - (a.mtimeMs || 0));
    source = copies[0];
  }

  const targetRoot = resolveTargetRoot(to, { includeGlobal, project });
  const targetDir = join(targetRoot, source.name);
  if (safeRealpath(targetDir) === source.real) {
    return {
      ok: true,
      action: 'already_linked',
      name: source.name,
      from: targetDir,
      to: source.real,
      lines: [`${source.name}: already linked (${targetDir} -> ${source.real})`],
    };
  }

  let targetExists = false;
  try {
    lstatSync(targetDir);
    targetExists = true;
  } catch {}

  if (targetExists && !force) {
    return {
      ok: false,
      error: `target already exists at ${targetDir} (pass --force to replace)`,
    };
  }

  if (dryRun) {
    return {
      ok: true,
      action: 'would_link',
      name: source.name,
      from: targetDir,
      to: source.real,
      lines: [`would link ${source.name}: ${targetDir} -> ${source.real}`],
    };
  }

  mkdirSync(targetRoot, { recursive: true });
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  if (targetExists) {
    const backupDir = `${targetDir}.sync-bak-${process.pid}-${Date.now()}`;
    let renamed = false;
    try {
      renameSync(targetDir, backupDir);
      renamed = true;
      symlinkSync(source.real, targetDir, linkType);
      rmSync(backupDir, { recursive: true, force: true });
    } catch (err) {
      if (renamed && !existsSync(targetDir) && existsSync(backupDir)) {
        try {
          renameSync(backupDir, targetDir);
        } catch {}
      }
      return { ok: false, error: err.message };
    }
  } else {
    symlinkSync(source.real, targetDir, linkType);
  }

  return {
    ok: true,
    action: 'linked',
    name: source.name,
    from: targetDir,
    to: source.real,
    lines: [`linked ${source.name}: ${targetDir} -> ${source.real}`],
  };
}

export function unlinkSkill(skillName, { from, dryRun = false, force = false, includeGlobal = true, project = process.cwd() } = {}) {
  if (!from) return { ok: false, error: 'missing --from <harness|dir> target for unlink' };
  const targetRoot = resolveTargetRoot(from, { includeGlobal, project });
  const targetDir = join(targetRoot, skillName);
  let st;
  try {
    st = lstatSync(targetDir);
  } catch {
    return { ok: false, error: `skill "${skillName}" not found at ${targetDir}` };
  }
  const isLink = st.isSymbolicLink();
  if (!isLink && !force) {
    return {
      ok: false,
      error: `${targetDir} is a real directory, not a symlink (pass --force to remove it)`,
    };
  }
  if (dryRun) {
    return {
      ok: true,
      action: isLink ? 'would_unlink' : 'would_remove',
      name: skillName,
      path: targetDir,
      lines: [`would ${isLink ? 'unlink' : 'remove'} ${skillName}: ${targetDir}`],
    };
  }
  try {
    rmSync(targetDir, { recursive: !isLink, force: true });
  } catch (err) {
    return { ok: false, error: err.message };
  }
  return {
    ok: true,
    action: isLink ? 'unlinked' : 'removed',
    name: skillName,
    path: targetDir,
    lines: [`${isLink ? 'unlinked' : 'removed'} ${skillName}: ${targetDir}`],
  };
}

export function initTarget({ name, config = false, force = false, project = process.cwd() } = {}) {
  if (config) {
    const cfgPath = join(project, '.skills-doctor.json');
    if (existsSync(cfgPath) && !force) {
      return { ok: false, error: `${cfgPath} already exists (pass --force to overwrite)` };
    }
    const starter = {
      harness: 'all',
      budget: 4000,
      window: 200000,
      security: true,
      ignore: [],
      ignoreRules: {},
    };
    writeFileSync(cfgPath, `${JSON.stringify(starter, null, 2)}\n`);
    return { ok: true, path: cfgPath, lines: [`created ${cfgPath}`] };
  }

  const rawName = name || basename(resolve(project)).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').replace(/--+/g, '-') || 'my-skill';
  const problems = validate(rawName, rawName, 'Starter skill description');
  if (problems.length) {
    return { ok: false, error: `invalid skill name "${rawName}": ${problems.join('; ')}` };
  }

  const skillDir = join(project, rawName);
  const skillFile = join(skillDir, 'SKILL.md');
  if (existsSync(skillFile) && !force) {
    return { ok: false, error: `${skillFile} already exists (pass --force to overwrite)` };
  }

  mkdirSync(skillDir, { recursive: true });
  const content = [
    '---',
    `name: ${rawName}`,
    `description: Describe what ${rawName} does and when the agent should trigger it.`,
    '---',
    '',
    `# ${rawName}`,
    '',
    '## When to use',
    '',
    '- Add clear trigger conditions here.',
    '',
    '## Instructions',
    '',
    '1. Step-by-step workflow.',
    '',
    '## Verification',
    '',
    '- How to verify the result.',
    '',
  ].join('\n');
  writeFileSync(skillFile, content);
  return { ok: true, name: rawName, path: skillFile, lines: [`created ${skillFile}`] };
}

// ------------------------------------------------------------------- report

function pct(tokens, window) {
  return `${((tokens / window) * 100).toFixed(1)}%`;
}

function formatWindow(window) {
  if (window % 1000000 === 0) return `${window / 1000000}M`;
  if (window % 1000 === 0) return `${window / 1000}k`;
  return String(window);
}

function formatDate(ms) {
  if (!ms) return '';
  return new Date(ms).toISOString().slice(0, 10);
}

function groupByHash(copies) {
  const groups = new Map();
  for (const copy of copies) {
    const group = groups.get(copy.hash) || { hash: copy.hash, roots: [], mtimeMs: 0 };
    groups.set(copy.hash, {
      hash: copy.hash,
      roots: [...group.roots, copy.root],
      mtimeMs: Math.max(group.mtimeMs, copy.mtimeMs || 0),
    });
  }
  return [...groups.values()].sort((a, b) => b.mtimeMs - a.mtimeMs || b.roots.length - a.roots.length);
}

function classifySecurity(result) {
  if (result.options?.security === false) {
    return { securityErrors: [], securityWarnings: [] };
  }
  const active = (result.security || []).filter((s) => !s.ignored);
  if (result.options?.security === true) {
    return { securityErrors: active, securityWarnings: [] };
  }
  return {
    securityErrors: active.filter((s) => s.severity === 'high'),
    securityWarnings: active.filter((s) => s.severity === 'warn'),
  };
}

function classifyLint(result) {
  if (result.options?.lint === false) {
    return { lintErrors: [], lintWarnings: [] };
  }
  const active = (result.lint || []).filter((l) => !l.ignored);
  if (result.options?.strict === true) {
    return { lintErrors: active, lintWarnings: [] };
  }
  return { lintErrors: [], lintWarnings: active };
}

export function computeHealthScore({
  invalid = 0,
  broken = 0,
  missing = 0,
  drift = 0,
  securityErrors = 0,
  securityWarnings = 0,
  lintErrors = 0,
  lintWarnings = 0,
  budgetExceeded = false,
} = {}) {
  const penalty =
    invalid * 15 +
    broken * 10 +
    missing * 8 +
    drift * 8 +
    securityErrors * 20 +
    lintErrors * 5 +
    (budgetExceeded ? 10 : 0) +
    Math.min(25, securityWarnings * 5) +
    Math.min(20, lintWarnings * 2);
  const score = Math.max(0, Math.min(100, 100 - penalty));
  const grade =
    score >= 90 ? 'A' : score >= 80 ? 'B' : score >= 70 ? 'C' : score >= 60 ? 'D' : 'F';
  return { score, grade };
}

function summarizeIssues(result) {
  const invalid = result.invalid.filter((s) => !s.ignored);
  const missing = (result.missing || []).filter((m) => !m.ignored);
  const drift = result.duplicates.filter((d) => d.status === 'drift' && !d.ignored);
  const { securityErrors, securityWarnings } = classifySecurity(result);
  const { lintErrors, lintWarnings } = classifyLint(result);
  let count =
    invalid.length + result.broken.length + missing.length + drift.length + securityErrors.length + lintErrors.length;
  if (result.budget?.exceeded) count++;
  const { score, grade } = computeHealthScore({
    invalid: invalid.length,
    broken: result.broken.length,
    missing: missing.length,
    drift: drift.length,
    securityErrors: securityErrors.length,
    securityWarnings: securityWarnings.length,
    lintErrors: lintErrors.length,
    lintWarnings: lintWarnings.length,
    budgetExceeded: Boolean(result.budget?.exceeded),
  });
  return { invalid, missing, drift, securityErrors, securityWarnings, lintErrors, lintWarnings, count, score, grade };
}

function toRepoRelPath(absPath, project) {
  const rel = relative(project, absPath);
  if (rel && !rel.startsWith('..') && !isAbsolute(rel)) {
    return rel.replace(/\\/g, '/');
  }
  return absPath;
}

function escapeGhData(str) {
  return String(str).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
}

function escapeGhProp(str) {
  return escapeGhData(str).replace(/:/g, '%3A').replace(/,/g, '%2C');
}

function ghCommand(level, props, message) {
  const propList = Object.entries(props)
    .filter(([, v]) => v !== undefined && v !== null && v !== '')
    .map(([k, v]) => `${k}=${escapeGhProp(v)}`);
  const meta = propList.length ? ` ${propList.join(',')}` : '';
  return `::${level}${meta}::${escapeGhData(message)}`;
}

export function formatGitHubAnnotations(result) {
  const project = result.project || process.cwd();
  const { invalid, missing, drift, securityErrors, securityWarnings, lintErrors, lintWarnings } = summarizeIssues(result);
  const annotations = [];

  for (const s of invalid) {
    annotations.push(
      ghCommand(
        'error',
        { file: toRepoRelPath(s.path || join(s.dir, 'SKILL.md'), project), title: `Invalid skill (${s.name})` },
        s.problems.join('; '),
      ),
    );
  }
  for (const b of result.broken) {
    annotations.push(
      ghCommand(
        'error',
        { file: toRepoRelPath(b.path, project), title: 'Broken symlink' },
        `Dangling symlink pointing to ${b.target}`,
      ),
    );
  }
  for (const m of missing) {
    const desc = m.type === 'link' ? 'broken markdown link' : 'missing script or companion file';
    annotations.push(
      ghCommand(
        'error',
        { file: toRepoRelPath(m.path || join(m.dir, 'SKILL.md'), project), title: `Missing asset (${m.name})` },
        `References "${m.ref}" (${desc})`,
      ),
    );
  }
  for (const f of securityErrors) {
    annotations.push(
      ghCommand(
        'error',
        {
          file: toRepoRelPath(f.file, project),
          line: f.line,
          title: `Security risk [${f.rule}] (${f.name})`,
        },
        f.message,
      ),
    );
  }
  for (const f of securityWarnings) {
    annotations.push(
      ghCommand(
        'warning',
        {
          file: toRepoRelPath(f.file, project),
          line: f.line,
          title: `Security warning [${f.rule}] (${f.name})`,
        },
        f.message,
      ),
    );
  }
  for (const f of lintErrors) {
    annotations.push(
      ghCommand(
        'error',
        {
          file: toRepoRelPath(f.file, project),
          line: f.line,
          title: `Skill lint [${f.rule}] (${f.name})`,
        },
        f.message,
      ),
    );
  }
  for (const f of lintWarnings) {
    annotations.push(
      ghCommand(
        'warning',
        {
          file: toRepoRelPath(f.file, project),
          line: f.line,
          title: `Skill lint [${f.rule}] (${f.name})`,
        },
        f.message,
      ),
    );
  }
  for (const d of drift) {
    const targetPath = d.copies[0]?.path || join(d.copies[0]?.dir || '', 'SKILL.md');
    annotations.push(
      ghCommand(
        'error',
        { file: toRepoRelPath(targetPath, project), title: `Skill drift (${d.name})` },
        `Skill "${d.name}" has ${d.copies.length} diverged copies across roots`,
      ),
    );
  }
  if (result.budget?.exceeded) {
    annotations.push(
      ghCommand(
        'error',
        { title: 'Token budget exceeded' },
        `Metadata token cost (~${result.budget.tokens}) exceeds limit (${result.budget.limit})`,
      ),
    );
  }

  return annotations;
}

export function formatGitHubSummary(result, problemCount, warningCount) {
  const catalog = result.catalog || result.cmd;
  const window = result.window || DEFAULT_WINDOW;
  const windowLabel = formatWindow(window);
  const budgetText = !result.budget
    ? 'n/a'
    : result.budget.exceeded
      ? `exceeded (${result.budget.tokens} / ${result.budget.limit})`
      : `within limit (${result.budget.tokens} / ${result.budget.limit})`;

  const { invalid, missing, drift, securityErrors, securityWarnings, lintErrors, lintWarnings, score, grade } =
    summarizeIssues(result);
  const totalWarnings = warningCount ?? securityWarnings.length;
  const lintWarningCount = lintWarnings.length;

  const lines = [
    '## agent-skills-doctor',
    '',
    problemCount === 0
      ? `Status: **Clean** (0 problems${totalWarnings || lintWarningCount ? `, ${totalWarnings + lintWarningCount} warning(s)` : ''})`
      : `Status: **Failed** (${problemCount} problem(s)${totalWarnings || lintWarningCount ? `, ${totalWarnings + lintWarningCount} warning(s)` : ''})`,
    '',
    '| Metric | Value |',
    '|---|---|',
    `| Health Score | ${score}/100 (${grade}) |`,
    `| Harness | \`${catalog.harness || 'command-code'}\` |`,
    `| Skills Loaded | ${catalog.count} |`,
    `| Metadata Tokens | ~${catalog.tokens} (${pct(catalog.tokens, window)} of ${windowLabel}) |`,
    `| Full Payload Tokens | ~${catalog.payloadTokens} |`,
    `| Budget | ${budgetText} |`,
    `| Problems | ${problemCount} |`,
    `| Security Warnings | ${totalWarnings} |`,
    `| Lint Warnings | ${lintWarningCount} |`,
  ];

  const project = result.project || process.cwd();
  const items = [];
  for (const s of invalid) items.push(`- **invalid** \`${s.name}\` (${toRepoRelPath(s.dir, project)}): ${s.problems.join('; ')}`);
  for (const b of result.broken) items.push(`- **broken** \`${toRepoRelPath(b.path, project)}\` -> \`${b.target}\``);
  for (const m of missing) items.push(`- **missing** \`${m.name}\` (${toRepoRelPath(m.dir, project)}): \`${m.ref}\``);
  for (const f of securityErrors) {
    const ctx = f.context === 'docs' ? ' (docs)' : '';
    items.push(`- **security [${f.rule}]${ctx}** \`${toRepoRelPath(f.file, project)}:${f.line}\`: ${f.message}`);
  }
  for (const f of securityWarnings) {
    const ctx = f.context === 'docs' ? ' (docs)' : '';
    items.push(`- **warning [${f.rule}]${ctx}** \`${toRepoRelPath(f.file, project)}:${f.line}\`: ${f.message}`);
  }
  for (const f of lintErrors) items.push(`- **lint [${f.rule}]** \`${toRepoRelPath(f.file, project)}:${f.line}\`: ${f.message}`);
  for (const f of lintWarnings) items.push(`- **lint warning [${f.rule}]** \`${toRepoRelPath(f.file, project)}:${f.line}\`: ${f.message}`);
  for (const d of drift) items.push(`- **drift** \`${d.name}\` (${d.copies.length} copies diverged)`);
  if (result.budget?.exceeded) items.push(`- **budget** ~${result.budget.tokens} tokens exceeds limit ${result.budget.limit}`);

  if (items.length) {
    lines.push('', '### Findings', '');
    lines.push(...items.slice(0, 25));
    if (items.length > 25) lines.push(`- ... (+${items.length - 25} more)`);
  }

  return lines.join('\n');
}

export function formatSarif(result) {
  const project = result.project || process.cwd();
  const { invalid, missing, drift, securityErrors, securityWarnings, lintErrors, lintWarnings } = summarizeIssues(result);
  const rules = new Map();
  const results = [];

  const ensureRule = (id, shortDescription, defaultLevel = 'error') => {
    if (!rules.has(id)) {
      rules.set(id, {
        id,
        shortDescription: { text: shortDescription },
        defaultConfiguration: { level: defaultLevel },
      });
    }
  };

  const addResult = (ruleId, level, text, absPath, line = 1) => {
    const loc = absPath
      ? [
          {
            physicalLocation: {
              artifactLocation: { uri: toRepoRelPath(absPath, project) },
              region: { startLine: Math.max(1, line || 1) },
            },
          },
        ]
      : undefined;
    const entry = { ruleId, level, message: { text } };
    if (loc) entry.locations = loc;
    results.push(entry);
  };

  for (const s of invalid) {
    ensureRule('invalid-skill', 'Invalid skill frontmatter or directory name', 'error');
    addResult('invalid-skill', 'error', `${s.name}: ${s.problems.join('; ')}`, s.path || join(s.dir, 'SKILL.md'), 1);
  }
  for (const b of result.broken) {
    ensureRule('broken-symlink', 'Dangling skill symlink', 'error');
    addResult('broken-symlink', 'error', `Dangling symlink pointing to ${b.target}`, b.path, 1);
  }
  for (const m of missing) {
    ensureRule('missing-asset', 'Referenced companion asset or script not found', 'error');
    addResult('missing-asset', 'error', `References "${m.ref}" (${m.type})`, m.path || join(m.dir, 'SKILL.md'), 1);
  }
  for (const f of securityErrors) {
    ensureRule(`security/${f.rule}`, f.message, 'error');
    addResult(`security/${f.rule}`, 'error', `${f.name}: ${f.message}`, f.file, f.line);
  }
  for (const f of securityWarnings) {
    ensureRule(`security/${f.rule}`, f.message, 'warning');
    addResult(`security/${f.rule}`, 'warning', `${f.name}: ${f.message}`, f.file, f.line);
  }
  for (const f of lintErrors) {
    ensureRule(`lint/${f.rule}`, f.message, 'error');
    addResult(`lint/${f.rule}`, 'error', `${f.name}: ${f.message}`, f.file, f.line);
  }
  for (const f of lintWarnings) {
    ensureRule(`lint/${f.rule}`, f.message, 'warning');
    addResult(`lint/${f.rule}`, 'warning', `${f.name}: ${f.message}`, f.file, f.line);
  }
  for (const d of drift) {
    ensureRule('skill-drift', 'Skill has copies with diverged content across roots', 'error');
    const targetPath = d.copies[0]?.path || join(d.copies[0]?.dir || '', 'SKILL.md');
    addResult('skill-drift', 'error', `Skill "${d.name}" has ${d.copies.length} diverged copies`, targetPath, 1);
  }
  if (result.budget?.exceeded) {
    ensureRule('token-budget', 'Skill catalog metadata exceeds configured token budget', 'error');
    addResult(
      'token-budget',
      'error',
      `Metadata token cost (~${result.budget.tokens}) exceeds limit (${result.budget.limit})`,
      null,
      1,
    );
  }

  return {
    $schema: 'https://raw.githubusercontent.com/oasis-tcs/sarif-spec/main/sarif-2.1/schema/sarif-schema-2.1.0.json',
    version: '2.1.0',
    runs: [
      {
        tool: {
          driver: {
            name: 'agent-skills-doctor',
            version: getVersion(),
            rules: [...rules.values()],
          },
        },
        results,
      },
    ],
  };
}

function summarizeByRule(items) {
  const counts = new Map();
  for (const item of items) {
    counts.set(item.rule, (counts.get(item.rule) || 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([rule, count]) => `${rule} (${count})`)
    .join(', ');
}

function report(result) {
  const lines = [];
  const scanned = result.scanned.filter((r) => r.exists);
  const absent = result.scanned.length - scanned.length;
  const { invalid, missing, drift, securityErrors, securityWarnings, lintErrors, lintWarnings, count, score, grade } =
    summarizeIssues(result);
  const identical = result.duplicates.filter((d) => d.status === 'identical');
  const linked = result.duplicates.filter((d) => d.status === 'linked');

  lines.push('skills-doctor');
  lines.push('');
  lines.push(`roots: ${scanned.length} present, ${absent} absent`);
  const widest = Math.max(...scanned.map((r) => r.rel.length), 10);
  for (const root of scanned.slice().sort((a, b) => b.skills.length - a.skills.length)) {
    if (!root.skills.length) continue;
    const detail = root.linkedDirs ? `${root.realDirs} dirs + ${root.linkedDirs} symlinks` : 'all dirs';
    lines.push(`  ${root.rel.padEnd(widest)}  ${String(root.skills.length).padStart(3)} skills  (${detail})`);
  }

  const catalog = result.catalog || result.cmd;
  const catalogTitle =
    catalog.harness === 'command-code' || !catalog.harness
      ? 'Command Code catalog'
      : catalog.harness === 'all'
        ? 'Skills catalog (all harnesses)'
        : `Skills catalog (${catalog.harness})`;
  const visibleRoots =
    catalog.harness === 'all' ? catalog.roots.filter((r) => r.exists) : catalog.roots;

  lines.push('');
  lines.push(catalogTitle);
  for (const root of visibleRoots) {
    lines.push(`  ${root.exists ? `${root.skills.length} skills` : 'absent'}  ${root.rel}`);
  }
  const window = result.window || DEFAULT_WINDOW;
  const windowLabel = formatWindow(window);
  const avgPayload = catalog.count ? Math.round(catalog.payloadTokens / catalog.count) : 0;
  lines.push(
    `  loads ${catalog.count} skills: ~${catalog.tokens} tokens metadata (${pct(catalog.tokens, window)} of a ${windowLabel} window) | ~${catalog.payloadTokens} tokens full payload (~${avgPayload} avg/skill)`,
  );
  if (result.budget) {
    if (result.budget.exceeded) {
      lines.push(`  budget exceeded: ~${result.budget.tokens} tokens (limit: ${result.budget.limit})`);
    } else {
      lines.push(`  budget check: ~${result.budget.tokens} / ${result.budget.limit} tokens (within limit)`);
    }
  }

  if (catalog.shadowed.length) {
    lines.push(`  shadowed: ${catalog.shadowed.length}`);
    for (const s of catalog.shadowed) lines.push(`    ${s.name}: keeps ${s.kept}, drops ${s.dropped}`);
  }

  if (!result.options?.harness && result.harnesses?.length > 1) {
    lines.push('');
    lines.push(`per-harness footprint (${windowLabel} window):`);
    const hPad = Math.max(...result.harnesses.map((h) => h.harness.length), 10);
    for (const h of result.harnesses) {
      lines.push(
        `  ${h.harness.padEnd(hPad)}  ${String(h.count).padStart(3)} skills  ~${String(h.tokens).padStart(5)} meta (${pct(h.tokens, window).padStart(5)})  |  ~${String(h.payloadTokens).padStart(6)} payload`,
      );
    }
  }

  if (result.options?.top && catalog.topSkills?.length) {
    const isPayload = result.options?.by === 'payload';
    const sorted = [...catalog.topSkills].sort((a, b) =>
      isPayload ? b.payloadTokens - a.payloadTokens : b.tokens - a.tokens,
    );
    const n = Math.min(result.options.top, sorted.length);
    lines.push('');
    lines.push(`top ${n} skills by ${isPayload ? 'activation payload' : 'catalog metadata'} token cost:`);
    const namePad = Math.max(...sorted.slice(0, n).map((s) => s.name.length), 10);
    for (let i = 0; i < n; i++) {
      const s = sorted[i];
      lines.push(
        `  ${String(i + 1).padStart(2)}. ${s.name.padEnd(namePad)}  ~${String(s.tokens).padStart(4)} metadata  |  ~${String(s.payloadTokens).padStart(5)} payload tokens (${s.payloadChars} chars)`,
      );
    }
  }

  if (result.fixes?.length) {
    lines.push('');
    lines.push(`fixes applied: ${result.fixes.length}`);
    for (const f of result.fixes) {
      if (f.type === 'rename') lines.push(`  renamed directory ${f.from} -> ${f.name}`);
      if (f.type === 'remove_broken') lines.push(`  removed broken symlink ${f.path}`);
      if (f.type === 'chmod') lines.push(`  chmod +x ${f.path}`);
      if (f.type === 'windows_path') lines.push(`  normalized windows paths in ${f.path}`);
    }
  }

  if (result.syncs?.length) {
    const label = result.options?.dryRun ? 'sync preview (dry-run)' : 'sync applied';
    lines.push('');
    lines.push(`${label}: ${result.syncs.length}`);
    for (const s of result.syncs) {
      if (s.action === 'error') lines.push(`  error ${s.name}: ${s.from} -> ${s.to} (${s.error})`);
      else if (s.action === 'skipped_drift') lines.push(`  skipped ${s.name}: ${s.copies} drifted copies (pass without --safe to overwrite)`);
      else if (s.action === 'copied' || s.action === 'would_copy') lines.push(`  ${s.action === 'copied' ? 'copied' : 'would copy'} ${s.name}: ${s.to} -> ${s.from}`);
      else lines.push(`  ${s.name}: ${s.from} -> ${s.to}`);
    }
  }

  const issues = [];
  if (invalid.length) {
    issues.push(`invalid: ${invalid.length} skill(s) the harness skips`);
    for (const s of invalid) issues.push(`    ${s.dir}: ${s.problems.join('; ')}`);
  }
  if (result.broken.length) {
    issues.push(`broken: ${result.broken.length} dangling symlink(s)`);
    for (const b of result.broken) issues.push(`    ${b.path} -> ${b.target}`);
  }
  if (missing.length) {
    issues.push(`missing: ${missing.length} referenced companion asset(s) not found on disk`);
    for (const m of missing) {
      const desc = m.type === 'link' ? 'broken markdown link' : 'missing script or companion file';
      issues.push(`    ${m.dir}: references "${m.ref}" (${desc})`);
    }
  }
  if (securityErrors.length) {
    issues.push(`security: ${securityErrors.length} security risk(s) detected`);
    for (const f of securityErrors) {
      const ctx = f.context === 'docs' ? ' (docs)' : '';
      issues.push(`    ${f.file}:${f.line} [${f.rule}]${ctx}: ${f.message}`);
    }
  }
  if (lintErrors.length) {
    issues.push(`lint: ${lintErrors.length} quality lint issue(s)`);
    for (const f of lintErrors) {
      issues.push(`    ${f.file}:${f.line} [${f.rule}]: ${f.message}`);
    }
  }
  if (drift.length) {
    issues.push(`drift: ${drift.length} skill(s) have copies with different content`);
    for (const d of drift) {
      issues.push(`    ${d.name} (${d.copies.length} copies)`);
      const groups = groupByHash(d.copies);
      const maxMtime = Math.max(...groups.map((g) => g.mtimeMs));
      const minMtime = Math.min(...groups.map((g) => g.mtimeMs));
      const showNewest = groups.length > 1 && maxMtime - minMtime > 1000;
      for (const group of groups) {
        const meta = [group.hash.slice(0, 8)];
        const date = formatDate(group.mtimeMs);
        if (date) meta.push(date);
        if (showNewest && group.mtimeMs === maxMtime) meta.push('newest');
        issues.push(`      [${group.roots.length}] ${group.roots.join(', ')} (${meta.join(', ')})`);
      }
    }
  }
  if (result.budget?.exceeded) {
    issues.push(`budget: metadata token cost (~${result.budget.tokens}) exceeds limit (${result.budget.limit})`);
  }

  lines.push('');
  if (!count) {
    lines.push(`skills-doctor: no problems found | score: ${score}/100 (grade ${grade})`);
  } else {
    lines.push(`skills-doctor: ${count} problem(s) | score: ${score}/100 (grade ${grade})`);
    for (const issue of issues) lines.push(`  ${issue}`);
  }

  if (securityWarnings.length) {
    lines.push('');
    lines.push(`warnings: ${securityWarnings.length} security warning(s) (pass --security to fail on warnings)`);
    if (securityWarnings.length > 5) {
      lines.push(`  by rule: ${summarizeByRule(securityWarnings)}`);
    }
    for (const f of securityWarnings) {
      const ctx = f.context === 'docs' ? ' (docs)' : '';
      lines.push(`  ${f.file}:${f.line} [${f.rule}]${ctx}: ${f.message}`);
    }
  }

  if (lintWarnings.length) {
    lines.push('');
    lines.push(`lint warnings: ${lintWarnings.length} quality warning(s) (pass --strict to fail on warnings)`);
    if (lintWarnings.length > 5) {
      lines.push(`  by rule: ${summarizeByRule(lintWarnings)}`);
    }
    const preview = lintWarnings.slice(0, 15);
    for (const f of preview) {
      lines.push(`  ${f.file}:${f.line} [${f.rule}]: ${f.message}`);
    }
    if (lintWarnings.length > preview.length) {
      lines.push(`  ... (+${lintWarnings.length - preview.length} more; run with --json or inspect <skill> to view all)`);
    }
  }

  const inlineSuppressed =
    (result.security || []).filter((f) => f.suppressedBy === 'inline').length +
    (result.lint || []).filter((f) => f.suppressedBy === 'inline').length;
  if (result.baseline?.active) {
    lines.push('');
    lines.push(`baseline: ${result.baseline.suppressed} finding(s) suppressed (${result.baseline.path})`);
  }
  if (inlineSuppressed) {
    lines.push(`inline suppressed: ${inlineSuppressed} finding(s) via skills-doctor-ignore comment`);
  }

  lines.push('');
  lines.push(`info: ${identical.length} skill(s) identical across roots, ${linked.length} reached through a symlink`);
  if (linked.length) lines.push(`  linked: ${linked.map((d) => d.name).join(', ')}`);

  return { text: lines.join('\n'), problems: issues };
}

// --------------------------------------------------------------------- main

function help() {
  return [
    'usage: skills-doctor [options]',
    '       skills-doctor check [path...] [options]',
    '       skills-doctor inspect <skill> [options]',
    '       skills-doctor diff <skill> [options]',
    '       skills-doctor search [query] [options]',
    '       skills-doctor list [query] [options]',
    '       skills-doctor matrix [options]',
    '       skills-doctor overlaps [options]',
    '       skills-doctor rules [options]',
    '       skills-doctor link <skill> --to <harness|dir> [options]',
    '       skills-doctor unlink <skill> --from <harness|dir> [options]',
    '       skills-doctor lock [--out <file>] [options]',
    '       skills-doctor verify [--lock <file>] [options]',
    '       skills-doctor init [name] [options]',
    '',
    'Health check, linter, and token auditor for agent skills across every harness root.',
    '',
    'Options:',
    '  --fix                   repair safe issues (rename folders, remove broken links, chmod +x, windows paths)',
    '  --sync                  replace duplicate/stale skill copies with symlinks (or copies with --mode copy)',
    '  --mode <symlink|copy>   sync strategy for --sync (default: symlink)',
    '  --safe                  with --sync, only sync identical copies (skip drifted copies)',
    '  --prefer <root>         preferred source root for --sync or link (e.g. ~/.agents/skills or agents)',
    '  --to <harness|dir>      target harness or directory for link subcommand',
    '  --from <harness|dir>    target harness or directory for unlink subcommand',
    '  --force                 overwrite existing target in link/init, or remove real dir in unlink',
    '  --dry-run               preview --sync, link, or unlink changes without modifying files',
    '  --harness <name>        audit catalog/budget for a specific harness (e.g. claude-code, cursor, all)',
    '  --budget <n>            fail with exit code 1 if metadata exceeds token limit',
    '  --window <n>            context window size for percentage display (default: 200000)',
    '  --top <n>               display top N skills by token cost',
    '  --by <metric>           metric to sort top skills by: catalog (default) or payload',
    '  --max-lines <n>         line limit before bloat lint warning (default: 500)',
    '  --overlap-threshold <n> description overlap threshold 0-1 (default: 0.5)',
    '  --strict                fail with exit code 1 on quality lint warnings (or added skills in verify)',
    '  --no-lint               skip quality lint checks',
    '  --security              fail on security warnings (e.g. curl | sh) in addition to high-severity risks',
    '  --no-security           skip security scan of skill files and scripts',
    '  --format <fmt>          output format: text (default), json, md, github, or sarif',
    '  --json                  machine-readable output (alias for --format json)',
    '  --baseline [file]       ignore findings recorded in baseline JSON (default: .skills-doctor.baseline.json)',
    '  --update-baseline       write current findings to baseline JSON and exit 0',
    '  --out <file>            output path for lock subcommand (default: .skills-doctor.lock.json)',
    '  --lock <file>           lockfile path for verify subcommand (default: .skills-doctor.lock.json)',
    '  --project <dir>         directory to resolve project roots against (default: cwd)',
    '  --no-global             skip user-level global roots',
    '  --no-project            skip project-level roots',
    '  --root <dir>            extra root to scan (repeatable)',
    '  --skill <name>          only report/sync specific skill(s) (repeatable)',
    '  --rule <rule>           only report specific security or lint rule(s) (repeatable)',
    '  --ignore <name>         ignore all issues for a skill (repeatable)',
    '  --ignore-rule <rule>    ignore a specific security or lint rule globally (repeatable)',
    '  --config                with init, generate a starter .skills-doctor.json file',
    '  -v, --version           show version number',
    '  -h, --help              show this help text',
    '',
    'Config:',
    '  Reads optional .skills-doctor.json from the project directory (CLI flags override).',
    '  Inline comments supported: skills-doctor-ignore, skills-doctor-ignore-next-line, skills-doctor-ignore-file.',
    '',
    'exit: 0 clean, 1 problems found, 2 usage error',
  ].join('\n');
}

export function loadConfig(project) {
  const cfgPath = join(project, '.skills-doctor.json');
  if (!existsSync(cfgPath)) return {};
  let raw;
  try {
    raw = JSON.parse(readFileSync(cfgPath, 'utf8'));
  } catch (err) {
    return { error: `invalid .skills-doctor.json: ${err.message}` };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: 'invalid .skills-doctor.json: expected a JSON object' };
  }
  const cfg = {};
  if (raw.ignore !== undefined) {
    if (!Array.isArray(raw.ignore) || raw.ignore.some((v) => typeof v !== 'string')) {
      return { error: 'invalid .skills-doctor.json: "ignore" must be an array of strings' };
    }
    cfg.ignore = raw.ignore;
  }
  if (raw.ignoreRules !== undefined) {
    if (!raw.ignoreRules || typeof raw.ignoreRules !== 'object' || Array.isArray(raw.ignoreRules)) {
      return { error: 'invalid .skills-doctor.json: "ignoreRules" must be an object mapping skill names to rule arrays' };
    }
    for (const [k, v] of Object.entries(raw.ignoreRules)) {
      if (!Array.isArray(v) || v.some((r) => typeof r !== 'string')) {
        return { error: `invalid .skills-doctor.json: "ignoreRules.${k}" must be an array of strings` };
      }
    }
    cfg.skillIgnoreRules = raw.ignoreRules;
  }
  if (raw.roots !== undefined) {
    if (!Array.isArray(raw.roots) || raw.roots.some((v) => typeof v !== 'string')) {
      return { error: 'invalid .skills-doctor.json: "roots" must be an array of strings' };
    }
    cfg.roots = raw.roots;
  }
  if (raw.budget !== undefined) {
    if (!Number.isInteger(raw.budget) || raw.budget < 0) {
      return { error: 'invalid .skills-doctor.json: "budget" must be a non-negative integer' };
    }
    cfg.budget = raw.budget;
  }
  if (raw.window !== undefined) {
    if (!Number.isInteger(raw.window) || raw.window < 1) {
      return { error: 'invalid .skills-doctor.json: "window" must be a positive integer' };
    }
    cfg.window = raw.window;
  }
  if (raw.top !== undefined) {
    if (!Number.isInteger(raw.top) || raw.top < 1) {
      return { error: 'invalid .skills-doctor.json: "top" must be a positive integer' };
    }
    cfg.top = raw.top;
  }
  if (raw.maxLines !== undefined) {
    if (!Number.isInteger(raw.maxLines) || raw.maxLines < 1) {
      return { error: 'invalid .skills-doctor.json: "maxLines" must be a positive integer' };
    }
    cfg.maxLines = raw.maxLines;
  }
  if (raw.overlapThreshold !== undefined) {
    if (typeof raw.overlapThreshold !== 'number' || isNaN(raw.overlapThreshold) || raw.overlapThreshold <= 0 || raw.overlapThreshold > 1) {
      return { error: 'invalid .skills-doctor.json: "overlapThreshold" must be a number in (0, 1]' };
    }
    cfg.overlapThreshold = raw.overlapThreshold;
  }
  if (raw.by !== undefined) {
    if (raw.by !== 'catalog' && raw.by !== 'payload') {
      return { error: 'invalid .skills-doctor.json: "by" must be "catalog" or "payload"' };
    }
    cfg.by = raw.by;
  }
  if (raw.harness !== undefined) {
    if (typeof raw.harness !== 'string' || !VALID_HARNESSES.has(raw.harness)) {
      return { error: `invalid .skills-doctor.json: unknown harness "${raw.harness}"` };
    }
    cfg.harness = raw.harness;
  }
  if (raw.noGlobal !== undefined) {
    if (typeof raw.noGlobal !== 'boolean') {
      return { error: 'invalid .skills-doctor.json: "noGlobal" must be a boolean' };
    }
    cfg.noGlobal = raw.noGlobal;
  }
  if (raw.noProject !== undefined) {
    if (typeof raw.noProject !== 'boolean') {
      return { error: 'invalid .skills-doctor.json: "noProject" must be a boolean' };
    }
    cfg.noProject = raw.noProject;
  }
  if (raw.security !== undefined) {
    if (typeof raw.security !== 'boolean') {
      return { error: 'invalid .skills-doctor.json: "security" must be a boolean' };
    }
    cfg.security = raw.security;
  }
  if (raw.lint !== undefined) {
    if (typeof raw.lint !== 'boolean') {
      return { error: 'invalid .skills-doctor.json: "lint" must be a boolean' };
    }
    cfg.lint = raw.lint;
  }
  if (raw.strict !== undefined) {
    if (typeof raw.strict !== 'boolean') {
      return { error: 'invalid .skills-doctor.json: "strict" must be a boolean' };
    }
    cfg.strict = raw.strict;
  }
  if (raw.safe !== undefined) {
    if (typeof raw.safe !== 'boolean') {
      return { error: 'invalid .skills-doctor.json: "safe" must be a boolean' };
    }
    cfg.safe = raw.safe;
  }
  if (raw.format !== undefined) {
    if (!['text', 'json', 'md', 'markdown', 'github', 'sarif'].includes(raw.format)) {
      return { error: 'invalid .skills-doctor.json: "format" must be "text", "json", "md", "github", or "sarif"' };
    }
    cfg.format = raw.format === 'markdown' ? 'md' : raw.format;
  }
  if (raw.baseline !== undefined) {
    if (typeof raw.baseline !== 'string' && typeof raw.baseline !== 'boolean') {
      return { error: 'invalid .skills-doctor.json: "baseline" must be a boolean or file path string' };
    }
    cfg.baseline = raw.baseline;
  }
  return cfg;
}

function parseArgs(argv) {
  const options = { extraRoots: [], ignore: [], ignoreRules: [], onlyRules: [], skills: [], targetPaths: [] };
  const nextVal = (i, flag) => {
    const val = argv[i + 1];
    if (val === undefined || val === '' || val.startsWith('-')) {
      return { error: `missing value for ${flag}` };
    }
    return { val };
  };
  const nextInt = (i, flag, min) => {
    const raw = argv[i + 1];
    if (raw === undefined || raw === '') return { error: `missing value for ${flag}` };
    const num = Number(raw);
    if (!Number.isInteger(num) || num < min) {
      return { error: `invalid ${flag} value: ${raw} (expected integer >= ${min})` };
    }
    return { val: num };
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if ((arg === 'diff' || arg === 'inspect' || arg === 'link' || arg === 'unlink') && !options.command) {
      const target = argv[++i];
      if (!target || target.startsWith('-')) return { error: `missing skill name for ${arg}` };
      options.command = arg;
      options.targetSkill = target;
    }
    else if (arg === 'check' && !options.command) {
      options.command = 'check';
      while (argv[i + 1] && !argv[i + 1].startsWith('-')) {
        options.targetPaths.push(argv[++i]);
      }
      if (!options.targetPaths.length) options.targetPaths.push('.');
      options.targetPath = options.targetPaths[0];
    }
    else if ((arg === 'search' || arg === 'list') && !options.command) {
      options.command = 'search';
      const next = argv[i + 1];
      if (next && !next.startsWith('-')) {
        options.query = next;
        i++;
      } else {
        options.query = '';
      }
    }
    else if ((arg === 'matrix' || arg === 'overlaps' || arg === 'rules' || arg === 'lock' || arg === 'verify') && !options.command) {
      options.command = arg;
    }
    else if (arg === 'init' && !options.command) {
      options.command = 'init';
      const next = argv[i + 1];
      if (next && !next.startsWith('-')) {
        options.initName = next;
        i++;
      }
    }
    else if (arg === '--json') options.json = true;
    else if (arg === '--security') options.security = true;
    else if (arg === '--no-security') options.security = false;
    else if (arg === '--strict') options.strict = true;
    else if (arg === '--no-lint') options.lint = false;
    else if (arg === '--safe') options.safe = true;
    else if (arg === '--force') options.force = true;
    else if (arg === '--config') options.initConfig = true;
    else if (arg === '--update-baseline') options.updateBaseline = true;
    else if (arg === '--baseline') {
      const next = argv[i + 1];
      if (next && !next.startsWith('-')) {
        options.baseline = next;
        i++;
      } else {
        options.baseline = true;
      }
    }
    else if (arg === '--out') {
      const res = nextVal(i, '--out');
      if (res.error) return res;
      options.outPath = res.val;
      i++;
    }
    else if (arg === '--lock') {
      const res = nextVal(i, '--lock');
      if (res.error) return res;
      options.lockPath = res.val;
      i++;
    }
    else if (arg === '--mode') {
      const res = nextVal(i, '--mode');
      if (res.error) return res;
      if (res.val !== 'symlink' && res.val !== 'copy') {
        return { error: `invalid --mode value: ${res.val} (expected "symlink" or "copy")` };
      }
      options.syncMode = res.val;
      i++;
    }
    else if (arg === '--format') {
      const res = nextVal(i, '--format');
      if (res.error) return res;
      if (!['text', 'json', 'md', 'markdown', 'github', 'sarif'].includes(res.val)) {
        return { error: `invalid --format value: ${res.val} (expected "text", "json", "md", "github", or "sarif")` };
      }
      options.format = res.val === 'markdown' ? 'md' : res.val;
      i++;
    }
    else if (arg === '--fix') options.fix = true;
    else if (arg === '--sync') options.sync = true;
    else if (arg === '--dry-run') options.dryRun = true;
    else if (arg === '--prefer') {
      const res = nextVal(i, '--prefer');
      if (res.error) return res;
      options.prefer = res.val;
      i++;
    }
    else if (arg === '--to') {
      const res = nextVal(i, '--to');
      if (res.error) return res;
      options.to = res.val;
      i++;
    }
    else if (arg === '--from') {
      const res = nextVal(i, '--from');
      if (res.error) return res;
      options.from = res.val;
      i++;
    }
    else if (arg === '--harness') {
      const res = nextVal(i, '--harness');
      if (res.error) return res;
      if (!VALID_HARNESSES.has(res.val)) {
        return { error: `unknown --harness value: ${res.val} (valid: ${[...VALID_HARNESSES].join(', ')})` };
      }
      options.harness = res.val;
      i++;
    }
    else if (arg === '--no-global') options.includeGlobal = false;
    else if (arg === '--no-project') options.includeProject = false;
    else if (arg === '--project') {
      const res = nextVal(i, '--project');
      if (res.error) return res;
      options.project = res.val;
      i++;
    }
    else if (arg === '--budget') {
      const res = nextInt(i, '--budget', 0);
      if (res.error) return res;
      options.budget = res.val;
      i++;
    }
    else if (arg === '--window') {
      const res = nextInt(i, '--window', 1);
      if (res.error) return res;
      options.window = res.val;
      i++;
    }
    else if (arg === '--top') {
      const res = nextInt(i, '--top', 1);
      if (res.error) return res;
      options.top = res.val;
      i++;
    }
    else if (arg === '--max-lines') {
      const res = nextInt(i, '--max-lines', 1);
      if (res.error) return res;
      options.maxLines = res.val;
      i++;
    }
    else if (arg === '--overlap-threshold') {
      const res = nextVal(i, '--overlap-threshold');
      if (res.error) return res;
      const num = Number(res.val);
      if (isNaN(num) || num <= 0 || num > 1) {
        return { error: `invalid --overlap-threshold value: ${res.val} (expected number in (0, 1])` };
      }
      options.overlapThreshold = num;
      i++;
    }
    else if (arg === '--by') {
      const res = nextVal(i, '--by');
      if (res.error) return res;
      if (res.val !== 'catalog' && res.val !== 'payload') {
        return { error: `invalid --by value: ${res.val} (expected "catalog" or "payload")` };
      }
      options.by = res.val;
      i++;
    }
    else if (arg === '--root') {
      const res = nextVal(i, '--root');
      if (res.error) return res;
      options.extraRoots.push(res.val);
      i++;
    }
    else if (arg === '--skill') {
      const res = nextVal(i, '--skill');
      if (res.error) return res;
      options.skills.push(res.val);
      i++;
    }
    else if (arg === '--rule') {
      const res = nextVal(i, '--rule');
      if (res.error) return res;
      options.onlyRules.push(res.val);
      i++;
    }
    else if (arg === '--ignore') {
      const res = nextVal(i, '--ignore');
      if (res.error) return res;
      options.ignore.push(res.val);
      i++;
    }
    else if (arg === '--ignore-rule') {
      const res = nextVal(i, '--ignore-rule');
      if (res.error) return res;
      options.ignoreRules.push(res.val);
      i++;
    }
    else if (arg === '--version' || arg === '-v') options.version = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else return { error: `unknown argument: ${arg}` };
  }
  if (options.json && options.format && options.format !== 'json') {
    return { error: `cannot combine --json with --format ${options.format}` };
  }
  if (options.command === 'link' && !options.to) {
    return { error: 'missing --to <harness|dir> for link' };
  }
  if (options.command === 'unlink' && !options.from) {
    return { error: 'missing --from <harness|dir> for unlink' };
  }
  return options;
}

function mergeOptions(config, cli) {
  const format = cli.format ?? (cli.json ? 'json' : config.format || 'text');
  return {
    ...cli,
    ignore: [...new Set([...(config.ignore || []), ...cli.ignore])],
    ignoreRules: [...new Set(cli.ignoreRules || [])],
    onlyRules: [...new Set(cli.onlyRules || [])],
    skills: [...new Set(cli.skills || [])],
    skillIgnoreRules: config.skillIgnoreRules || {},
    extraRoots: [...new Set([...(config.roots || []), ...cli.extraRoots])],
    budget: cli.budget ?? config.budget,
    window: cli.window ?? config.window,
    top: cli.top ?? config.top,
    maxLines: cli.maxLines ?? config.maxLines,
    overlapThreshold: cli.overlapThreshold ?? config.overlapThreshold,
    by: cli.by ?? config.by,
    harness: cli.harness ?? config.harness,
    baseline: cli.baseline !== undefined ? cli.baseline : config.baseline,
    security: cli.security !== undefined ? cli.security : config.security,
    lint: cli.lint !== undefined ? cli.lint : config.lint,
    strict: cli.strict !== undefined ? cli.strict : config.strict,
    safe: cli.safe !== undefined ? cli.safe : config.safe,
    format,
    json: cli.json || format === 'json',
    includeGlobal: cli.includeGlobal !== undefined ? cli.includeGlobal : config.noGlobal ? false : undefined,
    includeProject: cli.includeProject !== undefined ? cli.includeProject : config.noProject ? false : undefined,
  };
}

function writeGitHubFiles(result, problemCount, warningCount, lintWarningCount = 0, score = 100, grade = 'A') {
  const catalog = result.catalog || result.cmd;
  if (process.env.GITHUB_STEP_SUMMARY) {
    try {
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${formatGitHubSummary(result, problemCount, warningCount)}\n`);
    } catch {}
  }
  if (process.env.GITHUB_OUTPUT) {
    const outLines = [
      `problem-count=${problemCount}`,
      `skills-count=${catalog.count}`,
      `metadata-tokens=${catalog.tokens}`,
      `payload-tokens=${catalog.payloadTokens}`,
      `security-warnings=${warningCount}`,
      `lint-warnings=${lintWarningCount}`,
      `health-score=${score}`,
      `health-grade=${grade}`,
    ].join('\n');
    try {
      appendFileSync(process.env.GITHUB_OUTPUT, `${outLines}\n`);
    } catch {}
  }
}

function main(argv) {
  const cliOptions = parseArgs(argv);
  if (cliOptions.error) {
    console.error(cliOptions.error);
    console.error(help());
    return 2;
  }
  if (cliOptions.help) {
    console.log(help());
    return 0;
  }
  if (cliOptions.version) {
    console.log(getVersion());
    return 0;
  }

  const config = loadConfig(cliOptions.project || process.cwd());
  if (config.error) {
    console.error(config.error);
    return 2;
  }
  const options = mergeOptions(config, cliOptions);

  if (options.command === 'rules') {
    const out = listRules();
    if (options.json) console.log(JSON.stringify(out, null, 2));
    else console.log(out.lines.join('\n'));
    return 0;
  }

  if (options.command === 'init') {
    const out = initTarget({
      name: options.initName,
      config: Boolean(options.initConfig),
      force: Boolean(options.force),
      project: options.project || process.cwd(),
    });
    if (options.json) console.log(JSON.stringify(out, null, 2));
    else console.log(out.ok ? out.lines.join('\n') : out.error);
    return out.ok ? 0 : 1;
  }

  if (options.command === 'check') {
    const paths = options.targetPaths?.length ? options.targetPaths : [options.targetPath || '.'];
    if (paths.length === 1) {
      const out = checkSkillDir(paths[0], options);
      if (options.json) console.log(JSON.stringify(out, null, 2));
      else console.log(out.lines.join('\n'));
      return out.found && out.problemCount === 0 ? 0 : 1;
    }
    const results = paths.map((p) => checkSkillDir(p, options));
    const totalProblems = results.reduce((sum, r) => sum + (r.found ? r.problemCount : 1), 0);
    const allFound = results.every((r) => r.found);
    if (options.json) {
      console.log(JSON.stringify({ count: results.length, problemCount: totalProblems, results }, null, 2));
    } else {
      console.log(results.map((r) => r.lines.join('\n')).join('\n\n'));
      console.log(`\ncheck summary: ${results.length} path(s), ${totalProblems} problem(s)`);
    }
    return allFound && totalProblems === 0 ? 0 : 1;
  }

  if (options.command === 'unlink') {
    const out = unlinkSkill(options.targetSkill, {
      from: options.from,
      dryRun: Boolean(options.dryRun),
      force: Boolean(options.force),
      includeGlobal: options.includeGlobal,
      project: options.project || process.cwd(),
    });
    if (options.json) console.log(JSON.stringify(out, null, 2));
    else console.log(out.ok ? out.lines.join('\n') : out.error);
    return out.ok ? 0 : 1;
  }

  let result = audit(options);
  const projectDir = options.project || process.cwd();

  if (options.command === 'lock') {
    const lockPath = expand(options.outPath || '.skills-doctor.lock.json', projectDir);
    const lockData = buildLockfile(result);
    writeFileSync(lockPath, `${JSON.stringify(lockData, null, 2)}\n`);
    const out = {
      ok: true,
      path: lockPath,
      count: lockData.skills.length,
      lines: [`wrote lockfile: ${lockPath} (${lockData.skills.length} skill(s))`],
    };
    if (options.json) console.log(JSON.stringify(out, null, 2));
    else console.log(out.lines.join('\n'));
    return 0;
  }

  if (options.command === 'verify') {
    const lockPath = expand(options.lockPath || '.skills-doctor.lock.json', projectDir);
    const out = verifyLockfile(result, lockPath, { strict: Boolean(options.strict) });
    if (options.json) console.log(JSON.stringify(out, null, 2));
    else console.log(out.ok ? out.lines.join('\n') : out.error);
    return out.ok && out.clean ? 0 : 1;
  }

  if (options.command === 'diff' || options.command === 'inspect') {
    const out =
      options.command === 'diff'
        ? diffSkill(result, options.targetSkill)
        : inspectSkill(result, options.targetSkill);
    if (options.json) console.log(JSON.stringify(out, null, 2));
    else console.log(out.lines.join('\n'));
    return out.found ? 0 : 1;
  }

  if (options.command === 'search') {
    const out = searchSkills(result, options.query, options);
    if (options.json) console.log(JSON.stringify(out, null, 2));
    else console.log(out.lines.join('\n'));
    return out.found ? 0 : 1;
  }

  if (options.command === 'matrix') {
    const out = buildMatrix(result);
    if (options.json) console.log(JSON.stringify(out, null, 2));
    else console.log(out.lines.join('\n'));
    return 0;
  }

  if (options.command === 'overlaps') {
    const out = reportOverlaps(result, { threshold: options.overlapThreshold ?? DEFAULT_OVERLAP_THRESHOLD });
    if (options.json) console.log(JSON.stringify(out, null, 2));
    else console.log(out.lines.join('\n'));
    return options.strict && out.count > 0 ? 1 : 0;
  }

  if (options.command === 'link') {
    const out = linkSkill(result, options.targetSkill, {
      to: options.to,
      prefer: options.prefer,
      dryRun: Boolean(options.dryRun),
      force: Boolean(options.force),
      includeGlobal: options.includeGlobal,
      project: projectDir,
    });
    if (options.json) console.log(JSON.stringify(out, null, 2));
    else console.log(out.ok ? out.lines.join('\n') : out.error);
    return out.ok ? 0 : 1;
  }

  if (options.updateBaseline) {
    const baselinePath = expand(
      typeof options.baseline === 'string' ? options.baseline : '.skills-doctor.baseline.json',
      projectDir,
    );
    const saved = writeBaselineFile(result, baselinePath);
    if (options.json) console.log(JSON.stringify({ ok: true, path: saved.path, count: saved.count }, null, 2));
    else console.log(`updated baseline: ${saved.path} (${saved.count} finding(s))`);
    return 0;
  }

  if (options.baseline) {
    const baselinePath = expand(
      typeof options.baseline === 'string' ? options.baseline : '.skills-doctor.baseline.json',
      projectDir,
    );
    const applied = applyBaselineToResult(result, baselinePath);
    if (!applied.ok) {
      console.error(applied.error);
      return 2;
    }
    result = applied.result;
  }

  const { count, securityWarnings, lintWarnings, score, grade } = summarizeIssues(result);
  const warningCount = securityWarnings.length;
  const lintWarningCount = lintWarnings.length;
  const inlineSuppressedCount =
    (result.security || []).filter((f) => f.suppressedBy === 'inline').length +
    (result.lint || []).filter((f) => f.suppressedBy === 'inline').length;

  if (options.format === 'json') {
    console.log(
      JSON.stringify(
        {
          ...result,
          problemCount: count,
          warningCount,
          lintWarningCount,
          inlineSuppressedCount,
          score,
          grade,
        },
        null,
        2,
      ),
    );
  } else if (options.format === 'sarif') {
    console.log(JSON.stringify(formatSarif(result), null, 2));
  } else if (options.format === 'md') {
    console.log(formatGitHubSummary(result, count, warningCount));
  } else if (options.format === 'github') {
    console.log(report(result).text);
    const annotations = formatGitHubAnnotations(result);
    if (annotations.length) console.log(annotations.join('\n'));
    writeGitHubFiles(result, count, warningCount, lintWarningCount, score, grade);
  } else {
    console.log(report(result).text);
  }
  return count ? 1 : 0;
}

const invoked =
  process.argv[1] && safeRealpath(resolve(process.argv[1])) === safeRealpath(fileURLToPath(import.meta.url));
if (invoked) {
  process.exitCode = main(process.argv.slice(2));
}
