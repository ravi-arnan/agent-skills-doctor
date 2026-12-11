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
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';

const FALLBACK_VERSION = '1.7.0';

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
  const visited = new Set();
  let latestMtime = 0;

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
          if (stats.mtimeMs > latestMtime) latestMtime = stats.mtimeMs;
        } catch {}
      }
    }
  }

  walkDir(rootDir, '');
  return { files, mtimeMs: latestMtime };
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
    id: 'pipe-to-shell',
    severity: 'warn',
    re: /\b(?:curl|wget)\b[^\n|]{0,200}\|\s*(?:sudo\s+)?(?:ba|z|da|k)?sh\b/i,
    skipMatchRe: /\.\.\.|<[^>]+>|example\.(?:com|org)/i,
    message: 'pipes remote content directly to shell (curl/wget | sh)',
  },
];

function isScannableText(relFile, buf) {
  if (buf.length === 0 || buf.length > SECURITY_MAX_BYTES) return false;
  if (buf.includes(0)) return false;
  if (SECURITY_TEXT_EXT_RE.test(relFile)) return true;
  return buf.slice(0, 2).toString('utf8') === '#!';
}

export function scanSkillSecurity(files, dir) {
  const findings = [];
  for (const [relFile, buf] of files) {
    if (!isScannableText(relFile, buf)) continue;
    const text = buf.toString('utf8').replace(/^\uFEFF/, '');
    const lines = text.split(/\r?\n/);
    const seenRules = new Set();
    for (let idx = 0; idx < lines.length; idx++) {
      const lineText = lines[idx];
      for (const rule of SECURITY_RULES) {
        if (seenRules.has(rule.id)) continue;
        const m = rule.re.exec(lineText);
        if (!m) continue;
        if (rule.skipMatchRe && rule.skipMatchRe.test(m[0])) continue;
        seenRules.add(rule.id);
        findings.push({
          relFile,
          file: join(dir, relFile),
          line: idx + 1,
          rule: rule.id,
          severity: rule.severity,
          message: rule.message,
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

// Only `name` and `description` are read; a full YAML parser is not worth it
// here. Supports single-line quoted/unquoted values as well as multi-line
// block scalars (`|`, `>`, `|-`, `>-`) and indented continuations.
export function parseFrontmatter(text) {
  const normalized = normalizeMarkdown(text);
  const block = FRONTMATTER_BLOCK_RE.exec(normalized);
  if (!block) return {};
  const lines = block[1].split('\n');
  const fields = {};

  for (let i = 0; i < lines.length; i++) {
    const keyMatch = /^([a-zA-Z0-9_-]+):\s*(.*)$/.exec(lines[i]);
    if (!keyMatch) continue;
    const [, key, rawVal] = keyMatch;
    if (key !== 'name' && key !== 'description') continue;

    const val = rawVal.trim();
    const blockMatch = /^([|>])([+-])?\d*$/.exec(val);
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
      if (style === '|') {
        fields[key] = collected.join('\n');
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
        fields[key] = paragraphs.join('\n');
      }
    } else {
      fields[key] = val.replace(/^["']|["']$/g, '');
    }
  }

  return { name: fields.name || '', description: fields.description || '' };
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

// The rules Command Code enforces before a skill is allowed to load.
export function validate(name, dirName, description, { unclosed = false } = {}) {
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

function loadSkill(dir, file, { enableSecurity = true } = {}) {
  let text = '';
  try {
    text = normalizeMarkdown(readFileSync(join(dir, file), 'utf8'));
  } catch {
    text = '';
  }
  const unclosed = FRONTMATTER_START_RE.test(text) && !FRONTMATTER_BLOCK_RE.test(text);
  const { name = '', description = '' } = parseFrontmatter(text);
  const dirName = basename(dir);
  let linked = false;
  try {
    linked = lstatSync(dir).isSymbolicLink();
  } catch {
    linked = false;
  }
  const chars = name.trim().length + description.trim().length;
  const payloadChars = text.length;
  const { files, mtimeMs } = walkSkillFiles(dir);
  const hash = hashFiles(files);
  const security = enableSecurity ? scanSkillSecurity(files, dir) : [];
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
    missing: findMissingReferences(text, dir),
    security,
    linked,
    problems: validate(name.trim(), dirName, description.trim(), { unclosed }),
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
    ctx.skills.push(loadSkill(dir, file, { enableSecurity: ctx.enableSecurity }));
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

function scanRoot({ label, rel, scope }, project, { enableSecurity = true } = {}) {
  const abs = expand(rel, project);
  const exists = existsSync(abs);
  const ctx = { seen: new Set(), skills: [], broken: [], enableSecurity };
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
export function cmdCatalog(project, { includeUser = true, includeProject = true, enableSecurity = false } = {}) {
  const table = CMD_ROOTS.filter(
    ([, rel]) => (includeUser || !rel.startsWith('~')) && (includeProject || rel.startsWith('~')),
  );
  const roots = uniqueRoots(
    table.map(([label, rel]) => ({ label, rel, scope: 'cmd' })),
    project,
  ).map((root) => scanRoot(root, project, { enableSecurity }));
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

export function applyFixes({ invalid = [], broken = [] } = {}) {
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

  return fixes;
}

export function audit(options = {}) {
  const project = options.project || process.cwd();
  const enableSecurity = options.security !== false;
  const roots = uniqueRoots(
    [
      ...(options.includeGlobal === false ? [] : GLOBAL_ROOTS.map(([label, rel]) => ({ label, rel, scope: 'global' }))),
      ...(options.includeProject === false ? [] : PROJECT_ROOTS.map(([label, rel]) => ({ label, rel, scope: 'project' }))),
      ...(options.extraRoots || []).map((rel) => ({ label: 'custom', rel, scope: 'custom' })),
    ],
    project,
  );
  const scanned = roots.map((root) => scanRoot(root, project, { enableSecurity }));
  const present = scanned.filter((root) => root.exists);
  const ignored = new Set(options.ignore || []);
  const duplicates = findDuplicates(present).map((d) =>
    ignored.has(d.name) ? { ...d, ignored: true } : d,
  );
  const cmd = cmdCatalog(project, {
    includeUser: options.includeGlobal !== false,
    includeProject: options.includeProject !== false,
    enableSecurity: false,
  });
  const projectFirst = sortProjectFirst(scanned);
  const catalog = selectCatalog(options.harness, projectFirst, cmd);
  const harnesses = buildHarnessSummaries(projectFirst, cmd);
  const window = options.window || DEFAULT_WINDOW;
  const invalid = present.flatMap((root) =>
    root.skills
      .filter((s) => s.problems.length)
      .map((s) => ({
        root: root.rel,
        dir: s.dir,
        path: s.path,
        name: s.name,
        problems: s.problems,
        ignored: ignored.has(s.name),
      })),
  );
  const broken = present.flatMap((root) => root.broken);
  const missing = present.flatMap((root) =>
    root.skills.flatMap((s) =>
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
    root.skills.flatMap((s) =>
      (s.security || []).map((f) => ({
        root: root.rel,
        dir: s.dir,
        name: s.name,
        file: f.file,
        relFile: f.relFile,
        line: f.line,
        rule: f.rule,
        severity: f.severity,
        message: f.message,
        ignored: ignored.has(s.name),
      })),
    ),
  );

  let fixes = [];
  if (options.fix) {
    fixes = applyFixes({ invalid: invalid.filter((s) => !s.ignored), broken });
    if (fixes.length) {
      const rescanned = audit({ ...options, fix: false });
      return { ...rescanned, fixes };
    }
  }

  let syncs = [];
  if (options.sync) {
    syncs = applySync(duplicates, { prefer: options.prefer, dryRun: options.dryRun, project });
    if (syncs.some((s) => s.action === 'linked') && !options.dryRun) {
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
    budget,
    fixes,
    syncs,
    options,
  };
}

export function applySync(duplicates, { prefer, dryRun = false, project = process.cwd() } = {}) {
  const syncs = [];
  const preferTarget = prefer ? safeRealpath(expand(prefer, project)) : null;

  for (const dup of duplicates) {
    if (dup.ignored || dup.status === 'linked') continue;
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
        syncs.push({ action: 'would_link', name: dup.name, from: copy.dir, to: source.real });
        continue;
      }
      const backupDir = `${copy.dir}.sync-bak-${process.pid}-${Date.now()}`;
      let renamed = false;
      try {
        if (!existsSync(source.real)) {
          syncs.push({ action: 'error', name: dup.name, from: copy.dir, to: source.real, error: 'source directory no longer exists' });
          continue;
        }
        // Swap atomically via backup rename so a failed symlink does not delete the only copy.
        renameSync(copy.dir, backupDir);
        renamed = true;
        const linkType = process.platform === 'win32' ? 'junction' : 'dir';
        symlinkSync(source.real, copy.dir, linkType);
        rmSync(backupDir, { recursive: true, force: true });
        syncs.push({ action: 'linked', name: dup.name, from: copy.dir, to: source.real });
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
    lines.push(`  [${i + 1}] ${c.dir}${c.linked ? ` -> ${c.realDir} (symlink)` : ''}`);
    lines.push(`      harness: ${c.harness} | hash: ${c.hash.slice(0, 8)}${c.date ? ` (${c.date})` : ''}`);
    lines.push(
      `      tokens: ~${c.tokens} meta (${c.chars} chars) | ~${c.payloadTokens} payload (${c.payloadChars} chars)`,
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
        lines.push(`      security [${f.severity}/${f.rule}]: ${f.relFile}:${f.line} ${f.message}`);
      }
    }
  }

  return { found: true, name: skillName, status, copies, lines };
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

function summarizeIssues(result) {
  const invalid = result.invalid.filter((s) => !s.ignored);
  const missing = (result.missing || []).filter((m) => !m.ignored);
  const drift = result.duplicates.filter((d) => d.status === 'drift' && !d.ignored);
  const { securityErrors, securityWarnings } = classifySecurity(result);
  let count = invalid.length + result.broken.length + missing.length + drift.length + securityErrors.length;
  if (result.budget?.exceeded) count++;
  return { invalid, missing, drift, securityErrors, securityWarnings, count };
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
  const { invalid, missing, drift, securityErrors, securityWarnings } = summarizeIssues(result);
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

  const lines = [
    '## agent-skills-doctor',
    '',
    problemCount === 0
      ? `Status: **Clean** (0 problems${warningCount ? `, ${warningCount} warning(s)` : ''})`
      : `Status: **Failed** (${problemCount} problem(s)${warningCount ? `, ${warningCount} warning(s)` : ''})`,
    '',
    '| Metric | Value |',
    '|---|---|',
    `| Harness | \`${catalog.harness || 'command-code'}\` |`,
    `| Skills Loaded | ${catalog.count} |`,
    `| Metadata Tokens | ~${catalog.tokens} (${pct(catalog.tokens, window)} of ${windowLabel}) |`,
    `| Full Payload Tokens | ~${catalog.payloadTokens} |`,
    `| Budget | ${budgetText} |`,
    `| Problems | ${problemCount} |`,
    `| Security Warnings | ${warningCount} |`,
  ];

  const { invalid, missing, drift, securityErrors, securityWarnings } = summarizeIssues(result);
  const project = result.project || process.cwd();
  const items = [];
  for (const s of invalid) items.push(`- **invalid** \`${s.name}\` (${toRepoRelPath(s.dir, project)}): ${s.problems.join('; ')}`);
  for (const b of result.broken) items.push(`- **broken** \`${toRepoRelPath(b.path, project)}\` -> \`${b.target}\``);
  for (const m of missing) items.push(`- **missing** \`${m.name}\` (${toRepoRelPath(m.dir, project)}): \`${m.ref}\``);
  for (const f of securityErrors) items.push(`- **security [${f.rule}]** \`${toRepoRelPath(f.file, project)}:${f.line}\`: ${f.message}`);
  for (const f of securityWarnings) items.push(`- **warning [${f.rule}]** \`${toRepoRelPath(f.file, project)}:${f.line}\`: ${f.message}`);
  for (const d of drift) items.push(`- **drift** \`${d.name}\` (${d.copies.length} copies diverged)`);
  if (result.budget?.exceeded) items.push(`- **budget** ~${result.budget.tokens} tokens exceeds limit ${result.budget.limit}`);

  if (items.length) {
    lines.push('', '### Findings', '');
    lines.push(...items.slice(0, 25));
    if (items.length > 25) lines.push(`- ... (+${items.length - 25} more)`);
  }

  return lines.join('\n');
}

function report(result) {
  const lines = [];
  const scanned = result.scanned.filter((r) => r.exists);
  const absent = result.scanned.length - scanned.length;
  const { invalid, missing, drift, securityErrors, securityWarnings, count } = summarizeIssues(result);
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
    }
  }

  if (result.syncs?.length) {
    const label = result.options?.dryRun ? 'sync preview (dry-run)' : 'sync applied';
    lines.push('');
    lines.push(`${label}: ${result.syncs.length}`);
    for (const s of result.syncs) {
      if (s.action === 'error') lines.push(`  error ${s.name}: ${s.from} -> ${s.to} (${s.error})`);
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
    lines.push('skills-doctor: no problems found');
  } else {
    lines.push(`skills-doctor: ${count} problem(s)`);
    for (const issue of issues) lines.push(`  ${issue}`);
  }

  if (securityWarnings.length) {
    lines.push('');
    lines.push(`warnings: ${securityWarnings.length} security warning(s) (pass --security to fail on warnings)`);
    for (const f of securityWarnings) {
      lines.push(`  ${f.file}:${f.line} [${f.rule}]: ${f.message}`);
    }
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
    '       skills-doctor diff <skill> [options]',
    '       skills-doctor inspect <skill> [options]',
    '',
    'Health check, linter, and token auditor for agent skills across every harness root.',
    '',
    'Options:',
    '  --fix             automatically repair safe issues (rename mismatched folders, remove broken links)',
    '  --sync            replace duplicate/stale skill copies with symlinks to the newest or --prefer root',
    '  --prefer <root>   preferred source root for --sync (e.g. ~/.agents/skills or agents)',
    '  --dry-run         preview --sync changes without modifying files',
    '  --harness <name>  audit catalog/budget for a specific harness (e.g. claude-code, cursor, all)',
    '  --budget <n>      fail with exit code 1 if metadata exceeds token limit',
    '  --window <n>      context window size for percentage display (default: 200000)',
    '  --top <n>         display top N skills by token cost',
    '  --by <metric>     metric to sort top skills by: catalog (default) or payload',
    '  --security        fail on security warnings (e.g. curl | sh) in addition to high-severity risks',
    '  --no-security     skip security scan of skill files and scripts',
    '  --format <fmt>    output format: text (default), json, or github (annotations + step summary)',
    '  --json            machine-readable output (alias for --format json)',
    '  --project <dir>   directory to resolve project roots against (default: cwd)',
    '  --no-global       skip user-level global roots',
    '  --no-project      skip project-level roots',
    '  --root <dir>      extra root to scan (repeatable)',
    '  --ignore <name>   ignore drift/missing/invalid/security issues for a skill (repeatable)',
    '  -v, --version     show version number',
    '  -h, --help        show this help text',
    '',
    'Config:',
    '  Reads optional .skills-doctor.json from the project directory (CLI flags override).',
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
  if (raw.format !== undefined) {
    if (raw.format !== 'text' && raw.format !== 'json' && raw.format !== 'github') {
      return { error: 'invalid .skills-doctor.json: "format" must be "text", "json", or "github"' };
    }
    cfg.format = raw.format;
  }
  return cfg;
}

function parseArgs(argv) {
  const options = { extraRoots: [], ignore: [] };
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
    if ((arg === 'diff' || arg === 'inspect') && !options.command) {
      const target = argv[++i];
      if (!target || target.startsWith('-')) return { error: `missing skill name for ${arg}` };
      options.command = arg;
      options.targetSkill = target;
    }
    else if (arg === '--json') options.json = true;
    else if (arg === '--security') options.security = true;
    else if (arg === '--no-security') options.security = false;
    else if (arg === '--format') {
      const res = nextVal(i, '--format');
      if (res.error) return res;
      if (res.val !== 'text' && res.val !== 'json' && res.val !== 'github') {
        return { error: `invalid --format value: ${res.val} (expected "text", "json", or "github")` };
      }
      options.format = res.val;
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
    else if (arg === '--ignore') {
      const res = nextVal(i, '--ignore');
      if (res.error) return res;
      options.ignore.push(res.val);
      i++;
    }
    else if (arg === '--version' || arg === '-v') options.version = true;
    else if (arg === '--help' || arg === '-h') options.help = true;
    else return { error: `unknown argument: ${arg}` };
  }
  if (options.json && options.format && options.format !== 'json') {
    return { error: `cannot combine --json with --format ${options.format}` };
  }
  return options;
}

function mergeOptions(config, cli) {
  const format = cli.format ?? (cli.json ? 'json' : config.format || 'text');
  return {
    ...cli,
    ignore: [...new Set([...(config.ignore || []), ...cli.ignore])],
    extraRoots: [...new Set([...(config.roots || []), ...cli.extraRoots])],
    budget: cli.budget ?? config.budget,
    window: cli.window ?? config.window,
    top: cli.top ?? config.top,
    by: cli.by ?? config.by,
    harness: cli.harness ?? config.harness,
    security: cli.security !== undefined ? cli.security : config.security,
    format,
    json: cli.json || format === 'json',
    includeGlobal: cli.includeGlobal !== undefined ? cli.includeGlobal : config.noGlobal ? false : undefined,
    includeProject: cli.includeProject !== undefined ? cli.includeProject : config.noProject ? false : undefined,
  };
}

function writeGitHubFiles(result, problemCount, warningCount) {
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

  const result = audit(options);
  if (options.command === 'diff' || options.command === 'inspect') {
    const out =
      options.command === 'diff'
        ? diffSkill(result, options.targetSkill)
        : inspectSkill(result, options.targetSkill);
    if (options.json) console.log(JSON.stringify(out, null, 2));
    else console.log(out.lines.join('\n'));
    return out.found ? 0 : 1;
  }

  const { count, securityWarnings } = summarizeIssues(result);
  const warningCount = securityWarnings.length;

  if (options.format === 'json') {
    console.log(JSON.stringify({ ...result, problemCount: count, warningCount }, null, 2));
  } else if (options.format === 'github') {
    console.log(report(result).text);
    const annotations = formatGitHubAnnotations(result);
    if (annotations.length) console.log(annotations.join('\n'));
    writeGitHubFiles(result, count, warningCount);
  } else {
    console.log(report(result).text);
  }
  return count ? 1 : 0;
}

const invoked =
  process.argv[1] && safeRealpath(resolve(process.argv[1])) === safeRealpath(fileURLToPath(import.meta.url));
if (invoked) {
  process.exit(main(process.argv.slice(2)));
}
