#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const STATE_SCHEMA = 'truth-lines/state/v1';
const STATE_DIR_NAME = '.truth-lines';
const IN_REPO_GITIGNORE_REL = '.truth-lines/.gitignore';
const IN_REPO_RULES_REL = '.truth-lines/rules.md';
const IN_REPO_PREP_REL = '.truth-lines/prep';
const IN_REPO_RUNTIME_REL = '.truth-lines/runtime';
const EXT_RULES_FILENAME = 'rules.md';
const REQUIRED_GITIGNORE_ENTRIES = Object.freeze(['*.local.*', 'prep/', 'runtime/']);
const MACOS_SYSTEM_ALIAS_ROOTS = ['/tmp', '/var', '/etc'];
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f\u0085\u2028\u2029]/;
const HASH16_RE = /^[0-9a-f]{16}$/;
const MARKDOWN_EXT_RE = /\.(?:md|markdown)$/i;
const CASE_FOLD = process.platform === 'darwin' || process.platform === 'win32';
const GIT_MAX_BUFFER = 32 * 1024 * 1024;
const UTF8_STRICT = new TextDecoder('utf-8', { fatal: true });
const SAFE_GIT_CONFIG = ['-c', 'core.quotepath=false', '-c', 'color.ui=false'];

const USAGE = `Usage: node resolve-state.mjs [options]
  --repo <dir>                   Target repository directory (default: .)
  --in-repo                      Force in-repo mode (.truth-lines/)
  --external                     Force external zero-footprint mode
  --external-dir <dir>           Explicit external state-root directory (implies --external)
  --workspace <dir>              Alias for --external-dir (implies --external)
  --remote <name>                Explicit Git remote name when multiple remotes exist
  --prep-dir <dir>               Optional alignment directory whose files are validated and hashed into inputs_hash
  --verify-inputs-hash <16-hex>  Verify inputs_hash matches expected 16-hex digest (exit 0 match, 2 changed, 1 error)
  -h, --help                     Show this help message
`;

function isMainScript(metaUrl) {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(metaUrl));
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(metaUrl));
  }
}

function isAccessDeniedError(err) {
  return Boolean(err && (err.code === 'EACCES' || err.code === 'EPERM'));
}

function buildSanitizedGitEnv(baseEnv = process.env) {
  const env = { ...baseEnv };
  for (const key of Object.keys(env)) {
    if (key.startsWith('GIT_') && key !== 'GIT_EXEC_PATH') delete env[key];
  }
  env.GIT_OPTIONAL_LOCKS = '0';
  return env;
}

function gitExecRaw(cwd, args, env = process.env) {
  const res = spawnSync('git', ['-C', cwd, ...SAFE_GIT_CONFIG, ...args], {
    encoding: 'utf8',
    maxBuffer: GIT_MAX_BUFFER,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: buildSanitizedGitEnv(env),
  });
  if (res.error) {
    return {
      ok: false,
      status: typeof res.status === 'number' ? res.status : 1,
      stdout: typeof res.stdout === 'string' ? res.stdout : '',
      stderr: res.error.message,
      errorCode: res.error.code || 'SPAWN_ERROR',
    };
  }
  return {
    ok: res.status === 0,
    status: typeof res.status === 'number' ? res.status : 1,
    stdout: typeof res.stdout === 'string' ? res.stdout : '',
    stderr: typeof res.stderr === 'string' ? res.stderr : '',
    errorCode: null,
  };
}

function execGit(cwd, args, env = process.env) {
  const res = gitExecRaw(cwd, args, env);
  return res.ok ? res.stdout : null;
}

function normalizePosixPath(p) {
  return String(p ?? '').replace(/\\/g, '/').replace(/\/+$/, '') || '/';
}

function normalizeRelPosix(p) {
  return String(p ?? '').replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/^\/+/, '');
}

function makeSlug(text, maxLen = 40, fallback = 'repo') {
  const slug = String(text ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLen)
    .replace(/-+$/, '');
  return slug || fallback;
}

export function normalizeRepoId(rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) return null;

  if (trimmed.startsWith('local:')) {
    const localBody = trimmed.slice('local:'.length);
    if (!localBody || localBody.includes('\\') || /[\s/]$/.test(localBody)) return null;
    const normalized = normalizePosixPath(localBody);
    if (normalized === '/' || !/^(?:\/|[A-Za-z]:\/)/.test(normalized)) return null;
    if (/(?:^|\/)\.\.?(?:\/|$)|\/\//.test(normalized)) return null;
    return `local:${normalized}`;
  }

  if (/\s/.test(trimmed)) return null;

  let hostPart = null;
  let repoPath = null;

  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    const rawAfterScheme = trimmed.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
    const rawBeforeQuery = rawAfterScheme.split(/[?#]/, 1)[0];
    if (rawBeforeQuery.includes('\\') || /%5c/i.test(rawBeforeQuery)) return null;
    const slashIdx = rawBeforeQuery.indexOf('/');
    const rawPathOnly = slashIdx >= 0 ? rawBeforeQuery.slice(slashIdx) : '';
    if (/(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/i.test(rawPathOnly)) return null;
    let parsed;
    try {
      parsed = new URL(trimmed);
    } catch {
      return null;
    }
    if (parsed.protocol === 'file:') {
      if (parsed.hostname && parsed.hostname.toLowerCase() !== 'localhost') return null;
      try {
        let fsPath = decodeURIComponent(parsed.pathname);
        if (!fsPath || /(?:^|\/)\.\.?(?:\/|$)/.test(fsPath)) return null;
        if (/^\/[A-Za-z]:\//.test(fsPath)) fsPath = fsPath.slice(1);
        fsPath = fsPath.replace(/\/+$/, '') || '/';
        return normalizeRepoId(`local:${fsPath}`);
      } catch {
        return null;
      }
    }
    if (!parsed.hostname) return null;
    const hostLower = parsed.hostname.toLowerCase();
    const defaultPort =
      (parsed.protocol === 'https:' && parsed.port === '443') ||
      (parsed.protocol === 'http:' && parsed.port === '80') ||
      (parsed.protocol === 'ssh:' && parsed.port === '22') ||
      (parsed.protocol === 'git:' && parsed.port === '9418');
    hostPart = parsed.port && !defaultPort ? `${hostLower}:${parsed.port}` : hostLower;
    repoPath = parsed.pathname;
  } else {
    if (trimmed.startsWith('/') || /^[A-Za-z]:/.test(trimmed)) return null;
    const hostPortMatch = trimmed.match(/^([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?:[0-9]+)\/([^\\]+)$/);
    if (hostPortMatch) {
      hostPart = hostPortMatch[1].toLowerCase();
      repoPath = hostPortMatch[2];
    } else {
      const scpMatch = trimmed.match(/^(?:[^@/:]+@)?([A-Za-z0-9][A-Za-z0-9._-]*):([^\\]+)$/);
      if (scpMatch) {
        hostPart = scpMatch[1].toLowerCase();
        repoPath = scpMatch[2];
      } else if (!trimmed.includes(':') && trimmed.includes('/')) {
        const cleaned = trimmed.replace(/\/+$/g, '').replace(/\.git$/i, '');
        if (/\.git$/i.test(cleaned)) return null;
        const parts = cleaned.split('/').map(s => s.toLowerCase());
        if (parts.length < 2 || parts.some(s => !s || s === '.' || s === '..' || !/^[a-z0-9._+-]+$/.test(s))) {
          return null;
        }
        if (!/^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/.test(parts[0])) return null;
        return parts.join('/');
      } else {
        return null;
      }
    }
  }

  const cleanedPath = String(repoPath ?? '').replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '');
  if (/\.git$/i.test(cleanedPath)) return null;
  const segments = cleanedPath.split('/').map(s => s.toLowerCase());
  if (
    !hostPart ||
    !/^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?(?::[0-9]+)?$/.test(hostPart) ||
    segments.length < 2 ||
    segments.some(s => !s || s === '.' || s === '..' || !/^[a-z0-9._+-]+$/.test(s))
  ) {
    return null;
  }
  return `${hostPart}/${segments.join('/')}`;
}

export function deriveRepoKey(repoId) {
  if (typeof repoId !== 'string' || !repoId.trim()) {
    throw new Error('repoId must be a non-empty string');
  }
  const digest = crypto.createHash('sha256').update(repoId, 'utf8').digest('hex').slice(0, 12);
  const slugSource = repoId.startsWith('local:') ? path.basename(repoId.slice('local:'.length)) : repoId;
  return `${makeSlug(slugSource, 40, 'repo')}-${digest}`;
}

export function deriveWorktreeKey(worktreePath) {
  const normWt = normalizePosixPath(String(worktreePath ?? ''));
  const digest = crypto.createHash('sha256').update(normWt, 'utf8').digest('hex').slice(0, 12);
  return `${makeSlug(path.basename(normWt), 40, 'worktree')}-${digest}`;
}

function expandHomePath(rawPath, homeDir = os.homedir(), label = 'external directory') {
  if (typeof rawPath !== 'string') {
    throw new Error(`Invalid ${label} path: must be a non-empty string`);
  }
  const trimmed = rawPath.trim();
  if (!trimmed || CONTROL_CHAR_RE.test(trimmed) || /^~(?:[\\/]+\.?)*$/.test(trimmed)) {
    throw new Error(`Invalid ${label} path: ${JSON.stringify(rawPath)}`);
  }
  if (trimmed.startsWith('~/') || (process.platform === 'win32' && trimmed.startsWith('~\\'))) {
    const expanded = path.join(homeDir, trimmed.slice(2));
    if (path.resolve(expanded) === path.resolve(homeDir)) {
      throw new Error(`Invalid ${label} path: ${JSON.stringify(rawPath)}`);
    }
    return expanded;
  }
  return trimmed;
}

export function resolveExternalRoot({ env = process.env, homeDir = os.homedir() } = {}) {
  if (typeof env?.TRUTH_LINES_HOME === 'string' && env.TRUTH_LINES_HOME.trim()) {
    return {
      source: 'env_truth_lines_home',
      externalRoot: path.resolve(expandHomePath(env.TRUTH_LINES_HOME, homeDir, 'TRUTH_LINES_HOME')),
    };
  }
  if (typeof env?.XDG_CONFIG_HOME === 'string' && env.XDG_CONFIG_HOME.trim()) {
    const rawXdg = env.XDG_CONFIG_HOME.trim();
    if (path.isAbsolute(rawXdg) && !CONTROL_CHAR_RE.test(rawXdg)) {
      return {
        source: 'env_xdg',
        externalRoot: path.join(path.resolve(rawXdg), 'truth-lines'),
      };
    }
  }
  return {
    source: 'default_xdg',
    externalRoot: path.join(path.resolve(homeDir), '.config', 'truth-lines'),
  };
}

export function resolveExternalPaths({
  repoId,
  worktreePath = null,
  isLinkedWorktree = false,
  externalDir = undefined,
  env = process.env,
  homeDir = os.homedir(),
} = {}) {
  const repoKey = deriveRepoKey(repoId);
  const linked = Boolean(isLinkedWorktree);
  const worktreeKey = linked ? deriveWorktreeKey(worktreePath ?? repoId) : null;

  let source;
  let externalRoot = null;
  let resolvedExternalDir;
  if (externalDir !== undefined) {
    source = 'cli';
    resolvedExternalDir = path.resolve(expandHomePath(externalDir, homeDir, '--external-dir'));
  } else {
    const resolved = resolveExternalRoot({ env, homeDir });
    source = resolved.source;
    externalRoot = resolved.externalRoot;
    resolvedExternalDir = path.join(externalRoot, 'projects', repoKey);
  }

  const rootPrepDir = path.join(resolvedExternalDir, 'prep');
  const rootRuntimeDir = path.join(resolvedExternalDir, 'runtime');
  const worktreesDir = path.join(resolvedExternalDir, 'worktrees');
  const worktreeDir = linked ? path.join(worktreesDir, worktreeKey) : null;
  const ephemeralRoot = linked ? worktreeDir : resolvedExternalDir;

  return {
    source,
    externalRoot,
    repoKey,
    isLinkedWorktree: linked,
    worktreeKey,
    externalDir: resolvedExternalDir,
    worktreesDir,
    worktreeDir,
    rootPrepDir,
    rootRuntimeDir,
    prepDir: path.join(ephemeralRoot, 'prep'),
    runtimeDir: path.join(ephemeralRoot, 'runtime'),
    defaultRulesPath: path.join(resolvedExternalDir, EXT_RULES_FILENAME),
  };
}

function normalizeMacSystemAlias(absPath) {
  if (process.platform !== 'darwin') return absPath;
  const lower = absPath.toLowerCase();
  for (const root of MACOS_SYSTEM_ALIAS_ROOTS) {
    if (lower === root || lower.startsWith(`${root}${path.sep}`)) {
      try {
        return fs.realpathSync(root) + absPath.slice(root.length);
      } catch {
        return absPath;
      }
    }
  }
  return absPath;
}

function resolveCanonicalPath(absPath) {
  const resolved = normalizeMacSystemAlias(path.resolve(absPath));
  const tail = [];
  let cur = resolved;
  for (;;) {
    try {
      const real = fs.realpathSync.native(cur);
      return tail.length > 0 ? path.join(real, ...tail) : real;
    } catch (err) {
      if (isAccessDeniedError(err)) throw err;
      const parent = path.dirname(cur);
      if (parent === cur) return resolved;
      tail.unshift(path.basename(cur));
      cur = parent;
    }
  }
}

function isSameOrInside(candidate, baseDir) {
  const c = CASE_FOLD ? candidate.toLowerCase() : candidate;
  const b = CASE_FOLD ? baseDir.toLowerCase() : baseDir;
  const rel = path.relative(b, c);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !rel.startsWith('../') && !path.isAbsolute(rel));
}

function checkDirComponentsSafety(targetDir, label = 'External directory') {
  const normalizedTarget = normalizeMacSystemAlias(path.resolve(targetDir));
  const parsed = path.parse(normalizedTarget);
  const relTail = normalizedTarget.slice(parsed.root.length);
  const parts = relTail.split(path.sep).filter(Boolean);

  let cur = parsed.root;
  for (let i = 0; i < parts.length; i += 1) {
    cur = path.join(cur, parts[i]);
    let st;
    try {
      st = fs.lstatSync(cur);
    } catch (err) {
      if (err && err.code === 'ENOENT') break;
      if (isAccessDeniedError(err)) {
        return {
          safe: false,
          sandboxBlocked: true,
          reason: 'sandbox_read_blocked',
          error: `Permission denied accessing ${label} "${cur}": ${err.message}`,
        };
      }
      return {
        safe: false,
        sandboxBlocked: false,
        reason: 'unsafe_external_dir',
        error: `Cannot inspect ${label} "${cur}": ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    if (st.isSymbolicLink()) {
      return {
        safe: false,
        sandboxBlocked: false,
        reason: 'symlink_external_dir',
        symlinkPath: cur,
        error: `${label} path must not traverse or target a symbolic link: ${cur}`,
      };
    }
    if (!st.isDirectory()) {
      return {
        safe: false,
        sandboxBlocked: false,
        reason: 'non_directory_external_dir',
        error: `${label} path contains non-directory component: ${cur}`,
      };
    }
  }
  return { safe: true, sandboxBlocked: false, reason: null, normalizedTarget };
}

function checkFileAncestorsSafety(absFile, label) {
  const normalizedTarget = normalizeMacSystemAlias(path.resolve(absFile));
  const parentDir = path.dirname(normalizedTarget);
  return checkDirComponentsSafety(parentDir, `${label} parent`);
}

function readRegularFileStrict(absPath, label) {
  const ancestorCheck = checkFileAncestorsSafety(absPath, label);
  if (!ancestorCheck.safe) {
    return {
      status: ancestorCheck.sandboxBlocked ? 'blocked' : 'invalid',
      error: ancestorCheck.error,
    };
  }
  const normalized = normalizeMacSystemAlias(path.resolve(absPath));
  let st;
  try {
    st = fs.lstatSync(normalized);
  } catch (err) {
    if (err && err.code === 'ENOENT') return { status: 'missing', error: null };
    if (isAccessDeniedError(err)) {
      return { status: 'blocked', error: `Permission denied accessing ${label}: ${err.message}` };
    }
    return { status: 'invalid', error: `Cannot inspect ${label}: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (st.isSymbolicLink()) {
    return { status: 'invalid', error: `${label} must not be a symbolic link: ${absPath}` };
  }
  if (!st.isFile()) {
    return { status: 'invalid', error: `${label} must be a regular file: ${absPath}` };
  }

  let fd;
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  try {
    fd = fs.openSync(normalized, flags);
  } catch (err) {
    if (err && err.code === 'ENOENT') return { status: 'missing', error: null };
    if (err && err.code === 'ELOOP') {
      return { status: 'invalid', error: `${label} must not be a symbolic link: ${absPath}` };
    }
    if (isAccessDeniedError(err)) {
      return { status: 'blocked', error: `Permission denied reading ${label}: ${err.message}` };
    }
    return { status: 'invalid', error: `Cannot open ${label}: ${err instanceof Error ? err.message : String(err)}` };
  }
  try {
    if (!fs.fstatSync(fd).isFile()) {
      return { status: 'invalid', error: `${label} must be a regular file: ${absPath}` };
    }
    const bytes = fs.readFileSync(fd);
    const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
    return { status: 'ok', bytes, sha256, error: null };
  } catch (err) {
    if (isAccessDeniedError(err)) {
      return { status: 'blocked', error: `Permission denied reading ${label}: ${err.message}` };
    }
    return { status: 'invalid', error: `Cannot read ${label}: ${err instanceof Error ? err.message : String(err)}` };
  } finally {
    fs.closeSync(fd);
  }
}

function findEnclosingRepoRoots(startDir) {
  const roots = [];
  let cur = path.dirname(startDir);
  while (cur && cur !== path.dirname(cur)) {
    try {
      const st = fs.lstatSync(path.join(cur, '.git'));
      if (st.isDirectory() || st.isFile()) roots.push(cur);
    } catch {
      // ignore missing or unreadable unrelated ancestor
    }
    cur = path.dirname(cur);
  }
  return roots;
}

function parseWorktreesPorcelain(raw, sep) {
  if (typeof raw !== 'string' || !raw) return [];
  const entries = [];
  let cur = null;
  for (const part of raw.split(sep)) {
    if (part === '') {
      if (cur) {
        entries.push(cur);
        cur = null;
      }
      continue;
    }
    if (part.startsWith('worktree ')) {
      if (cur) entries.push(cur);
      cur = { worktreePath: part.slice('worktree '.length), isBareEntry: false };
    } else if (part === 'bare' && cur) {
      cur.isBareEntry = true;
    }
  }
  if (cur) entries.push(cur);
  return entries;
}

function resolvePrimaryWorktreeAnchor(realRoot, gitCommonDir, isBare, env) {
  let probeSandboxBlocked = false;
  const canonicalize = target => {
    try {
      return resolveCanonicalPath(target);
    } catch (err) {
      if (isAccessDeniedError(err)) probeSandboxBlocked = true;
      return normalizeMacSystemAlias(path.resolve(target));
    }
  };

  let entries = parseWorktreesPorcelain(execGit(realRoot, ['worktree', 'list', '--porcelain', '-z'], env), '\0');
  if (entries.length === 0) {
    entries = parseWorktreesPorcelain(execGit(realRoot, ['worktree', 'list', '--porcelain'], env), /\r?\n/);
  }
  const allWorktreeRoots = entries.map(e => canonicalize(e.worktreePath));

  if (!isBare && gitCommonDir) {
    const coreWorktree = execGit(realRoot, ['config', '--get', 'core.worktree'], env)?.trim();
    if (coreWorktree) {
      return {
        mainWorktreeRoot: canonicalize(path.resolve(gitCommonDir, coreWorktree)),
        bareRepoRoot: null,
        allWorktreeRoots,
        probeSandboxBlocked,
      };
    }
  }

  const first = entries[0] ?? null;
  if (first) {
    if (first.isBareEntry) {
      return {
        mainWorktreeRoot: null,
        bareRepoRoot: canonicalize(gitCommonDir ?? first.worktreePath),
        allWorktreeRoots,
        probeSandboxBlocked,
      };
    }
    return { mainWorktreeRoot: canonicalize(first.worktreePath), bareRepoRoot: null, allWorktreeRoots, probeSandboxBlocked };
  }

  if (!isBare && gitCommonDir && path.basename(gitCommonDir).toLowerCase() === '.git') {
    return { mainWorktreeRoot: canonicalize(path.dirname(gitCommonDir)), bareRepoRoot: null, allWorktreeRoots, probeSandboxBlocked };
  }
  if (isBare && gitCommonDir) {
    return { mainWorktreeRoot: null, bareRepoRoot: canonicalize(gitCommonDir), allWorktreeRoots, probeSandboxBlocked };
  }
  return { mainWorktreeRoot: null, bareRepoRoot: null, allWorktreeRoots, probeSandboxBlocked };
}

function probeExternalBindingDir(extDir) {
  const normalizedExtDir = normalizeMacSystemAlias(path.resolve(extDir));
  const dirCheck = checkDirComponentsSafety(normalizedExtDir, 'External directory');
  if (dirCheck.sandboxBlocked) {
    return { present: false, sandboxBlocked: true, unsafeArtifact: false };
  }
  if (!dirCheck.safe) {
    const isSelfArtifact =
      (dirCheck.symlinkPath && isSameOrInside(dirCheck.symlinkPath, normalizedExtDir)) ||
      (dirCheck.reason === 'non_directory_external_dir' &&
        checkDirComponentsSafety(path.dirname(normalizedExtDir), 'External parent').safe);
    return { present: isSelfArtifact, sandboxBlocked: false, unsafeArtifact: isSelfArtifact };
  }

  try {
    fs.lstatSync(dirCheck.normalizedTarget);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { present: false, sandboxBlocked: false, unsafeArtifact: false };
    }
    if (isAccessDeniedError(err)) {
      return { present: false, sandboxBlocked: true, unsafeArtifact: false };
    }
    return { present: true, sandboxBlocked: false, unsafeArtifact: true };
  }

  for (const name of [EXT_RULES_FILENAME, 'prep', 'runtime', 'worktrees']) {
    try {
      fs.lstatSync(path.join(dirCheck.normalizedTarget, name));
      return { present: true, sandboxBlocked: false, unsafeArtifact: false };
    } catch (err) {
      if (err && err.code === 'ENOENT') continue;
      if (isAccessDeniedError(err)) {
        return { present: false, sandboxBlocked: true, unsafeArtifact: false };
      }
      return { present: true, sandboxBlocked: false, unsafeArtifact: true };
    }
  }
  return { present: false, sandboxBlocked: false, unsafeArtifact: false };
}

export function detectRepoIdentity(
  realRoot,
  { remoteName = undefined, externalDir = undefined, env = process.env, homeDir = os.homedir() } = {}
) {
  const insideWorkTree = execGit(realRoot, ['rev-parse', '--is-inside-work-tree'], env)?.trim() === 'true';
  if (!insideWorkTree) {
    if (remoteName !== undefined) {
      throw new Error(`Remote "${remoteName}" cannot be used outside a Git repository`);
    }
    return {
      isGitRepo: false,
      repoDir: realRoot,
      gitTop: realRoot,
      gitDir: null,
      gitCommonDir: null,
      isLinkedWorktree: false,
      mainWorktreeRoot: null,
      bareRepoRoot: null,
      allWorktreeRoots: [],
      enclosingRepoRoots: findEnclosingRepoRoots(realRoot),
      worktreePath: realRoot,
      primaryAnchor: realRoot,
      remotes: {},
      selectedRemote: null,
      remoteAmbiguous: false,
      ambiguousBoundRepoIds: [],
      candidateRepoIds: [],
      probeSandboxBlocked: false,
      repoId: `local:${normalizePosixPath(realRoot)}`,
    };
  }

  const rawTop = execGit(realRoot, ['rev-parse', '--show-toplevel'], env)?.trim();
  const gitTop = rawTop ? fs.realpathSync.native(rawTop) : realRoot;
  const rawGitDir = execGit(realRoot, ['rev-parse', '--git-dir'], env)?.trim();
  const rawCommonDir = execGit(realRoot, ['rev-parse', '--git-common-dir'], env)?.trim();
  const gitDir = rawGitDir ? path.resolve(realRoot, rawGitDir) : null;
  const gitCommonDir = rawCommonDir ? path.resolve(realRoot, rawCommonDir) : gitDir;

  let isLinkedWorktree = false;
  if (gitDir && gitCommonDir) {
    let left;
    let right;
    try {
      left = resolveCanonicalPath(gitDir);
      right = resolveCanonicalPath(gitCommonDir);
    } catch {
      left = path.resolve(gitDir);
      right = path.resolve(gitCommonDir);
    }
    isLinkedWorktree = CASE_FOLD ? left.toLowerCase() !== right.toLowerCase() : left !== right;
  }

  const isBare = execGit(realRoot, ['rev-parse', '--is-bare-repository'], env)?.trim() === 'true';
  const anchorInfo = resolvePrimaryWorktreeAnchor(realRoot, gitCommonDir, isBare, env);
  const { mainWorktreeRoot, bareRepoRoot, allWorktreeRoots } = anchorInfo;

  const enclosingSet = new Set([
    ...findEnclosingRepoRoots(gitTop),
    ...(mainWorktreeRoot ? findEnclosingRepoRoots(mainWorktreeRoot) : []),
  ]);
  // Also walk submodule superproject working trees (with cycle guard & sandbox-safe canonicalization)
  let probeSandboxBlocked = anchorInfo.probeSandboxBlocked;
  const safeCanonicalize = target => {
    try {
      return resolveCanonicalPath(target);
    } catch (err) {
      if (isAccessDeniedError(err)) probeSandboxBlocked = true;
      return normalizeMacSystemAlias(path.resolve(target));
    }
  };
  let curSuper = gitTop;
  const seenSuper = new Set();
  for (;;) {
    const key = CASE_FOLD ? curSuper.toLowerCase() : curSuper;
    if (seenSuper.has(key)) break;
    seenSuper.add(key);
    const superRaw = execGit(curSuper, ['rev-parse', '--show-superproject-working-tree'], env)?.trim();
    if (!superRaw) break;
    const superTop = safeCanonicalize(superRaw);
    enclosingSet.add(superTop);
    const superGitDir = execGit(superTop, ['rev-parse', '--git-dir'], env)?.trim();
    if (superGitDir) enclosingSet.add(safeCanonicalize(path.resolve(superTop, superGitDir)));
    const superCommonDir = execGit(superTop, ['rev-parse', '--git-common-dir'], env)?.trim();
    if (superCommonDir) enclosingSet.add(safeCanonicalize(path.resolve(superTop, superCommonDir)));
    curSuper = superTop;
  }
  const enclosingRepoRoots = [...enclosingSet];

  const remoteNames = (execGit(realRoot, ['remote'], env) ?? '')
    .split(/\r?\n/)
    .map(s => s.trim())
    .filter(Boolean)
    .sort();
  const remotes = {};
  for (const name of remoteNames) {
    const rawUrl = execGit(realRoot, ['remote', 'get-url', name], env)?.trim() || null;
    const normalized = rawUrl ? normalizeRepoId(rawUrl) : null;
    if (normalized) remotes[name] = { rawUrl, repoId: normalized };
  }

  const primaryAnchor = mainWorktreeRoot ?? bareRepoRoot ?? gitTop;
  let selectedRemote = null;
  let remoteAmbiguous = false;
  let candidateRepoIds = [];
  let ambiguousBoundRepoIds = [];
  let repoId = `local:${normalizePosixPath(primaryAnchor)}`;

  if (remoteName !== undefined) {
    if (!Object.hasOwn(remotes, remoteName)) {
      throw new Error(`Remote "${remoteName}" not found or has no normalizable URL`);
    }
    selectedRemote = remoteName;
    repoId = remotes[remoteName].repoId;
    candidateRepoIds = [repoId];
  } else {
    const uniqueByRepoId = new Map();
    for (const [name, info] of Object.entries(remotes)) {
      if (!uniqueByRepoId.has(info.repoId)) uniqueByRepoId.set(info.repoId, name);
    }
    candidateRepoIds = [...uniqueByRepoId.keys()].sort();
    if (uniqueByRepoId.size === 1) {
      repoId = candidateRepoIds[0];
      selectedRemote = Object.hasOwn(remotes, 'upstream')
        ? 'upstream'
        : Object.hasOwn(remotes, 'origin')
          ? 'origin'
          : uniqueByRepoId.get(repoId);
    } else if (uniqueByRepoId.size > 1) {
      const validRemoteNames = Object.keys(remotes).sort();
      const defaultRemote = Object.hasOwn(remotes, 'upstream')
        ? 'upstream'
        : Object.hasOwn(remotes, 'origin')
          ? 'origin'
          : validRemoteNames[0];
      if (externalDir !== undefined) {
        selectedRemote = defaultRemote;
        repoId = remotes[defaultRemote].repoId;
        remoteAmbiguous = true;
      } else {
        const probeRoot = resolveExternalRoot({ env, homeDir }).externalRoot;
        const boundRemotes = [];
        for (const [name, info] of Object.entries(remotes)) {
          const candDir = path.join(probeRoot, 'projects', deriveRepoKey(info.repoId));
          const probe = probeExternalBindingDir(candDir);
          if (probe.sandboxBlocked) {
            probeSandboxBlocked = true;
            continue;
          }
          if (probe.present && !boundRemotes.some(b => b.repoId === info.repoId)) {
            boundRemotes.push({ name, repoId: info.repoId });
          }
        }
        if (boundRemotes.length === 1 && !probeSandboxBlocked) {
          selectedRemote = boundRemotes[0].name;
          repoId = boundRemotes[0].repoId;
        } else {
          remoteAmbiguous = true;
          selectedRemote = defaultRemote;
          repoId = remotes[defaultRemote].repoId;
          if (boundRemotes.length > 1) {
            ambiguousBoundRepoIds = boundRemotes.map(b => b.repoId).sort();
          }
        }
      }
    }
  }

  return {
    isGitRepo: true,
    repoDir: realRoot,
    gitTop,
    gitDir,
    gitCommonDir,
    isLinkedWorktree,
    mainWorktreeRoot,
    bareRepoRoot,
    allWorktreeRoots,
    enclosingRepoRoots,
    worktreePath: gitTop,
    primaryAnchor,
    remotes,
    selectedRemote,
    remoteAmbiguous,
    ambiguousBoundRepoIds,
    candidateRepoIds: candidateRepoIds.length > 0 ? candidateRepoIds : [repoId],
    probeSandboxBlocked,
    repoId,
  };
}

function getVolatileDirs(env = process.env) {
  const envTmpCandidates = [env?.TMPDIR, env?.TEMP, env?.TMP].filter(
    v => typeof v === 'string' && v.trim() !== ''
  );
  const candidates = envTmpCandidates.length > 0 ? [...envTmpCandidates] : [os.tmpdir()];
  if (process.platform !== 'win32') {
    candidates.push('/tmp', '/var/tmp', '/private/tmp', '/private/var/tmp');
  }
  const resolved = new Set();
  for (const raw of candidates) {
    try {
      resolved.add(resolveCanonicalPath(raw.trim()));
    } catch {
      resolved.add(path.resolve(raw.trim()));
    }
  }
  return [...resolved];
}

function validateExternalContainment(targetPath, label, repoIdentity, env, { checkVolatile = true, disallowAncestorOfRepo = true } = {}) {
  let canonical;
  try {
    canonical = resolveCanonicalPath(normalizeMacSystemAlias(path.resolve(targetPath)));
  } catch (err) {
    if (isAccessDeniedError(err)) {
      return { safe: false, sandboxBlocked: true, reason: 'sandbox_read_blocked', error: `Permission denied resolving ${label} "${targetPath}": ${err.message}` };
    }
    return { safe: false, sandboxBlocked: false, reason: 'unsafe_external_dir', error: err instanceof Error ? err.message : String(err) };
  }

  const repoBoundPaths = [
    repoIdentity.gitTop,
    repoIdentity.gitDir,
    repoIdentity.gitCommonDir,
    repoIdentity.mainWorktreeRoot,
    repoIdentity.bareRepoRoot,
    ...(repoIdentity.allWorktreeRoots ?? []),
  ]
    .filter(Boolean)
    .map(p => {
      try {
        return resolveCanonicalPath(p);
      } catch {
        return path.resolve(p);
      }
    });

  const forbidden = [
    ...repoBoundPaths,
    ...(repoIdentity.enclosingRepoRoots ?? []).map(p => {
      try {
        return resolveCanonicalPath(p);
      } catch {
        return path.resolve(p);
      }
    }),
  ];

  for (const forb of forbidden) {
    if (isSameOrInside(canonical, forb)) {
      return {
        safe: false,
        sandboxBlocked: false,
        reason: 'inside_target_or_git_repo',
        error: `${label} "${targetPath}" must reside outside target worktree, .git, primary checkout, and enclosing repositories`,
      };
    }
  }

  if (disallowAncestorOfRepo) {
    for (const bound of repoBoundPaths) {
      if (isSameOrInside(bound, canonical)) {
        return {
          safe: false,
          sandboxBlocked: false,
          reason: 'contains_target_repo',
          error: `${label} "${targetPath}" must not enclose the target repository or its .git directory`,
        };
      }
    }
  }

  // Also check if nearest existing ancestor of targetPath lies inside a Git repository that encloses gitTop
  let probe = canonical;
  while (true) {
    try {
      fs.lstatSync(probe);
      break;
    } catch (err) {
      if (isAccessDeniedError(err)) {
        return { safe: false, sandboxBlocked: true, reason: 'sandbox_read_blocked', error: `Permission denied inspecting ${label} ancestor "${probe}": ${err.message}` };
      }
      const parent = path.dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
  }
  try {
    const probeDir = fs.statSync(probe).isDirectory() ? probe : path.dirname(probe);
    const probeTopRaw = execGit(probeDir, ['rev-parse', '--show-toplevel'], env)?.trim();
    if (probeTopRaw) {
      const probeTop = resolveCanonicalPath(probeTopRaw);
      if (isSameOrInside(repoIdentity.gitTop, probeTop)) {
        return {
          safe: false,
          sandboxBlocked: false,
          reason: 'inside_enclosing_repo',
          error: `${label} "${targetPath}" must not reside inside an enclosing parent repository (${probeTop})`,
        };
      }
    }
  } catch {
    // ignore unrelated probe errors
  }

  if (checkVolatile) {
    for (const vol of getVolatileDirs(env)) {
      if (isSameOrInside(canonical, vol)) {
        return {
          safe: false,
          sandboxBlocked: false,
          reason: 'volatile_temp_dir',
          error: `${label} "${targetPath}" must persist across sessions and not reside in a volatile temporary directory (${vol})`,
        };
      }
    }
  }

  return { safe: true, sandboxBlocked: false, reason: null, canonicalDir: canonical };
}

function validateExternalDirSafety(targetDir, repoIdentity, env, childDirs = []) {
  const baseCheck = checkDirComponentsSafety(targetDir, 'External directory');
  if (!baseCheck.safe) return baseCheck;

  let firstUnsafeChild = null;
  for (const childDir of childDirs) {
    if (childDir !== undefined && childDir !== null) {
      const childCheck = checkDirComponentsSafety(childDir, 'External subdirectory');
      if (!childCheck.safe) {
        if (childCheck.sandboxBlocked) return childCheck;
        if (!firstUnsafeChild) firstUnsafeChild = childCheck;
      }
    }
  }
  if (firstUnsafeChild) return firstUnsafeChild;

  return validateExternalContainment(baseCheck.normalizedTarget, 'External directory', repoIdentity, env, {
    checkVolatile: true,
    disallowAncestorOfRepo: true,
  });
}

function inspectRegularFilesInDir(dirPath, rootDir = dirPath) {
  let st;
  try {
    st = fs.lstatSync(dirPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return { status: 'empty', files: [] };
    if (isAccessDeniedError(err)) return { status: 'blocked', files: [], error: err.message };
    return { status: 'invalid', files: [], error: err instanceof Error ? err.message : String(err) };
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    return { status: 'invalid', files: [], error: `Expected regular directory: ${dirPath}` };
  }

  let names;
  try {
    names = fs.readdirSync(dirPath).sort();
  } catch (err) {
    return {
      status: isAccessDeniedError(err) ? 'blocked' : 'invalid',
      files: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const files = [];
  let sawBlocked = false;
  let sawInvalid = false;
  let firstError = null;
  for (const name of names) {
    const childPath = path.join(dirPath, name);
    let childSt;
    try {
      childSt = fs.lstatSync(childPath);
    } catch (err) {
      if (isAccessDeniedError(err)) sawBlocked = true;
      else sawInvalid = true;
      firstError ??= err instanceof Error ? err.message : String(err);
      continue;
    }
    if (childSt.isSymbolicLink()) continue;
    if (childSt.isFile()) {
      files.push(normalizeRelPosix(path.relative(rootDir, childPath)));
      continue;
    }
    if (childSt.isDirectory()) {
      const sub = inspectRegularFilesInDir(childPath, rootDir);
      files.push(...sub.files);
      if (sub.status === 'blocked') {
        sawBlocked = true;
        firstError ??= sub.error;
      } else if (sub.status === 'invalid') {
        sawInvalid = true;
        firstError ??= sub.error;
      }
    }
  }
  if (sawBlocked) return { status: 'blocked', files, error: firstError };
  if (sawInvalid) return { status: 'invalid', files, error: firstError };
  return { status: files.length > 0 ? 'present' : 'empty', files, error: null };
}

function inspectExternalPrepDrafts(extPaths) {
  const foundFiles = [];
  let sawBlocked = false;
  let sawInvalid = false;
  let firstError = null;

  const merge = (res, prefix) => {
    for (const f of res.files) foundFiles.push(prefix ? `${prefix}/${f}` : f);
    if (res.status === 'blocked') {
      sawBlocked = true;
      firstError ??= res.error;
    } else if (res.status === 'invalid') {
      sawInvalid = true;
      firstError ??= res.error;
    }
  };

  merge(inspectRegularFilesInDir(extPaths.rootPrepDir), 'prep');

  let wtSt = null;
  try {
    wtSt = fs.lstatSync(extPaths.worktreesDir);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      wtSt = null;
    } else if (isAccessDeniedError(err)) {
      sawBlocked = true;
      firstError ??= err.message;
    } else {
      sawInvalid = true;
      firstError ??= err instanceof Error ? err.message : String(err);
    }
  }

  if (wtSt) {
    if (wtSt.isSymbolicLink() || !wtSt.isDirectory()) {
      sawInvalid = true;
      firstError ??= `External worktrees path is not a regular directory: ${extPaths.worktreesDir}`;
    } else {
      let names = [];
      try {
        names = fs.readdirSync(extPaths.worktreesDir).sort();
      } catch (err) {
        if (isAccessDeniedError(err)) sawBlocked = true;
        else sawInvalid = true;
        firstError ??= err instanceof Error ? err.message : String(err);
      }
      for (const name of names) {
        const entryPath = path.join(extPaths.worktreesDir, name);
        let entrySt;
        try {
          entrySt = fs.lstatSync(entryPath);
        } catch (err) {
          if (err && err.code === 'ENOENT') continue;
          if (isAccessDeniedError(err)) sawBlocked = true;
          else sawInvalid = true;
          firstError ??= err instanceof Error ? err.message : String(err);
          continue;
        }
        if (entrySt.isSymbolicLink() || !entrySt.isDirectory()) continue;
        merge(inspectRegularFilesInDir(path.join(entryPath, 'prep')), `worktrees/${name}/prep`);
      }
    }
  }

  foundFiles.sort();
  if (sawBlocked) return { status: 'blocked', files: foundFiles, error: firstError };
  if (sawInvalid) return { status: 'invalid', files: foundFiles, error: firstError };
  return { status: foundFiles.length > 0 ? 'present' : 'none', files: foundFiles, error: null };
}

function checkGitTracked(gitTop, relFromTop, env) {
  const res = gitExecRaw(gitTop, ['--literal-pathspecs', 'ls-files', '--stage', '-z', '--', relFromTop], env);
  if (res.errorCode || res.status !== 0) {
    return { status: 'error', error: res.stderr || `git ls-files exited ${res.status}` };
  }
  if (!res.stdout) return { status: 'untracked', error: null };
  for (const entry of res.stdout.split('\0')) {
    if (!entry) continue;
    const tabIdx = entry.indexOf('\t');
    if (tabIdx === -1) continue;
    const meta = entry.slice(0, tabIdx);
    const entryPath = entry.slice(tabIdx + 1);
    if (entryPath === relFromTop) {
      if (meta.startsWith('100644 ') || meta.startsWith('100755 ')) {
        return { status: 'tracked', error: null };
      }
      return { status: 'untracked', error: null };
    }
  }
  return { status: 'untracked', error: null };
}

function checkGitIgnored(gitTop, relFromTop, env) {
  const res = gitExecRaw(
    gitTop,
    ['-c', 'core.excludesFile=/dev/null', 'check-ignore', '--no-index', '-q', '--', relFromTop],
    env
  );
  if (res.errorCode) return { status: 'error', error: res.stderr };
  if (res.status === 0) return { status: 'ignored', error: null };
  if (res.status === 1) return { status: 'not_ignored', error: null };
  return { status: 'error', error: res.stderr || `git check-ignore exited ${res.status}` };
}

function checkTruthLinesGitignoreContent(rawText) {
  const lines = String(rawText ?? '')
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l && !l.startsWith('#'));
  const missing = REQUIRED_GITIGNORE_ENTRIES.filter(req => !lines.includes(req));
  const negations = lines.filter(l => l.startsWith('!'));
  return { ok: missing.length === 0 && negations.length === 0, missing, negations };
}

function inspectInRepoGitignore(repoRoot, repoIdentity, env) {
  const stateDirAbs = path.join(repoRoot, STATE_DIR_NAME);
  let stateDirStat;
  try {
    stateDirStat = fs.lstatSync(stateDirAbs);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { status: 'absent', path: IN_REPO_GITIGNORE_REL, error: null };
    }
    return { status: 'invalid', path: IN_REPO_GITIGNORE_REL, error: `Cannot inspect ${STATE_DIR_NAME}/: ${err.message}` };
  }
  if (stateDirStat.isSymbolicLink() || !stateDirStat.isDirectory()) {
    return { status: 'invalid', path: IN_REPO_GITIGNORE_REL, error: `${STATE_DIR_NAME} must be a regular non-symlink directory` };
  }

  const absGi = path.join(repoRoot, IN_REPO_GITIGNORE_REL);
  const readRes = readRegularFileStrict(absGi, IN_REPO_GITIGNORE_REL);
  if (readRes.status === 'missing') {
    return {
      status: 'missing',
      path: IN_REPO_GITIGNORE_REL,
      error: `${IN_REPO_GITIGNORE_REL} is required whenever ${STATE_DIR_NAME}/ exists in-repo (copy from assets/templates/truth-lines.gitignore)`,
    };
  }
  if (readRes.status !== 'ok') {
    return { status: 'invalid', path: IN_REPO_GITIGNORE_REL, error: readRes.error };
  }
  let rawText;
  try {
    rawText = UTF8_STRICT.decode(readRes.bytes);
  } catch {
    return { status: 'invalid', path: IN_REPO_GITIGNORE_REL, error: `${IN_REPO_GITIGNORE_REL} must be valid UTF-8` };
  }

  const contentCheck = checkTruthLinesGitignoreContent(rawText);
  const errors = [];
  if (!contentCheck.ok) {
    errors.push(
      `Missing or negated required entries in ${IN_REPO_GITIGNORE_REL}: ${[...contentCheck.missing, ...contentCheck.negations].join(', ')}`
    );
  }

  if (repoIdentity.isGitRepo) {
    const mustNotIgnore = [IN_REPO_GITIGNORE_REL];
    try {
      fs.lstatSync(path.join(repoRoot, IN_REPO_RULES_REL));
      mustNotIgnore.push(IN_REPO_RULES_REL);
    } catch {
      // absent rules.md
    }
    for (const rel of mustNotIgnore) {
      const ig = checkGitIgnored(repoIdentity.gitTop, rel, env);
      if (ig.status === 'ignored') {
        errors.push(`Gitignore rules ignore tracked file ${rel}`);
      } else if (ig.status === 'error') {
        errors.push(`Failed checking ignore status for ${rel}: ${ig.error}`);
      }
    }
    for (const ephProbe of [
      `${IN_REPO_PREP_REL}/probe.md`,
      `${IN_REPO_RUNTIME_REL}/probe.log`,
      `${STATE_DIR_NAME}/probe.local.md`,
    ]) {
      const ig = checkGitIgnored(repoIdentity.gitTop, ephProbe, env);
      if (ig.status === 'not_ignored') {
        errors.push(`${IN_REPO_GITIGNORE_REL} must effectively ignore ${ephProbe}`);
      } else if (ig.status === 'error') {
        errors.push(`Failed checking ignore status for ${ephProbe}: ${ig.error}`);
      }
    }
  }

  return {
    status: errors.length === 0 ? 'ok' : 'invalid',
    path: IN_REPO_GITIGNORE_REL,
    missingEntries: contentCheck.missing,
    negations: contentCheck.negations,
    error: errors.length > 0 ? errors.join('; ') : null,
  };
}

function parseLinkDestination(rawDest) {
  let dest = rawDest.trim();
  if (!dest) return { kind: 'empty' };
  if (dest.startsWith('<')) {
    const end = dest.indexOf('>');
    if (end === -1) return { kind: 'invalid', error: `Unclosed angle-bracket link destination: ${rawDest}` };
    dest = dest.slice(1, end).trim();
  } else {
    dest = dest.split(/\s+/, 1)[0];
  }
  if (!dest || dest.startsWith('#')) return { kind: 'skip' };
  if (/^(?:https?:\/\/|mailto:)/i.test(dest)) return { kind: 'skip' };
  if (
    dest.startsWith('//') ||
    dest.startsWith('/') ||
    dest.includes('\\') ||
    CONTROL_CHAR_RE.test(dest) ||
    /^[a-z][a-z0-9+.-]*:/i.test(dest)
  ) {
    return { kind: 'invalid', error: `Unsupported or non-relative link target in rules.md: ${dest}` };
  }
  const filePart = dest.split('#', 1)[0].split('?', 1)[0].trim();
  if (!filePart) return { kind: 'skip' };
  try {
    const decoded = decodeURIComponent(filePart);
    if (!decoded || decoded.includes('\0') || decoded.includes('\\') || decoded.startsWith('/') || /^[A-Za-z]:/.test(decoded)) {
      return { kind: 'invalid', error: `Unsafe decoded link target in rules.md: ${dest}` };
    }
    return { kind: 'relative', target: decoded, raw: dest };
  } catch {
    return { kind: 'invalid', error: `Malformed percent-encoding in rules.md link: ${dest}` };
  }
}

function isAsciiPunctuation(ch) {
  return ch !== undefined && /^[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]$/.test(ch);
}

function consumeBalancedDest(text, startIdx) {
  let i = startIdx;
  if (text[i] === '<') {
    i += 1;
    while (i < text.length) {
      const ch = text[i];
      if (ch === '\\' && i + 1 < text.length && isAsciiPunctuation(text[i + 1])) {
        i += 2;
        continue;
      }
      if (ch === '\n' || ch === '<') return null;
      if (ch === '>') {
        return { raw: text.slice(startIdx, i + 1), next: i + 1 };
      }
      i += 1;
    }
    return null;
  }
  let parens = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\' && i + 1 < text.length && isAsciiPunctuation(text[i + 1])) {
      i += 2;
      continue;
    }
    if (ch <= ' ' || ch === '\x7f') break;
    if (ch === '(') {
      parens += 1;
      if (parens > 32) return null;
    } else if (ch === ')') {
      if (parens === 0) break;
      parens -= 1;
    }
    i += 1;
  }
  if (parens !== 0 || i === startIdx) return null;
  return { raw: text.slice(startIdx, i), next: i };
}

function consumeQuotedTitle(text, startIdx) {
  const open = text[startIdx];
  const close = open === '(' ? ')' : open;
  if (open !== '"' && open !== "'" && open !== '(') return null;
  let i = startIdx + 1;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\' && i + 1 < text.length && isAsciiPunctuation(text[i + 1])) {
      i += 2;
      continue;
    }
    if (open === '(' && ch === '(') return null;
    if (ch === close) return i + 1;
    i += 1;
  }
  return null;
}

function countNewlinesBefore(text, idx) {
  let n = 0;
  for (let i = 0; i < idx && i < text.length; i += 1) {
    if (text[i] === '\n') n += 1;
  }
  return n;
}

// CommonMark §4.7 reference link definition parser at the start of a paragraph block.
function tryConsumeReferenceDef(text) {
  let i = 0;
  let leadSpaces = 0;
  while (i < text.length && text[i] === ' ' && leadSpaces < 3) {
    i += 1;
    leadSpaces += 1;
  }
  if (text[i] !== '[') return null;
  i += 1;
  let hasLabelChar = false;
  let labelLen = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\' && i + 1 < text.length) {
      hasLabelChar = true;
      labelLen += 2;
      i += 2;
      continue;
    }
    if (ch === '[') return null;
    if (ch === ']') break;
    if (!/\s/.test(ch)) hasLabelChar = true;
    labelLen += 1;
    if (labelLen > 999) return null;
    i += 1;
  }
  if (!hasLabelChar || text[i] !== ']' || text[i + 1] !== ':') return null;
  i += 2;

  // Optional spaces/tabs and at most one newline before destination
  while (i < text.length && (text[i] === ' ' || text[i] === '\t')) i += 1;
  if (text[i] === '\n') {
    i += 1;
    while (i < text.length && (text[i] === ' ' || text[i] === '\t')) i += 1;
  }
  if (i >= text.length || text[i] === '\n') return null;

  const destOffset = i;
  const dest = consumeBalancedDest(text, i);
  if (!dest) return null;
  i = dest.next;

  // Save valid no-title end position if followed only by spaces/tabs to EOL/EOF
  const wsStart = i;
  while (i < text.length && (text[i] === ' ' || text[i] === '\t')) i += 1;
  const hasInlineWs = i > wsStart;
  const eolNoTitle = i >= text.length || text[i] === '\n' ? (i < text.length ? i + 1 : i) : -1;

  // Optional title on same line (requires separating whitespace) or next line
  let titleStart = -1;
  if (hasInlineWs && i < text.length && text[i] !== '\n') {
    titleStart = i;
  } else if (eolNoTitle !== -1 && i < text.length && text[i] === '\n') {
    let j = i + 1;
    while (j < text.length && (text[j] === ' ' || text[j] === '\t')) j += 1;
    if (j < text.length && (text[j] === '"' || text[j] === "'" || text[j] === '(')) {
      titleStart = j;
    }
  }

  if (titleStart !== -1) {
    const titleEnd = consumeQuotedTitle(text, titleStart);
    if (titleEnd !== null) {
      let k = titleEnd;
      while (k < text.length && (text[k] === ' ' || text[k] === '\t')) k += 1;
      if (k >= text.length || text[k] === '\n') {
        const endPos = k < text.length ? k + 1 : k;
        return { rawDest: dest.raw, destOffset, endPos };
      }
    }
  }

  if (eolNoTitle !== -1) {
    return { rawDest: dest.raw, destOffset, endPos: eolNoTitle };
  }
  return null;
}

function scanInlineLinksInBlock(text, startLine, links, errors) {
  let pos = 0;
  while (pos < text.length) {
    const ch = text[pos];
    if (ch === '\\' && pos + 1 < text.length && isAsciiPunctuation(text[pos + 1])) {
      pos += 2;
      continue;
    }
    if (ch === '`') {
      let run = 1;
      while (pos + run < text.length && text[pos + run] === '`') run += 1;
      let closeIdx = -1;
      let j = pos + run;
      while (j < text.length) {
        if (text[j] === '`') {
          let closeRun = 1;
          while (j + closeRun < text.length && text[j + closeRun] === '`') closeRun += 1;
          if (closeRun === run) {
            closeIdx = j;
            break;
          }
          j += closeRun;
        } else {
          j += 1;
        }
      }
      pos = closeIdx !== -1 ? closeIdx + run : pos + run;
      continue;
    }
    if (ch === '<') {
      // Skip autolinks (<scheme:...> or <email@host>) and HTML comments (<!-- ... -->)
      if (text.startsWith('<!--', pos)) {
        const endComment = text.indexOf('-->', pos + 4);
        if (endComment !== -1) {
          pos = endComment + 3;
          continue;
        }
      }
      const closeGt = text.indexOf('>', pos + 1);
      if (closeGt !== -1) {
        const inner = text.slice(pos + 1, closeGt);
        if (/^[a-zA-Z][a-zA-Z0-9+.-]{1,31}:[^\s<>]*$/.test(inner) || /^[^\s<>@]+@[^\s<>@]+$/.test(inner)) {
          pos = closeGt + 1;
          continue;
        }
      }
      pos += 1;
      continue;
    }
    if (ch !== '[') {
      pos += 1;
      continue;
    }

    // Match balanced [...] skipping escaped chars and inline code spans inside label
    let closeBracket = -1;
    let bracketDepth = 1;
    let c = pos + 1;
    while (c < text.length) {
      if (text[c] === '\\' && c + 1 < text.length && isAsciiPunctuation(text[c + 1])) {
        c += 2;
        continue;
      }
      if (text[c] === '`') {
        let run = 1;
        while (c + run < text.length && text[c + run] === '`') run += 1;
        let closeCode = -1;
        let j = c + run;
        while (j < text.length) {
          if (text[j] === '`') {
            let closeRun = 1;
            while (j + closeRun < text.length && text[j + closeRun] === '`') closeRun += 1;
            if (closeRun === run) {
              closeCode = j;
              break;
            }
            j += closeRun;
          } else {
            j += 1;
          }
        }
        c = closeCode !== -1 ? closeCode + run : c + run;
        continue;
      }
      if (text[c] === '[') bracketDepth += 1;
      else if (text[c] === ']') {
        bracketDepth -= 1;
        if (bracketDepth === 0) {
          closeBracket = c;
          break;
        }
      }
      c += 1;
    }
    if (closeBracket === -1 || text[closeBracket + 1] !== '(') {
      pos += 1;
      continue;
    }

    // Parse inline link destination and optional title per CommonMark §6.3
    let cur = closeBracket + 2;
    while (cur < text.length && /\s/.test(text[cur])) cur += 1;
    if (cur >= text.length) {
      pos += 1;
      continue;
    }
    if (text[cur] === ')') {
      // Empty destination [text]()
      pos = cur + 1;
      continue;
    }
    const destOffset = cur;
    const dest = consumeBalancedDest(text, cur);
    if (!dest) {
      pos += 1;
      continue;
    }
    cur = dest.next;
    const wsStart = cur;
    while (cur < text.length && /\s/.test(text[cur])) cur += 1;
    const hadWs = cur > wsStart;
    if (cur < text.length && text[cur] !== ')') {
      if (!hadWs) {
        pos += 1;
        continue;
      }
      const titleEnd = consumeQuotedTitle(text, cur);
      if (titleEnd === null) {
        pos += 1;
        continue;
      }
      cur = titleEnd;
      while (cur < text.length && /\s/.test(text[cur])) cur += 1;
    }
    if (cur >= text.length || text[cur] !== ')') {
      pos += 1;
      continue;
    }

    // Also scan inside the label for nested images (e.g., [![img](a.png)](b.md))
    const labelText = text.slice(pos + 1, closeBracket);
    if (labelText.includes('![')) {
      scanInlineLinksInBlock(labelText, startLine + countNewlinesBefore(text, pos + 1), links, errors);
    }

    const lineNo = startLine + countNewlinesBefore(text, destOffset);
    const parsed = parseLinkDestination(dest.raw);
    if (parsed.kind === 'relative') links.push({ line: lineNo, raw: parsed.raw, target: parsed.target });
    else if (parsed.kind === 'invalid') errors.push(`line ${lineNo}: ${parsed.error}`);
    pos = cur + 1;
  }
}

function stripBlockquotePrefix(line) {
  let rest = line;
  let quoteDepth = 0;
  for (;;) {
    const m = rest.match(/^ {0,3}> ?(.*)$/);
    if (!m) break;
    quoteDepth += 1;
    rest = m[1];
  }
  return { quoteDepth, body: rest };
}

export function extractMarkdownRelativeLinks(markdownText) {
  const links = [];
  const errors = [];
  const lines = String(markdownText ?? '').replace(/\r\n?/g, '\n').split('\n');

  let fence = null;
  let paraLines = [];
  let paraStartLine = 1;
  let paraQuoteDepth = 0;
  let listItemActive = false;

  const flushParagraph = () => {
    if (paraLines.length === 0) return;
    let remaining = paraLines.join('\n');
    let curLine = paraStartLine;
    // Strip zero or more CommonMark §4.7 reference link definitions from start of paragraph
    while (remaining.length > 0) {
      const refDef = tryConsumeReferenceDef(remaining);
      if (!refDef) break;
      const defLine = curLine + countNewlinesBefore(remaining, refDef.destOffset);
      const parsed = parseLinkDestination(refDef.rawDest);
      if (parsed.kind === 'relative') links.push({ line: defLine, raw: parsed.raw, target: parsed.target });
      else if (parsed.kind === 'invalid') errors.push(`line ${defLine}: ${parsed.error}`);
      curLine += countNewlinesBefore(remaining, refDef.endPos);
      remaining = remaining.slice(refDef.endPos);
    }
    if (remaining.trim()) {
      scanInlineLinksInBlock(remaining, curLine, links, errors);
    }
    paraLines = [];
  };

  for (let idx = 0; idx < lines.length; idx += 1) {
    const lineNo = idx + 1;
    const { quoteDepth, body } = stripBlockquotePrefix(lines[idx]);

    // Close an open fenced code block if enclosing blockquote ended
    if (fence && quoteDepth < fence.quoteDepth) {
      fence = null;
    }

    if (fence) {
      const closeMatch = body.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
      if (closeMatch && closeMatch[1][0] === fence.ch && closeMatch[1].length >= fence.len) {
        fence = null;
      }
      continue;
    }

    // Blank line flushes paragraph
    if (!body.trim()) {
      flushParagraph();
      continue;
    }

    // Check fenced code block opening (CommonMark §4.5: backtick fence info string cannot contain backticks)
    const openMatch = body.match(/^( *)(`{3,}|~{3,})(.*)$/);
    if (openMatch) {
      const indent = openMatch[1].length;
      const ch = openMatch[2][0];
      const len = openMatch[2].length;
      const info = openMatch[3];
      const validIndent = indent <= 3 || (listItemActive && indent <= 7);
      if (validIndent && !(ch === '`' && info.includes('`'))) {
        flushParagraph();
        fence = { ch, len, quoteDepth };
        continue;
      }
    }

    // Indented code block (CommonMark §4.4: 4+ spaces or leading tab outside paragraph and outside list)
    if (paraLines.length === 0 && !listItemActive && /^(?: {4}|\t)/.test(body)) {
      continue;
    }

    // Thematic break flushes paragraph
    if (/^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/.test(body)) {
      flushParagraph();
      listItemActive = false;
      continue;
    }

    // ATX heading is its own single-line block
    if (/^ {0,3}#{1,6}(?:[ \t]|$)/.test(body)) {
      flushParagraph();
      listItemActive = false;
      scanInlineLinksInBlock(body, lineNo, links, errors);
      continue;
    }

    // List item marker starts a new block
    const listMatch = body.match(/^( *)(?:[-*+]|\d{1,9}[.)])[ \t]+(.*)$/);
    if (listMatch && (listMatch[1].length <= 3 || listItemActive)) {
      flushParagraph();
      listItemActive = true;
      paraStartLine = lineNo;
      paraQuoteDepth = quoteDepth;
      // Check if list item immediately opens a fenced code block (e.g. "- ```md")
      const itemFence = listMatch[2].match(/^(`{3,}|~{3,})(.*)$/);
      if (itemFence && !(itemFence[1][0] === '`' && itemFence[2].includes('`'))) {
        fence = { ch: itemFence[1][0], len: itemFence[1].length, quoteDepth };
      } else {
        paraLines.push(listMatch[2]);
      }
      continue;
    }

    if (paraLines.length > 0 && quoteDepth !== paraQuoteDepth) {
      flushParagraph();
    }
    if (paraLines.length === 0) {
      if (!/^(?: {2,}|\t)/.test(body)) listItemActive = false;
      paraStartLine = lineNo;
      paraQuoteDepth = quoteDepth;
    }
    paraLines.push(body);
  }
  flushParagraph();
  return { links, errors };
}

function inspectRulesChain({ activeMode, repoRoot, repoIdentity, externalDir, canonicalExternalDir = null, env }) {
  const isExternal = activeMode === 'external';
  let canonicalExtDir = null;
  if (isExternal) {
    if (canonicalExternalDir) {
      canonicalExtDir = canonicalExternalDir;
    } else {
      try {
        canonicalExtDir = resolveCanonicalPath(externalDir);
      } catch (err) {
        if (isAccessDeniedError(err)) {
          return {
            status: 'blocked',
            path: EXT_RULES_FILENAME,
            absPath: path.join(externalDir, EXT_RULES_FILENAME),
            checkedAbsentPaths: [],
            files: [],
            error: `Permission denied accessing external directory: ${err.message}`,
          };
        }
        return {
          status: 'invalid',
          path: EXT_RULES_FILENAME,
          absPath: path.join(externalDir, EXT_RULES_FILENAME),
          checkedAbsentPaths: [],
          files: [],
          error: `Cannot resolve external directory: ${err instanceof Error ? err.message : String(err)}`,
        };
      }
    }
  }
  const canonicalRepoRoot = resolveCanonicalPath(repoRoot);
  const entryAbs = isExternal
    ? path.join(canonicalExtDir, EXT_RULES_FILENAME)
    : path.join(canonicalRepoRoot, IN_REPO_RULES_REL);
  const entryDisplay = isExternal ? EXT_RULES_FILENAME : IN_REPO_RULES_REL;

  // Check whether optional rules.md exists (preserving EACCES/EPERM as blocked)
  const entryAncestorCheck = checkFileAncestorsSafety(entryAbs, entryDisplay);
  if (!entryAncestorCheck.safe) {
    return {
      status: entryAncestorCheck.sandboxBlocked ? 'blocked' : 'invalid',
      path: entryDisplay,
      absPath: entryAbs,
      checkedAbsentPaths: [],
      files: [],
      error: entryAncestorCheck.error,
    };
  }
  try {
    fs.lstatSync(normalizeMacSystemAlias(path.resolve(entryAbs)));
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return {
        status: 'none',
        path: null,
        absPath: null,
        checkedAbsentPaths: [isExternal ? entryAbs : IN_REPO_RULES_REL],
        files: [],
        error: null,
      };
    }
    if (isAccessDeniedError(err)) {
      return {
        status: 'blocked',
        path: entryDisplay,
        absPath: entryAbs,
        checkedAbsentPaths: [],
        files: [],
        error: `Permission denied accessing ${entryDisplay}: ${err.message}`,
      };
    }
    return {
      status: 'invalid',
      path: entryDisplay,
      absPath: entryAbs,
      checkedAbsentPaths: [],
      files: [],
      error: `Cannot inspect ${entryDisplay}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const visited = new Set();
  const files = [];
  const queue = [{ absPath: entryAbs, label: entryDisplay, isMarkdown: true }];
  const gitMetaRoots = [repoIdentity.gitDir, repoIdentity.gitCommonDir]
    .filter(Boolean)
    .map(p => {
      try {
        return resolveCanonicalPath(p);
      } catch {
        return path.resolve(p);
      }
    });

  while (queue.length > 0) {
    const { absPath, label, isMarkdown } = queue.shift();
    const normalizedAbs = normalizeMacSystemAlias(path.resolve(absPath));
    const visitKey = CASE_FOLD ? normalizedAbs.toLowerCase() : normalizedAbs;
    if (visited.has(visitKey)) continue;
    visited.add(visitKey);

    if (isExternal) {
      if (!isSameOrInside(normalizedAbs, canonicalExtDir)) {
        return {
          status: 'invalid',
          path: entryDisplay,
          absPath: entryAbs,
          checkedAbsentPaths: [],
          files: [],
          error: `${label} escapes external workspace: ${absPath}`,
        };
      }
      for (const forbiddenSub of ['prep', 'runtime', 'worktrees']) {
        const subAbs = path.join(canonicalExtDir, forbiddenSub);
        if (isSameOrInside(normalizedAbs, subAbs)) {
          return {
            status: 'invalid',
            path: entryDisplay,
            absPath: entryAbs,
            checkedAbsentPaths: [],
            files: [],
            error: `${label} must not reside inside ephemeral ${forbiddenSub}/: ${absPath}`,
          };
        }
      }
      const cont = validateExternalContainment(normalizedAbs, label, repoIdentity, env, {
        checkVolatile: false,
        disallowAncestorOfRepo: false,
      });
      if (!cont.safe) {
        return {
          status: cont.sandboxBlocked ? 'blocked' : 'invalid',
          path: entryDisplay,
          absPath: entryAbs,
          checkedAbsentPaths: [],
          files: [],
          error: cont.error,
        };
      }
    } else {
      if (!isSameOrInside(normalizedAbs, canonicalRepoRoot)) {
        return {
          status: 'invalid',
          path: entryDisplay,
          absPath: entryAbs,
          checkedAbsentPaths: [],
          files: [],
          error: `${label} escapes repository root: ${absPath}`,
        };
      }
      for (const gm of gitMetaRoots) {
        if (isSameOrInside(normalizedAbs, gm)) {
          return {
            status: 'invalid',
            path: entryDisplay,
            absPath: entryAbs,
            checkedAbsentPaths: [],
            files: [],
            error: `${label} must not reside inside Git metadata: ${absPath}`,
          };
        }
      }
      const relFromRepo = normalizeRelPosix(path.relative(canonicalRepoRoot, normalizedAbs));
      const relLower = relFromRepo.toLowerCase();
      if (
        !relFromRepo ||
        relFromRepo.startsWith('..') ||
        relLower === '.git' ||
        relLower.startsWith('.git/')
      ) {
        return {
          status: 'invalid',
          path: entryDisplay,
          absPath: entryAbs,
          checkedAbsentPaths: [],
          files: [],
          error: `${label} resolves outside repository worktree or inside .git/: ${absPath}`,
        };
      }
      if (
        relLower === IN_REPO_GITIGNORE_REL ||
        relLower === IN_REPO_PREP_REL ||
        relLower.startsWith(`${IN_REPO_PREP_REL}/`) ||
        relLower === IN_REPO_RUNTIME_REL ||
        relLower.startsWith(`${IN_REPO_RUNTIME_REL}/`)
      ) {
        return {
          status: 'invalid',
          path: entryDisplay,
          absPath: entryAbs,
          checkedAbsentPaths: [],
          files: [],
          error: `${label} collides with reserved ${STATE_DIR_NAME}/ path: ${relFromRepo}`,
        };
      }
    }

    const readRes = readRegularFileStrict(normalizedAbs, label);
    if (readRes.status === 'missing') {
      return {
        status: 'invalid',
        path: entryDisplay,
        absPath: entryAbs,
        checkedAbsentPaths: [],
        files: [],
        error: `${label} does not exist: ${absPath}`,
      };
    }
    if (readRes.status !== 'ok') {
      return {
        status: readRes.status === 'blocked' ? 'blocked' : 'invalid',
        path: entryDisplay,
        absPath: entryAbs,
        checkedAbsentPaths: [],
        files: [],
        error: readRes.error,
      };
    }

    const displayPath = isExternal
      ? normalizeRelPosix(path.relative(canonicalExtDir, normalizedAbs))
      : normalizeRelPosix(path.relative(canonicalRepoRoot, normalizedAbs));

    if (!isExternal && repoIdentity.isGitRepo) {
      const tracked = checkGitTracked(repoIdentity.gitTop, displayPath, env);
      if (tracked.status === 'untracked') {
        return {
          status: 'invalid',
          path: entryDisplay,
          absPath: entryAbs,
          checkedAbsentPaths: [],
          files: [],
          error: `In-repo ${displayPath} must be Git-tracked (present-but-untracked rules fail closed)`,
        };
      }
      if (tracked.status === 'error') {
        return {
          status: 'invalid',
          path: entryDisplay,
          absPath: entryAbs,
          checkedAbsentPaths: [],
          files: [],
          error: `Failed checking Git tracking for ${displayPath}: ${tracked.error}`,
        };
      }
      const ignored = checkGitIgnored(repoIdentity.gitTop, displayPath, env);
      if (ignored.status === 'ignored') {
        return {
          status: 'invalid',
          path: entryDisplay,
          absPath: entryAbs,
          checkedAbsentPaths: [],
          files: [],
          error: `In-repo ${displayPath} must not be matched by .gitignore (even if force-tracked)`,
        };
      }
      if (ignored.status === 'error') {
        return {
          status: 'invalid',
          path: entryDisplay,
          absPath: entryAbs,
          checkedAbsentPaths: [],
          files: [],
          error: `Failed checking .gitignore status for ${displayPath}: ${ignored.error}`,
        };
      }
    }

    files.push({ path: displayPath, sha256: readRes.sha256 });

    if (isMarkdown) {
      let text;
      try {
        text = UTF8_STRICT.decode(readRes.bytes);
      } catch {
        return {
          status: 'invalid',
          path: entryDisplay,
          absPath: entryAbs,
          checkedAbsentPaths: [],
          files: [],
          error: `${label} must be valid UTF-8 Markdown`,
        };
      }
      const extracted = extractMarkdownRelativeLinks(text);
      if (extracted.errors.length > 0) {
        return {
          status: 'invalid',
          path: entryDisplay,
          absPath: entryAbs,
          checkedAbsentPaths: [],
          files: [],
          error: `${displayPath}: ${extracted.errors[0]}`,
        };
      }
      for (const link of extracted.links) {
        const nextAbs = path.resolve(path.dirname(normalizedAbs), link.target);
        queue.push({
          absPath: nextAbs,
          label: `linked rule doc "${link.raw}" (from ${displayPath}:${link.line})`,
          isMarkdown: MARKDOWN_EXT_RE.test(nextAbs),
        });
      }
    }
  }

  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return {
    status: 'valid',
    path: entryDisplay,
    absPath: entryAbs,
    checkedAbsentPaths: [],
    files,
    error: null,
  };
}

function inspectPrepDirInputs({ prepDir, source = 'explicit', activeMode, repoIdentity, env, homeDir }) {
  const expanded = expandHomePath(prepDir, homeDir, '--prep-dir');
  const absPrepDir = path.resolve(expanded);
  const dirCheck = checkDirComponentsSafety(absPrepDir, '--prep-dir');
  if (!dirCheck.safe) {
    return {
      status: dirCheck.sandboxBlocked ? 'blocked' : 'invalid',
      source,
      path: absPrepDir,
      files: [],
      error: dirCheck.error,
    };
  }
  const normalizedDir = dirCheck.normalizedTarget;

  let canonicalPrepDir = normalizedDir;
  if (activeMode === 'external') {
    const cont = validateExternalContainment(normalizedDir, '--prep-dir', repoIdentity, env, {
      checkVolatile: true,
      disallowAncestorOfRepo: true,
    });
    if (!cont.safe) {
      return {
        status: cont.sandboxBlocked ? 'blocked' : 'invalid',
        source,
        path: normalizedDir,
        files: [],
        error: cont.error,
      };
    }
    canonicalPrepDir = cont.canonicalDir;
  } else {
    try {
      canonicalPrepDir = resolveCanonicalPath(normalizedDir);
    } catch (err) {
      if (isAccessDeniedError(err)) {
        return {
          status: 'blocked',
          source,
          path: normalizedDir,
          files: [],
          error: `Permission denied resolving --prep-dir: ${err.message}`,
        };
      }
    }
    const gitMetaRoots = [repoIdentity.gitDir, repoIdentity.gitCommonDir]
      .filter(Boolean)
      .map(p => {
        try {
          return resolveCanonicalPath(p);
        } catch {
          return path.resolve(p);
        }
      });
    for (const gm of gitMetaRoots) {
      if (isSameOrInside(canonicalPrepDir, gm)) {
        return {
          status: 'invalid',
          source,
          path: canonicalPrepDir,
          files: [],
          error: `--prep-dir must not reside inside Git metadata: ${canonicalPrepDir}`,
        };
      }
    }
  }

  let rootStat;
  try {
    rootStat = fs.lstatSync(canonicalPrepDir);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { status: 'missing', source, path: canonicalPrepDir, files: [], error: null };
    }
    if (isAccessDeniedError(err)) {
      return {
        status: 'blocked',
        source,
        path: canonicalPrepDir,
        files: [],
        error: `Permission denied accessing --prep-dir: ${err.message}`,
      };
    }
    return {
      status: 'invalid',
      source,
      path: canonicalPrepDir,
      files: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return {
      status: 'invalid',
      source,
      path: canonicalPrepDir,
      files: [],
      error: `--prep-dir must be a regular non-symlink directory: ${canonicalPrepDir}`,
    };
  }

  const files = [];
  const stack = [canonicalPrepDir];
  while (stack.length > 0) {
    const cur = stack.pop();
    let names;
    try {
      names = fs.readdirSync(cur).sort();
    } catch (err) {
      return {
        status: isAccessDeniedError(err) ? 'blocked' : 'invalid',
        source,
        path: canonicalPrepDir,
        files: [],
        error: `Cannot read --prep-dir directory "${cur}": ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    for (let i = names.length - 1; i >= 0; i -= 1) {
      const child = path.join(cur, names[i]);
      let st;
      try {
        st = fs.lstatSync(child);
      } catch (err) {
        return {
          status: isAccessDeniedError(err) ? 'blocked' : 'invalid',
          source,
          path: canonicalPrepDir,
          files: [],
          error: `Cannot inspect --prep-dir entry "${child}": ${err instanceof Error ? err.message : String(err)}`,
        };
      }
      if (st.isSymbolicLink()) {
        return {
          status: 'invalid',
          source,
          path: canonicalPrepDir,
          files: [],
          error: `--prep-dir must not contain symbolic links: ${child}`,
        };
      }
      if (st.isDirectory()) {
        stack.push(child);
      } else if (st.isFile()) {
        const readRes = readRegularFileStrict(child, `--prep-dir file ${child}`);
        if (readRes.status !== 'ok') {
          return {
            status: readRes.status === 'blocked' ? 'blocked' : 'invalid',
            source,
            path: canonicalPrepDir,
            files: [],
            error: readRes.error,
          };
        }
        files.push({
          path: normalizeRelPosix(path.relative(canonicalPrepDir, child)),
          sha256: readRes.sha256,
        });
      } else {
        return {
          status: 'invalid',
          source,
          path: canonicalPrepDir,
          files: [],
          error: `--prep-dir must contain only regular files and directories: ${child}`,
        };
      }
    }
  }
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { status: 'ok', source, path: canonicalPrepDir, files, error: null };
}

function inspectExternalGitExcludeLeak(repoIdentity) {
  if (!repoIdentity.isGitRepo || !repoIdentity.gitCommonDir) {
    return { status: 'clean', error: null };
  }
  const excludePath = path.join(repoIdentity.gitCommonDir, 'info', 'exclude');
  const readRes = readRegularFileStrict(excludePath, '.git/info/exclude');
  if (readRes.status === 'missing') return { status: 'clean', error: null };
  if (readRes.status === 'blocked') return { status: 'blocked', error: readRes.error };
  if (readRes.status !== 'ok') return { status: 'leak', error: readRes.error };
  let text;
  try {
    text = UTF8_STRICT.decode(readRes.bytes);
  } catch {
    return { status: 'leak', error: '.git/info/exclude must be valid UTF-8' };
  }
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (/(?:^|\/)\.truth-lines(?:$|\/)/i.test(trimmed)) {
      return {
        status: 'leak',
        error: 'External zero-footprint violation: .git/info/exclude contains a .truth-lines entry',
      };
    }
  }
  return { status: 'clean', error: null };
}

function updateHashField(hasher, tag, payload) {
  const buf = Buffer.from(String(payload), 'utf8');
  hasher.update(`${tag}\0${buf.length}\0`);
  hasher.update(buf);
  hasher.update('\0');
}

function computeInputsHash({ activeMode, repoId, stateRoot, rulesRoot, rules, prepInputs }) {
  const hasher = crypto.createHash('sha256');
  updateHashField(hasher, 'SCHEMA', STATE_SCHEMA);
  updateHashField(hasher, 'MODE', activeMode);
  updateHashField(hasher, 'REPO_ID', repoId);
  updateHashField(hasher, 'STATE_ROOT', normalizePosixPath(stateRoot));
  updateHashField(hasher, 'RULES_ROOT', normalizePosixPath(rulesRoot));
  updateHashField(hasher, 'RULES_STATUS', rules.status);
  updateHashField(hasher, 'RULES_ABSENT_COUNT', rules.checkedAbsentPaths.length);
  for (const p of rules.checkedAbsentPaths) {
    updateHashField(hasher, 'RULES_ABSENT', p);
  }
  updateHashField(hasher, 'RULES_FILE_COUNT', rules.files.length);
  for (const f of rules.files) {
    updateHashField(hasher, 'RULES_FILE_PATH', f.path);
    updateHashField(hasher, 'RULES_FILE_SHA256', f.sha256);
  }
  if (prepInputs) {
    updateHashField(hasher, 'PREP_SOURCE', prepInputs.source ?? 'explicit');
    updateHashField(hasher, 'PREP_ROOT', normalizePosixPath(prepInputs.path));
    updateHashField(hasher, 'PREP_STATUS', prepInputs.status);
    updateHashField(hasher, 'PREP_FILE_COUNT', prepInputs.files.length);
    for (const f of prepInputs.files) {
      updateHashField(hasher, 'PREP_FILE_PATH', f.path);
      updateHashField(hasher, 'PREP_FILE_SHA256', f.sha256);
    }
  } else {
    updateHashField(hasher, 'PREP_STATUS', 'unbound');
  }
  return hasher.digest('hex').slice(0, 16);
}

export function resolveState({
  repoDir = '.',
  inRepo = false,
  external = false,
  externalDir = undefined,
  workspaceDir = undefined,
  remote = undefined,
  prepDir = undefined,
  env = process.env,
  homeDir = os.homedir(),
} = {}) {
  if (typeof repoDir !== 'string' || repoDir.trim() === '') {
    throw new Error('Invalid --repo argument: must be a non-empty directory path');
  }
  const rawExtDir = workspaceDir ?? externalDir;
  if (inRepo && (external || rawExtDir !== undefined)) {
    throw new Error('--in-repo cannot be combined with --external, --external-dir, or --workspace');
  }
  if (workspaceDir !== undefined && externalDir !== undefined && workspaceDir !== externalDir) {
    throw new Error('--workspace and --external-dir conflict; pass only one external directory');
  }

  const absRepo = path.resolve(repoDir);
  let repoStat;
  try {
    repoStat = fs.statSync(absRepo);
  } catch {
    throw new Error(`Repository path does not exist: ${absRepo}`);
  }
  if (!repoStat.isDirectory()) {
    throw new Error(`Repository path is not a directory: ${absRepo}`);
  }
  const realRepoDir = fs.realpathSync.native(absRepo);

  const identity = detectRepoIdentity(realRepoDir, {
    remoteName: remote,
    externalDir: rawExtDir,
    env,
    homeDir,
  });
  const repoRoot = identity.isGitRepo ? identity.gitTop : realRepoDir;

  const extPaths = resolveExternalPaths({
    repoId: identity.repoId,
    worktreePath: identity.worktreePath,
    isLinkedWorktree: identity.isLinkedWorktree,
    externalDir: rawExtDir,
    env,
    homeDir,
  });

  const extSafety = validateExternalDirSafety(extPaths.externalDir, identity, env, [
    extPaths.rootPrepDir,
    extPaths.rootRuntimeDir,
    extPaths.worktreesDir,
    extPaths.worktreeDir,
    extPaths.prepDir,
    extPaths.runtimeDir,
  ]);
  const extProbe = extSafety.sandboxBlocked
    ? { present: false, sandboxBlocked: true, unsafeArtifact: false }
    : probeExternalBindingDir(extPaths.externalDir);
  const extBindingPresent = extProbe.present;
  const hasMultipleExistingExternalBindings = Boolean(
    identity.remoteAmbiguous && Array.isArray(identity.ambiguousBoundRepoIds) && identity.ambiguousBoundRepoIds.length > 1
  );
  const extSandboxBlocked = Boolean(extSafety.sandboxBlocked || extProbe.sandboxBlocked || identity.probeSandboxBlocked);
  const explicitExternal = Boolean(external || rawExtDir !== undefined);

  let hasInRepoDir = false;
  try {
    fs.lstatSync(path.join(repoRoot, STATE_DIR_NAME));
    hasInRepoDir = true;
  } catch (err) {
    if (err && err.code !== 'ENOENT') hasInRepoDir = true;
  }

  // Dynamic mode precedence: explicit flags win; otherwise in-repo .truth-lines/ wins;
  // otherwise any existing external binding(s) or blocked external probe activates external mode (fail closed).
  let activeMode = 'in-repo';
  if (explicitExternal) activeMode = 'external';
  else if (inRepo) activeMode = 'in-repo';
  else if (hasInRepoDir) activeMode = 'in-repo';
  else if (extBindingPresent || hasMultipleExistingExternalBindings || extSandboxBlocked) activeMode = 'external';

  const externalDormant = activeMode === 'in-repo' && (extBindingPresent || hasMultipleExistingExternalBindings);
  const unretiredPrepDrafts = extSandboxBlocked
    ? { status: 'blocked', files: [], error: extSafety.error ?? 'External workspace read denied by sandbox' }
    : activeMode === 'external' || externalDormant
      ? inspectExternalPrepDrafts(extPaths)
      : { status: 'none', files: [], error: null };

  const canonicalExtDir = extSafety.safe && extSafety.canonicalDir ? extSafety.canonicalDir : extPaths.externalDir;
  const canonicalExtPrepDir = extPaths.isLinkedWorktree
    ? path.join(canonicalExtDir, 'worktrees', extPaths.worktreeKey, 'prep')
    : path.join(canonicalExtDir, 'prep');
  const canonicalExtRuntimeDir = extPaths.isLinkedWorktree
    ? path.join(canonicalExtDir, 'worktrees', extPaths.worktreeKey, 'runtime')
    : path.join(canonicalExtDir, 'runtime');
  const canonicalExtDefaultRules = path.join(canonicalExtDir, EXT_RULES_FILENAME);

  const externalSummary = {
    source: extPaths.source,
    externalRoot: extPaths.externalRoot,
    repoKey: extPaths.repoKey,
    isLinkedWorktree: identity.isLinkedWorktree,
    worktreeKey: extPaths.worktreeKey,
    externalDir: canonicalExtDir,
    prepDir: canonicalExtPrepDir,
    runtimeDir: canonicalExtRuntimeDir,
    defaultRulesPath: canonicalExtDefaultRules,
    bindingPresent: extBindingPresent || hasMultipleExistingExternalBindings,
    dormant: externalDormant,
    unretiredPrepDrafts,
    safety: {
      safe: extSafety.safe,
      sandboxBlocked: extSandboxBlocked,
      reason: extSafety.reason ?? (extSandboxBlocked ? 'sandbox_read_blocked' : null),
      error: extSafety.error ?? null,
    },
  };

  const reasons = [];
  let blocked = false;
  const footprintLeaks = [];

  if (activeMode === 'external') {
    if (hasInRepoDir) {
      footprintLeaks.push(STATE_DIR_NAME);
      reasons.push(`External zero-footprint violation: target repository contains ${STATE_DIR_NAME}`);
    }
    const excludeCheck = inspectExternalGitExcludeLeak(identity);
    if (excludeCheck.status === 'blocked') {
      blocked = true;
      reasons.push(excludeCheck.error);
    } else if (excludeCheck.status === 'leak') {
      footprintLeaks.push('.git/info/exclude');
      reasons.push(excludeCheck.error);
    }
    if (extSandboxBlocked) {
      blocked = true;
      reasons.push(extSafety.error ?? 'External workspace read denied by sandbox');
    } else if (!extSafety.safe) {
      reasons.push(extSafety.error ?? 'External workspace failed path safety validation');
    }
    if (identity.remoteAmbiguous) {
      reasons.push(
        `Multiple distinct Git remotes detected (${identity.candidateRepoIds.join(', ')}); pass --remote <name> to select the canonical remote`
      );
    }
    if (unretiredPrepDrafts.status === 'blocked') {
      blocked = true;
      reasons.push(unretiredPrepDrafts.error ?? 'External prep/ directory read denied by sandbox');
    } else if (unretiredPrepDrafts.status === 'invalid') {
      reasons.push(unretiredPrepDrafts.error ?? 'External prep/ directory is invalid');
    }
  }

  let gitignore = null;
  if (activeMode === 'in-repo') {
    gitignore = inspectInRepoGitignore(repoRoot, identity, env);
    if (gitignore.status === 'missing' || gitignore.status === 'invalid') {
      reasons.push(gitignore.error);
    }
  }

  let rules = {
    status: 'none',
    path: null,
    absPath: null,
    checkedAbsentPaths: [],
    files: [],
    error: null,
  };
  if (activeMode === 'in-repo' || (!extSandboxBlocked && extSafety.safe)) {
    rules = inspectRulesChain({
      activeMode,
      repoRoot,
      repoIdentity: identity,
      externalDir: canonicalExtDir,
      canonicalExternalDir: extSafety.safe ? canonicalExtDir : null,
      env,
    });
    if (rules.status === 'blocked') {
      blocked = true;
      reasons.push(rules.error);
    } else if (rules.status === 'invalid') {
      reasons.push(rules.error);
    }
  }

  const defaultActivePrepDir =
    activeMode === 'external' ? canonicalExtPrepDir : path.join(repoRoot, IN_REPO_PREP_REL);
  let prepInputs = null;
  if (prepDir !== undefined) {
    prepInputs = inspectPrepDirInputs({
      prepDir,
      source: 'explicit',
      activeMode,
      repoIdentity: identity,
      env,
      homeDir,
    });
    if (prepInputs.status === 'blocked') {
      blocked = true;
      reasons.push(prepInputs.error);
    } else if (prepInputs.status === 'invalid') {
      reasons.push(prepInputs.error);
    }
  } else if (activeMode === 'in-repo' || (!extSandboxBlocked && extSafety.safe)) {
    prepInputs = inspectPrepDirInputs({
      prepDir: defaultActivePrepDir,
      source: 'default',
      activeMode,
      repoIdentity: identity,
      env,
      homeDir,
    });
    if (prepInputs.status === 'blocked') {
      blocked = true;
      reasons.push(prepInputs.error);
    } else if (prepInputs.status === 'invalid') {
      reasons.push(prepInputs.error);
    }
  }

  const state = blocked ? 'blocked' : reasons.length > 0 ? 'broken' : 'ready';
  const stateRoot = activeMode === 'external' ? canonicalExtDir : path.join(repoRoot, STATE_DIR_NAME);
  const rulesRoot = activeMode === 'external' ? canonicalExtDir : repoRoot;
  const activePrepDir = prepInputs ? prepInputs.path : defaultActivePrepDir;
  const activeRuntimeDir = activeMode === 'external' ? canonicalExtRuntimeDir : path.join(repoRoot, IN_REPO_RUNTIME_REL);

  const inputsHash =
    state === 'ready'
      ? computeInputsHash({
          activeMode,
          repoId: identity.repoId,
          stateRoot,
          rulesRoot,
          rules,
          prepInputs,
        })
      : null;

  return {
    schema: STATE_SCHEMA,
    activeMode,
    state,
    intact: state === 'ready',
    reasons,
    repo: {
      repoDir: realRepoDir,
      gitTop: repoRoot,
      isGitRepo: identity.isGitRepo,
      isLinkedWorktree: identity.isLinkedWorktree,
      worktreePath: identity.worktreePath,
      primaryAnchor: identity.primaryAnchor,
      repoId: identity.repoId,
      selectedRemote: identity.selectedRemote,
      remoteAmbiguous: identity.remoteAmbiguous,
      ambiguousBoundRepoIds: identity.ambiguousBoundRepoIds,
      candidateRepoIds: identity.candidateRepoIds,
    },
    paths: {
      stateRoot,
      prepDir: activePrepDir,
      runtimeDir: activeRuntimeDir,
      gitignorePath: activeMode === 'in-repo' ? path.join(repoRoot, IN_REPO_GITIGNORE_REL) : null,
      defaultRulesPath: activeMode === 'external' ? canonicalExtDefaultRules : path.join(repoRoot, IN_REPO_RULES_REL),
    },
    footprintLeaks,
    gitignore,
    rules,
    prepInputs,
    external: externalSummary,
    inputs_hash: inputsHash,
  };
}

function main() {
  try {
    const parsedCli = parseArgs({
      tokens: true,
      options: {
        repo: { type: 'string', default: '.' },
        'in-repo': { type: 'boolean', default: false },
        external: { type: 'boolean', default: false },
        'external-dir': { type: 'string' },
        workspace: { type: 'string' },
        remote: { type: 'string' },
        'prep-dir': { type: 'string' },
        'verify-inputs-hash': { type: 'string' },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
    const seenOptions = new Set();
    for (const token of parsedCli.tokens) {
      if (token.kind !== 'option') continue;
      if (seenOptions.has(token.name)) {
        throw new Error(`Duplicate option: --${token.name}`);
      }
      seenOptions.add(token.name);
    }
    const { values } = parsedCli;
    if (values.help) {
      process.stdout.write(USAGE);
      process.exitCode = 0;
      return;
    }
    const verifyHash = values['verify-inputs-hash'];
    if (verifyHash !== undefined && !HASH16_RE.test(verifyHash)) {
      throw new Error(`Invalid --verify-inputs-hash format (expected 16 lowercase hex chars): ${verifyHash}`);
    }

    const res = resolveState({
      repoDir: values.repo,
      inRepo: values['in-repo'],
      external: values.external,
      externalDir: values['external-dir'],
      workspaceDir: values.workspace,
      remote: values.remote,
      prepDir: values['prep-dir'],
    });

    if (res.state !== 'ready') {
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      process.exitCode = 1;
      return;
    }

    if (verifyHash !== undefined) {
      const matched = res.inputs_hash === verifyHash;
      const out = {
        ...res,
        expected_inputs_hash: verifyHash,
        matched,
        ...(matched ? {} : { error: 'inputs_changed' }),
      };
      process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
      process.exitCode = matched ? 0 : 2;
      return;
    }

    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    process.exitCode = 0;
  } catch (err) {
    process.stderr.write(`${JSON.stringify({ schema: STATE_SCHEMA, error: err instanceof Error ? err.message : String(err) })}\n`);
    process.exitCode = 1;
  }
}

if (isMainScript(import.meta.url)) main();
