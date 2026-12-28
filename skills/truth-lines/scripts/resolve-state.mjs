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
  --prep-dir <dir>               Optional out-of-snapshot alignment directory validated and hashed into inputs_hash
  --rule-doc <path>              Additional split rule document to validate and hash into inputs_hash (repeatable)
  --verify-inputs-hash <16-hex>  Verify inputs_hash matches expected 16-hex digest (exit 0 match, 2 changed, 1 error)
  -h, --help                     Show this help message
`;

function isMainScript(metaUrl) {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync.native(process.argv[1]) === fs.realpathSync.native(fileURLToPath(metaUrl));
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
    const upper = key.toUpperCase();
    if (
      (upper.startsWith('GIT_') && upper !== 'GIT_EXEC_PATH') ||
      upper === 'LANGUAGE' ||
      upper === 'LANG' ||
      upper.startsWith('LC_')
    ) {
      delete env[key];
    }
  }
  env.GIT_OPTIONAL_LOCKS = '0';
  env.LC_ALL = 'C';
  env.LANG = 'C';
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
      status: null,
      signal: res.signal ?? null,
      stdout: typeof res.stdout === 'string' ? res.stdout : '',
      stderr: res.error.message,
      errorCode: res.error.code || 'SPAWN_ERROR',
    };
  }
  if (res.signal) {
    return {
      ok: false,
      status: null,
      signal: res.signal,
      stdout: typeof res.stdout === 'string' ? res.stdout : '',
      stderr: typeof res.stderr === 'string' && res.stderr ? res.stderr : `terminated by signal ${res.signal}`,
      errorCode: 'SIGNAL',
    };
  }
  return {
    ok: res.status === 0,
    status: res.status,
    signal: null,
    stdout: typeof res.stdout === 'string' ? res.stdout : '',
    stderr: typeof res.stderr === 'string' ? res.stderr : '',
    errorCode: null,
  };
}

function isConfirmedNotGitRepo(res) {
  return Boolean(
    res &&
      !res.errorCode &&
      !res.signal &&
      res.status === 128 &&
      /not a git repository/i.test(res.stderr)
  );
}

function hasGitMarkerInTree(startDir) {
  let cur = path.resolve(startDir);
  for (;;) {
    try {
      fs.lstatSync(path.join(cur, '.git'));
      return { found: true, blocked: false, error: null };
    } catch (err) {
      if (isAccessDeniedError(err)) {
        return { found: false, blocked: true, error: err.message };
      }
      if (err && err.code !== 'ENOENT' && err.code !== 'ENOTDIR') {
        return { found: true, blocked: false, error: err.message };
      }
    }
    try {
      const headSt = fs.lstatSync(path.join(cur, 'HEAD'));
      const objSt = fs.lstatSync(path.join(cur, 'objects'));
      const refSt = fs.lstatSync(path.join(cur, 'refs'));
      if (headSt.isFile() && objSt.isDirectory() && refSt.isDirectory()) {
        return { found: true, blocked: false, error: null };
      }
    } catch (err) {
      if (isAccessDeniedError(err)) {
        return { found: false, blocked: true, error: err.message };
      }
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return { found: false, blocked: false, error: null };
}

function classifyNotGitFailure(startDir, res, cmdDesc = 'git rev-parse') {
  if (res.errorCode === 'EACCES' || res.errorCode === 'EPERM') {
    return { kind: 'blocked', error: formatGitFailure(cmdDesc, res) };
  }
  if (res.errorCode === 'ENOENT') {
    const marker = hasGitMarkerInTree(startDir);
    if (marker.blocked) {
      return { kind: 'blocked', error: `Permission denied inspecting Git repository markers: ${marker.error}` };
    }
    if (!marker.found && !marker.error) {
      return { kind: 'not_git', error: null };
    }
    return {
      kind: 'error',
      error: `Git executable unavailable while inspecting Git repository (${res.stderr})`,
    };
  }
  if (res.errorCode || res.signal) {
    return { kind: 'error', error: formatGitFailure(cmdDesc, res) };
  }
  if (/must be run in a work tree/i.test(res.stderr)) {
    return {
      kind: 'error',
      error: `Target path is inside a bare repository or .git metadata rather than a Git work tree: ${startDir}`,
    };
  }
  if (isConfirmedNotGitRepo(res)) {
    const marker = hasGitMarkerInTree(startDir);
    if (marker.blocked) {
      return { kind: 'blocked', error: `Permission denied inspecting Git repository markers: ${marker.error}` };
    }
    if (marker.found || marker.error) {
      return {
        kind: 'error',
        error: `Broken or unreadable Git repository metadata detected: ${formatGitFailure(cmdDesc, res)}`,
      };
    }
    return { kind: 'not_git', error: null };
  }
  return { kind: 'error', error: formatGitFailure(cmdDesc, res) };
}

function formatGitFailure(cmdDesc, res) {
  if (res.signal) return `${cmdDesc} terminated by signal ${res.signal}`;
  if (res.errorCode) return `${cmdDesc} failed (${res.errorCode}): ${res.stderr}`;
  return `${cmdDesc} failed (exit ${res.status}): ${res.stderr.trim() || 'unknown git error'}`;
}

function normalizePosixPath(p) {
  return String(p ?? '').replace(/\\/g, '/').replace(/\/+$/, '') || '/';
}

function normalizeNativePath(p) {
  const raw = String(p ?? '');
  if (process.platform === 'win32') {
    return raw.replace(/\\/g, '/').replace(/\/+$/, '') || '/';
  }
  return raw.replace(/\/+$/, '') || '/';
}

function toPlatformRelativePath(baseDir, targetPath) {
  const rel = path.relative(baseDir, targetPath);
  return path.sep === '\\' ? rel.replace(/\\/g, '/') : rel;
}

function serializeCanonicalRoot(absPath) {
  const resolved = path.resolve(absPath);
  if (path.sep === '\\') {
    return resolved.replace(/\\/g, '/').replace(/\/+$/, '') || '/';
  }
  return resolved.length > 1 ? resolved.replace(/\/+$/, '') || '/' : resolved;
}

function stripTrailingUnescapedSpaces(line) {
  let end = line.length;
  if (end > 0 && line[end - 1] === '\r') end -= 1;
  while (end > 0 && line[end - 1] === ' ') {
    let bs = 0;
    for (let i = end - 2; i >= 0 && line[i] === '\\'; i -= 1) bs += 1;
    if (bs % 2 === 1) break;
    end -= 1;
  }
  return line.slice(0, end);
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
  const normWt = normalizeNativePath(String(worktreePath ?? ''));
  const digest = crypto.createHash('sha256').update(normWt, 'utf8').digest('hex').slice(0, 12);
  return `${makeSlug(path.basename(normWt), 40, 'worktree')}-${digest}`;
}

function expandHomePath(rawPath, homeDir = os.homedir(), label = 'external directory') {
  if (typeof rawPath !== 'string') {
    throw new Error(`Invalid ${label} path: must be a non-empty string`);
  }
  if (!rawPath || !rawPath.trim() || CONTROL_CHAR_RE.test(rawPath) || /^~(?:[\\/]+\.?)*$/.test(rawPath)) {
    throw new Error(`Invalid ${label} path: ${JSON.stringify(rawPath)}`);
  }
  if (rawPath.startsWith('~/') || (process.platform === 'win32' && rawPath.startsWith('~\\'))) {
    const expanded = path.join(homeDir, rawPath.slice(2));
    if (path.resolve(expanded) === path.resolve(homeDir)) {
      throw new Error(`Invalid ${label} path: ${JSON.stringify(rawPath)}`);
    }
    return expanded;
  }
  return rawPath;
}

function validateSuppliedPath(
  rawPath,
  { baseDir = process.cwd(), homeDir = os.homedir(), label = 'path', expectFile = false, allowMissingTail = false } = {}
) {
  if (typeof rawPath !== 'string' || !rawPath || !rawPath.trim() || CONTROL_CHAR_RE.test(rawPath)) {
    return {
      ok: false,
      sandboxBlocked: false,
      reason: 'invalid_path',
      error: `Invalid ${label} path: ${JSON.stringify(rawPath)}`,
    };
  }
  if (/^~(?:[\\/]+\.?)*$/.test(rawPath)) {
    return {
      ok: false,
      sandboxBlocked: false,
      reason: 'invalid_path',
      error: `Invalid ${label} path: ${JSON.stringify(rawPath)}`,
    };
  }
  if (expectFile) {
    const badFileSyntax =
      process.platform === 'win32'
        ? /[\\/]$/.test(rawPath) || /(?:^|[\\/])\.\.?$/.test(rawPath)
        : rawPath.endsWith('/') || /(?:^|\/)\.\.?$/.test(rawPath);
    if (badFileSyntax) {
      return {
        ok: false,
        sandboxBlocked: false,
        reason: 'invalid_path',
        error: `Invalid ${label} file path syntax: ${JSON.stringify(rawPath)}`,
      };
    }
  }

  let usedHomeExpansion = false;
  let anchor;
  let rawTail;
  if (rawPath.startsWith('~/') || (process.platform === 'win32' && rawPath.startsWith('~\\'))) {
    usedHomeExpansion = true;
    anchor = normalizeMacSystemAlias(path.resolve(homeDir));
    rawTail = rawPath.slice(2);
  } else if (path.isAbsolute(rawPath)) {
    const aliased = normalizeMacSystemAlias(rawPath);
    const parsed = path.parse(aliased);
    anchor = parsed.root;
    rawTail = aliased.slice(parsed.root.length);
  } else {
    anchor = normalizeMacSystemAlias(path.resolve(baseDir));
    rawTail = rawPath;
  }

  const sepRe = process.platform === 'win32' ? /[\\/]+/ : /\/+/;
  const segments = rawTail.split(sepRe).filter(s => s.length > 0);

  let cur = anchor;
  let missingStarted = false;
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i];
    const isLast = i === segments.length - 1;
    if (seg === '.') {
      if (missingStarted) {
        return {
          ok: false,
          sandboxBlocked: false,
          reason: 'invalid_path',
          error: `${label} cannot traverse "." beneath non-existent component: ${rawPath}`,
        };
      }
      try {
        const st = fs.lstatSync(cur);
        if (st.isSymbolicLink()) {
          return {
            ok: false,
            sandboxBlocked: false,
            reason: 'symlink_external_dir',
            symlinkPath: cur,
            error: `${label} path must not traverse or target a symbolic link: ${cur}`,
          };
        }
        if (!st.isDirectory()) {
          return {
            ok: false,
            sandboxBlocked: false,
            reason: 'non_directory_external_dir',
            error: `${label} path contains non-directory component: ${cur}`,
          };
        }
      } catch (err) {
        if (isAccessDeniedError(err)) {
          return {
            ok: false,
            sandboxBlocked: true,
            reason: 'sandbox_read_blocked',
            error: `Permission denied accessing ${label} "${cur}": ${err.message}`,
          };
        }
        if (err && err.code === 'ENOENT' && allowMissingTail) {
          missingStarted = true;
          continue;
        }
        return {
          ok: false,
          sandboxBlocked: false,
          reason: 'invalid_path',
          error: `${label} does not exist or cannot be inspected: ${rawPath}`,
        };
      }
      continue;
    }

    if (seg === '..') {
      if (missingStarted) {
        return {
          ok: false,
          sandboxBlocked: false,
          reason: 'invalid_path',
          error: `${label} cannot traverse ".." through non-existent component: ${rawPath}`,
        };
      }
      let curSt;
      try {
        curSt = fs.lstatSync(cur);
      } catch (err) {
        if (isAccessDeniedError(err)) {
          return {
            ok: false,
            sandboxBlocked: true,
            reason: 'sandbox_read_blocked',
            error: `Permission denied accessing ${label} "${cur}": ${err.message}`,
          };
        }
        return {
          ok: false,
          sandboxBlocked: false,
          reason: 'invalid_path',
          error: `${label} cannot traverse ".." through missing component "${cur}": ${rawPath}`,
        };
      }
      if (curSt.isSymbolicLink()) {
        return {
          ok: false,
          sandboxBlocked: false,
          reason: 'symlink_external_dir',
          symlinkPath: cur,
          error: `${label} path must not traverse or target a symbolic link: ${cur}`,
        };
      }
      if (!curSt.isDirectory()) {
        return {
          ok: false,
          sandboxBlocked: false,
          reason: 'non_directory_external_dir',
          error: `${label} path contains non-directory component: ${cur}`,
        };
      }
      cur = path.dirname(cur);
      continue;
    }

    const next = path.join(cur, seg);
    if (missingStarted) {
      if (!allowMissingTail) {
        return {
          ok: false,
          sandboxBlocked: false,
          reason: 'missing',
          error: `${label} does not exist: ${rawPath}`,
        };
      }
      cur = next;
      continue;
    }

    let nextSt;
    try {
      nextSt = fs.lstatSync(next);
    } catch (err) {
      if (isAccessDeniedError(err)) {
        return {
          ok: false,
          sandboxBlocked: true,
          reason: 'sandbox_read_blocked',
          error: `Permission denied accessing ${label} "${next}": ${err.message}`,
        };
      }
      if (err && err.code === 'ENOENT') {
        if (allowMissingTail) {
          missingStarted = true;
          cur = next;
          continue;
        }
        return {
          ok: false,
          sandboxBlocked: false,
          reason: 'missing',
          error: `${label} does not exist: ${rawPath}`,
        };
      }
      return {
        ok: false,
        sandboxBlocked: false,
        reason: 'invalid_path',
        error: `Cannot inspect ${label} "${next}": ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    if (nextSt.isSymbolicLink()) {
      return {
        ok: false,
        sandboxBlocked: false,
        reason: 'symlink_external_dir',
        symlinkPath: next,
        error: `${label} path must not traverse or target a symbolic link: ${next}`,
      };
    }
    if (!isLast) {
      if (!nextSt.isDirectory()) {
        return {
          ok: false,
          sandboxBlocked: false,
          reason: 'non_directory_external_dir',
          error: `${label} path contains non-directory component: ${next}`,
        };
      }
    } else if (expectFile) {
      if (!nextSt.isFile()) {
        return {
          ok: false,
          sandboxBlocked: false,
          reason: 'not_regular_file',
          error: `${label} must be a regular file: ${rawPath}`,
        };
      }
    } else if (!nextSt.isDirectory()) {
      return {
        ok: false,
        sandboxBlocked: false,
        reason: 'non_directory_external_dir',
        error: `${label} path contains non-directory component: ${next}`,
      };
    }
    cur = next;
  }

  if (usedHomeExpansion) {
    const resolvedHome = normalizeMacSystemAlias(path.resolve(homeDir));
    if (arePathsEquivalent(cur, resolvedHome)) {
      return {
        ok: false,
        sandboxBlocked: false,
        reason: 'invalid_path',
        error: `Invalid ${label} path: ${JSON.stringify(rawPath)}`,
      };
    }
  }

  return { ok: true, sandboxBlocked: false, reason: null, resolvedPath: cur, error: null };
}

export function resolveExternalRoot({ env = process.env, homeDir = os.homedir() } = {}) {
  if (typeof env?.TRUTH_LINES_HOME === 'string' && env.TRUTH_LINES_HOME.trim()) {
    return {
      source: 'env_truth_lines_home',
      externalRoot: path.resolve(expandHomePath(env.TRUTH_LINES_HOME, homeDir, 'TRUTH_LINES_HOME')),
    };
  }
  if (typeof env?.XDG_CONFIG_HOME === 'string' && env.XDG_CONFIG_HOME.trim()) {
    const rawXdg = env.XDG_CONFIG_HOME;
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

function probePathCaseInsensitive(targetPath) {
  let cur = path.resolve(targetPath);
  let curStat = null;
  for (;;) {
    try {
      curStat = fs.lstatSync(cur, { bigint: true });
      break;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return process.platform === 'win32';
      cur = parent;
    }
  }

  const probeSiblingToggle = (parentDir, name, origStat) => {
    const idx = name.search(/[A-Za-z]/);
    if (idx === -1) return null;
    const ch = name[idx];
    const toggled = ch === ch.toLowerCase() ? ch.toUpperCase() : ch.toLowerCase();
    const altName = name.slice(0, idx) + toggled + name.slice(idx + 1);
    const origPath = path.join(parentDir, name);
    const altPath = path.join(parentDir, altName);
    try {
      const altStat = fs.lstatSync(altPath, { bigint: true });
      if (origStat.ino !== 0n && altStat.ino !== 0n) {
        return origStat.dev === altStat.dev && origStat.ino === altStat.ino;
      }
      return fs.realpathSync.native(altPath) === fs.realpathSync.native(origPath);
    } catch (err) {
      if (err && err.code === 'ENOENT') return false;
      return null;
    }
  };

  if (curStat.isDirectory()) {
    try {
      const entries = fs.readdirSync(cur);
      for (const entry of entries) {
        if (!/[A-Za-z]/.test(entry)) continue;
        try {
          const st = fs.lstatSync(path.join(cur, entry), { bigint: true });
          const res = probeSiblingToggle(cur, entry, st);
          if (res !== null) return res;
        } catch {
          // try next entry
        }
      }
    } catch {
      // unreadable dir; try parent on same device
    }
  }

  const targetDev = curStat.dev;
  let node = cur;
  let nodeStat = curStat;
  for (;;) {
    const parent = path.dirname(node);
    if (parent === node) break;
    let parentStat;
    try {
      parentStat = fs.lstatSync(parent, { bigint: true });
    } catch {
      break;
    }
    if (targetDev !== 0n && parentStat.dev !== targetDev) break;
    const res = probeSiblingToggle(parent, path.basename(node), nodeStat);
    if (res !== null) return res;
    node = parent;
    nodeStat = parentStat;
  }

  return process.platform === 'win32';
}

function normalizeMacSystemAlias(absPath) {
  if (process.platform !== 'darwin') return absPath;
  for (const root of MACOS_SYSTEM_ALIAS_ROOTS) {
    const boundary = absPath.length === root.length || absPath[root.length] === path.sep;
    if (!boundary) continue;
    const prefix = absPath.slice(0, root.length);
    if (prefix === root || (prefix.toLowerCase() === root && probePathCaseInsensitive('/'))) {
      try {
        return fs.realpathSync.native(root) + absPath.slice(root.length);
      } catch {
        return absPath;
      }
    }
  }
  return absPath;
}

function normalizeCanonicalEqualityKey(absPath) {
  const norm = serializeCanonicalRoot(absPath);
  if (process.platform === 'win32' && /^[a-z]:/i.test(norm)) {
    return norm[0].toUpperCase() + norm.slice(1);
  }
  return norm;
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
      if (isAccessDeniedError(err) || (err && err.code === 'ELOOP')) throw err;
      const parent = path.dirname(cur);
      if (parent === cur) return resolved;
      tail.unshift(path.basename(cur));
      cur = parent;
    }
  }
}

function isRelativeInside(rel) {
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !rel.startsWith('../') && !path.isAbsolute(rel));
}

function isSameOrInside(candidate, baseDir) {
  const exactRel = path.relative(baseDir, candidate);
  if (isRelativeInside(exactRel)) return true;
  const foldedRel = path.relative(baseDir.toLowerCase(), candidate.toLowerCase());
  if (!isRelativeInside(foldedRel)) return false;
  return probePathCaseInsensitive(baseDir) && probePathCaseInsensitive(candidate);
}

function arePathsEquivalent(pathA, pathB) {
  const a = normalizeCanonicalEqualityKey(pathA);
  const b = normalizeCanonicalEqualityKey(pathB);
  if (a === b) return true;
  if (a.toLowerCase() === b.toLowerCase()) {
    return probePathCaseInsensitive(pathA) && probePathCaseInsensitive(pathB);
  }
  return false;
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
  let gitError = null;
  let gitBlocked = false;
  const canonicalize = target => {
    try {
      return resolveCanonicalPath(target);
    } catch (err) {
      if (isAccessDeniedError(err)) probeSandboxBlocked = true;
      return normalizeMacSystemAlias(path.resolve(target));
    }
  };

  let entries = [];
  const wtZ = gitExecRaw(realRoot, ['worktree', 'list', '--porcelain', '-z'], env);
  if (wtZ.ok) {
    entries = parseWorktreesPorcelain(wtZ.stdout, '\0');
  } else if (wtZ.errorCode || wtZ.signal) {
    gitError = formatGitFailure('git worktree list', wtZ);
    gitBlocked = wtZ.errorCode === 'EACCES' || wtZ.errorCode === 'EPERM';
  } else {
    const wtPlain = gitExecRaw(realRoot, ['worktree', 'list', '--porcelain'], env);
    if (wtPlain.ok) {
      entries = parseWorktreesPorcelain(wtPlain.stdout, /\r?\n/);
    } else if (wtPlain.errorCode || wtPlain.signal) {
      gitError = formatGitFailure('git worktree list', wtPlain);
      gitBlocked = wtPlain.errorCode === 'EACCES' || wtPlain.errorCode === 'EPERM';
    }
  }
  const allWorktreeRoots = entries.map(e => canonicalize(e.worktreePath));

  if (!isBare && gitCommonDir && !gitError) {
    const coreWtRes = gitExecRaw(realRoot, ['config', '--get', 'core.worktree'], env);
    if (coreWtRes.errorCode || coreWtRes.signal || (!coreWtRes.ok && coreWtRes.status !== 1)) {
      gitError = formatGitFailure('git config --get core.worktree', coreWtRes);
      gitBlocked = coreWtRes.errorCode === 'EACCES' || coreWtRes.errorCode === 'EPERM';
    } else if (coreWtRes.ok && coreWtRes.stdout.trim()) {
      return {
        mainWorktreeRoot: canonicalize(path.resolve(gitCommonDir, coreWtRes.stdout.trim())),
        bareRepoRoot: null,
        allWorktreeRoots,
        probeSandboxBlocked,
        gitError,
        gitBlocked,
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
        gitError,
        gitBlocked,
      };
    }
    return {
      mainWorktreeRoot: canonicalize(first.worktreePath),
      bareRepoRoot: null,
      allWorktreeRoots,
      probeSandboxBlocked,
      gitError,
      gitBlocked,
    };
  }

  if (!isBare && gitCommonDir && path.basename(gitCommonDir).toLowerCase() === '.git') {
    return {
      mainWorktreeRoot: canonicalize(path.dirname(gitCommonDir)),
      bareRepoRoot: null,
      allWorktreeRoots,
      probeSandboxBlocked,
      gitError,
      gitBlocked,
    };
  }
  if (isBare && gitCommonDir) {
    return {
      mainWorktreeRoot: null,
      bareRepoRoot: canonicalize(gitCommonDir),
      allWorktreeRoots,
      probeSandboxBlocked,
      gitError,
      gitBlocked,
    };
  }
  return { mainWorktreeRoot: null, bareRepoRoot: null, allWorktreeRoots, probeSandboxBlocked, gitError, gitBlocked };
}

function probeExternalBindingDir(extDir) {
  const normalizedExtDir = normalizeMacSystemAlias(path.resolve(extDir));
  const dirCheck = checkDirComponentsSafety(normalizedExtDir, 'External directory');
  if (dirCheck.sandboxBlocked) {
    return { present: false, sandboxBlocked: true, unsafe: false, error: dirCheck.error };
  }
  if (!dirCheck.safe) {
    const isSelfArtifact =
      (dirCheck.symlinkPath && isSameOrInside(dirCheck.symlinkPath, normalizedExtDir)) ||
      (dirCheck.reason === 'non_directory_external_dir' &&
        checkDirComponentsSafety(path.dirname(normalizedExtDir), 'External parent').safe);
    if (isSelfArtifact) {
      return { present: true, sandboxBlocked: false, unsafe: true, error: dirCheck.error };
    }
    // Unsafe ancestor (e.g., symlinked HOME / TRUTH_LINES_HOME / XDG_CONFIG_HOME):
    // Check existence only (never enumerate filenames or read contents) so an existing binding
    // beneath a symlinked ancestor fails closed consistently with explicit --external mode.
    if (dirCheck.reason === 'symlink_external_dir' && dirCheck.symlinkPath) {
      let realTargetExtDir;
      try {
        realTargetExtDir = resolveCanonicalPath(normalizedExtDir);
      } catch (err) {
        if (isAccessDeniedError(err)) {
          return { present: false, sandboxBlocked: true, unsafe: false, error: err.message };
        }
        return { present: true, sandboxBlocked: false, unsafe: true, error: dirCheck.error };
      }
      try {
        const st = fs.lstatSync(realTargetExtDir);
        if (st.isSymbolicLink() || !st.isDirectory()) {
          return { present: true, sandboxBlocked: false, unsafe: true, error: dirCheck.error };
        }
      } catch (err) {
        if (err && err.code === 'ENOENT') {
          return { present: false, sandboxBlocked: false, unsafe: false, error: null };
        }
        if (isAccessDeniedError(err)) {
          return { present: false, sandboxBlocked: true, unsafe: false, error: err.message };
        }
        return { present: true, sandboxBlocked: false, unsafe: true, error: dirCheck.error };
      }
      for (const name of [EXT_RULES_FILENAME, 'prep', 'runtime', 'worktrees']) {
        try {
          fs.lstatSync(path.join(realTargetExtDir, name));
          return { present: true, sandboxBlocked: false, unsafe: true, error: dirCheck.error };
        } catch (err) {
          if (err && err.code === 'ENOENT') continue;
          if (isAccessDeniedError(err)) {
            return { present: false, sandboxBlocked: true, unsafe: false, error: err.message };
          }
          return { present: true, sandboxBlocked: false, unsafe: true, error: dirCheck.error };
        }
      }
      return { present: false, sandboxBlocked: false, unsafe: false, error: null };
    }
    return { present: false, sandboxBlocked: false, unsafe: false, error: null };
  }

  try {
    fs.lstatSync(dirCheck.normalizedTarget);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { present: false, sandboxBlocked: false, unsafe: false, error: null };
    }
    if (isAccessDeniedError(err)) {
      return { present: false, sandboxBlocked: true, unsafe: false, error: err.message };
    }
    return { present: true, sandboxBlocked: false, unsafe: true, error: err instanceof Error ? err.message : String(err) };
  }

  for (const name of [EXT_RULES_FILENAME, 'prep', 'runtime', 'worktrees']) {
    try {
      fs.lstatSync(path.join(dirCheck.normalizedTarget, name));
      return { present: true, sandboxBlocked: false, unsafe: false, error: null };
    } catch (err) {
      if (err && err.code === 'ENOENT') continue;
      if (isAccessDeniedError(err)) {
        return { present: false, sandboxBlocked: true, unsafe: false, error: err.message };
      }
      return { present: true, sandboxBlocked: false, unsafe: true, error: err instanceof Error ? err.message : String(err) };
    }
  }
  return { present: false, sandboxBlocked: false, unsafe: false, error: null };
}

function makeNonGitIdentity(realRoot, { gitError = null, gitBlocked = false } = {}) {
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
    remotes: Object.create(null),
    selectedRemote: null,
    remoteAmbiguous: false,
    ambiguousBoundRepoIds: [],
    candidateRepoIds: [],
    probeSandboxBlocked: false,
    gitError,
    gitBlocked,
    repoId: `local:${normalizeNativePath(realRoot)}`,
  };
}

export function detectRepoIdentity(
  realRoot,
  { remoteName = undefined, externalDir = undefined, env = process.env, homeDir = os.homedir() } = {}
) {
  const revRes = gitExecRaw(
    realRoot,
    [
      'rev-parse',
      '--is-inside-work-tree',
      '--is-bare-repository',
      '--show-toplevel',
      '--git-dir',
      '--git-common-dir',
      '--show-superproject-working-tree',
    ],
    env
  );
  if (!revRes.ok) {
    const classified = classifyNotGitFailure(realRoot, revRes, 'git rev-parse');
    if (classified.kind === 'not_git') {
      if (remoteName !== undefined) {
        throw new Error(`Remote "${remoteName}" cannot be used outside a Git repository`);
      }
      return makeNonGitIdentity(realRoot);
    }
    return makeNonGitIdentity(realRoot, {
      gitError: classified.error,
      gitBlocked: classified.kind === 'blocked',
    });
  }

  let gitError = null;
  let gitBlocked = false;
  const recordGitFailure = (desc, res) => {
    if (!gitError) gitError = formatGitFailure(desc, res);
    if (res.errorCode === 'EACCES' || res.errorCode === 'EPERM') gitBlocked = true;
  };

  let insideStr;
  let bareStr;
  let rawTop;
  let rawGitDir;
  let rawCommonDir;
  let firstSuperRaw = null;
  const revLines = revRes.stdout.replace(/\r?\n$/, '').split(/\r?\n/);
  if (revLines.length === 5 || revLines.length === 6) {
    [insideStr, bareStr, rawTop, rawGitDir, rawCommonDir] = revLines;
    firstSuperRaw = revLines.length === 6 ? revLines[5] : '';
  } else {
    const insideRes = gitExecRaw(realRoot, ['rev-parse', '--is-inside-work-tree'], env);
    const bareRes = gitExecRaw(realRoot, ['rev-parse', '--is-bare-repository'], env);
    const topRes = gitExecRaw(realRoot, ['rev-parse', '--show-toplevel'], env);
    const gitDirRes = gitExecRaw(realRoot, ['rev-parse', '--git-dir'], env);
    const commonDirRes = gitExecRaw(realRoot, ['rev-parse', '--git-common-dir'], env);
    if (!insideRes.ok) recordGitFailure('git rev-parse --is-inside-work-tree', insideRes);
    if (!bareRes.ok) recordGitFailure('git rev-parse --is-bare-repository', bareRes);
    if (!topRes.ok || !topRes.stdout.trim()) recordGitFailure('git rev-parse --show-toplevel', topRes);
    if (!gitDirRes.ok || !gitDirRes.stdout.trim()) recordGitFailure('git rev-parse --git-dir', gitDirRes);
    if (!commonDirRes.ok || !commonDirRes.stdout.trim()) recordGitFailure('git rev-parse --git-common-dir', commonDirRes);
    insideStr = insideRes.stdout.trim();
    bareStr = bareRes.stdout.trim();
    rawTop = topRes.stdout.trim();
    rawGitDir = gitDirRes.stdout.trim();
    rawCommonDir = commonDirRes.stdout.trim();
  }

  if (insideStr !== 'true') {
    return makeNonGitIdentity(realRoot, {
      gitError: gitError ?? `Target path is inside a bare repository or .git metadata rather than a Git work tree: ${realRoot}`,
      gitBlocked,
    });
  }
  if (!rawTop) {
    return makeNonGitIdentity(realRoot, { gitError: gitError ?? 'git rev-parse --show-toplevel returned empty output', gitBlocked });
  }
  const gitTop = fs.realpathSync.native(rawTop);
  const gitDir = rawGitDir ? path.resolve(realRoot, rawGitDir) : null;
  const gitCommonDir = rawCommonDir ? path.resolve(realRoot, rawCommonDir) : gitDir;
  const isBare = bareStr === 'true';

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
    isLinkedWorktree = !arePathsEquivalent(left, right);
  }

  const anchorInfo = resolvePrimaryWorktreeAnchor(realRoot, gitCommonDir, isBare, env);
  if (anchorInfo.gitError) {
    gitError ??= anchorInfo.gitError;
    if (anchorInfo.gitBlocked) gitBlocked = true;
  }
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
  let useInitialSuper = firstSuperRaw !== null;
  const seenSuper = new Set();
  for (;;) {
    const key = normalizeCanonicalEqualityKey(curSuper);
    if (seenSuper.has(key)) break;
    seenSuper.add(key);
    let superRaw;
    if (useInitialSuper) {
      useInitialSuper = false;
      superRaw = firstSuperRaw.trim();
    } else {
      const superRes = gitExecRaw(curSuper, ['rev-parse', '--show-superproject-working-tree'], env);
      if (!superRes.ok) {
        if (superRes.errorCode || superRes.signal) recordGitFailure('git rev-parse --show-superproject-working-tree', superRes);
        break;
      }
      superRaw = superRes.stdout.trim();
    }
    if (!superRaw) break;
    const superTop = safeCanonicalize(superRaw);
    enclosingSet.add(superTop);
    const superGitDirRes = gitExecRaw(superTop, ['rev-parse', '--git-dir'], env);
    if (superGitDirRes.ok && superGitDirRes.stdout.trim()) {
      enclosingSet.add(safeCanonicalize(path.resolve(superTop, superGitDirRes.stdout.trim())));
    }
    const superCommonDirRes = gitExecRaw(superTop, ['rev-parse', '--git-common-dir'], env);
    if (superCommonDirRes.ok && superCommonDirRes.stdout.trim()) {
      enclosingSet.add(safeCanonicalize(path.resolve(superTop, superCommonDirRes.stdout.trim())));
    }
    curSuper = superTop;
  }
  const enclosingRepoRoots = [...enclosingSet];

  const remoteListRes = gitExecRaw(realRoot, ['remote'], env);
  if (!remoteListRes.ok) recordGitFailure('git remote', remoteListRes);
  const remoteNames = (remoteListRes.ok ? remoteListRes.stdout : '')
    .split(/\r?\n/)
    .map(s => s.trim())
    .filter(Boolean)
    .sort();
  const remotesMap = new Map();
  for (const name of remoteNames) {
    const urlRes = gitExecRaw(realRoot, ['remote', 'get-url', name], env);
    if (urlRes.errorCode || urlRes.signal || (!urlRes.ok && !/no such remote|no url/i.test(urlRes.stderr))) {
      recordGitFailure(`git remote get-url ${name}`, urlRes);
      continue;
    }
    const rawUrl = urlRes.ok ? urlRes.stdout.trim() || null : null;
    const normalized = rawUrl ? normalizeRepoId(rawUrl) : null;
    if (normalized) remotesMap.set(name, { rawUrl, repoId: normalized });
  }
  const remotes = Object.create(null);
  for (const [name, info] of remotesMap.entries()) {
    Object.defineProperty(remotes, name, { value: info, enumerable: true, configurable: true, writable: true });
  }

  const primaryAnchor = mainWorktreeRoot ?? bareRepoRoot ?? gitTop;
  let selectedRemote = null;
  let remoteAmbiguous = false;
  let candidateRepoIds = [];
  let ambiguousBoundRepoIds = [];
  let repoId = `local:${normalizeNativePath(primaryAnchor)}`;

  if (remoteName !== undefined) {
    if (!remotesMap.has(remoteName)) {
      if (gitError) {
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
          selectedRemote: null,
          remoteAmbiguous: false,
          ambiguousBoundRepoIds: [],
          candidateRepoIds: [],
          probeSandboxBlocked,
          gitError,
          gitBlocked,
          repoId,
        };
      }
      throw new Error(`Remote "${remoteName}" not found or has no normalizable URL`);
    }
    selectedRemote = remoteName;
    repoId = remotesMap.get(remoteName).repoId;
    candidateRepoIds = [repoId];
  } else {
    const uniqueByRepoId = new Map();
    for (const [name, info] of remotesMap.entries()) {
      if (!uniqueByRepoId.has(info.repoId)) uniqueByRepoId.set(info.repoId, name);
    }
    candidateRepoIds = [...uniqueByRepoId.keys()].sort();
    if (uniqueByRepoId.size === 1) {
      repoId = candidateRepoIds[0];
      selectedRemote = remotesMap.has('upstream')
        ? 'upstream'
        : remotesMap.has('origin')
          ? 'origin'
          : uniqueByRepoId.get(repoId);
    } else if (uniqueByRepoId.size > 1) {
      const validRemoteNames = [...remotesMap.keys()].sort();
      const defaultRemote = remotesMap.has('upstream')
        ? 'upstream'
        : remotesMap.has('origin')
          ? 'origin'
          : validRemoteNames[0];
      if (externalDir !== undefined) {
        selectedRemote = defaultRemote;
        repoId = remotesMap.get(defaultRemote).repoId;
        remoteAmbiguous = true;
      } else {
        const probeRoot = resolveExternalRoot({ env, homeDir }).externalRoot;
        const boundRemotes = [];
        for (const [name, info] of remotesMap.entries()) {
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
          repoId = remotesMap.get(defaultRemote).repoId;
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
    gitError,
    gitBlocked,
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

function validateExternalContainment(
  targetPath,
  label,
  repoIdentity,
  env,
  { checkVolatile = true, disallowAncestorOfRepo = true, disallowContainingVolatile = false, skipGitProbe = false } = {}
) {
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
  if (!skipGitProbe) {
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
      const probeTopRes = gitExecRaw(probeDir, ['rev-parse', '--show-toplevel'], env);
      if (probeTopRes.ok && probeTopRes.stdout.trim()) {
        const probeTop = resolveCanonicalPath(probeTopRes.stdout.trim());
        if (isSameOrInside(repoIdentity.gitTop, probeTop)) {
          return {
            safe: false,
            sandboxBlocked: false,
            reason: 'inside_enclosing_repo',
            error: `${label} "${targetPath}" must not reside inside an enclosing parent repository (${probeTop})`,
          };
        }
      } else {
        const classified = classifyNotGitFailure(probeDir, probeTopRes, 'git rev-parse --show-toplevel');
        if (classified.kind === 'blocked') {
          return {
            safe: false,
            sandboxBlocked: true,
            reason: 'sandbox_read_blocked',
            error: `Permission denied checking enclosing repository for ${label} "${targetPath}": ${classified.error}`,
          };
        }
        if (classified.kind === 'error') {
          return {
            safe: false,
            sandboxBlocked: false,
            reason: 'unsafe_external_dir',
            error: `Cannot verify enclosing repository safety for ${label} "${targetPath}": ${classified.error}`,
          };
        }
      }
    } catch (err) {
      if (isAccessDeniedError(err)) {
        return {
          safe: false,
          sandboxBlocked: true,
          reason: 'sandbox_read_blocked',
          error: `Permission denied probing ${label} "${targetPath}": ${err.message}`,
        };
      }
      return {
        safe: false,
        sandboxBlocked: false,
        reason: 'unsafe_external_dir',
        error: `Cannot verify enclosing repository safety for ${label} "${targetPath}": ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  if (checkVolatile) {
    for (const vol of getVolatileDirs(env)) {
      if (isSameOrInside(canonical, vol) || (disallowContainingVolatile && isSameOrInside(vol, canonical))) {
        return {
          safe: false,
          sandboxBlocked: false,
          reason: 'volatile_temp_dir',
          error: `${label} "${targetPath}" must persist across sessions and not overlap a volatile temporary directory (${vol})`,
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
  const safeChildTargets = [];
  for (const childDir of childDirs) {
    if (childDir !== undefined && childDir !== null) {
      const childCheck = checkDirComponentsSafety(childDir, 'External subdirectory');
      if (!childCheck.safe) {
        if (childCheck.sandboxBlocked) return childCheck;
        if (!firstUnsafeChild) firstUnsafeChild = childCheck;
      } else {
        safeChildTargets.push(childCheck.normalizedTarget);
      }
    }
  }
  if (firstUnsafeChild) return firstUnsafeChild;

  const baseContainment = validateExternalContainment(baseCheck.normalizedTarget, 'External directory', repoIdentity, env, {
    checkVolatile: true,
    disallowAncestorOfRepo: true,
    disallowContainingVolatile: true,
  });
  if (!baseContainment.safe) return baseContainment;

  for (const childTarget of safeChildTargets) {
    const childContainment = validateExternalContainment(childTarget, 'External subdirectory', repoIdentity, env, {
      checkVolatile: true,
      disallowAncestorOfRepo: true,
      disallowContainingVolatile: true,
      skipGitProbe: true,
    });
    if (!childContainment.safe) return childContainment;
  }

  return baseContainment;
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
      files.push(toPlatformRelativePath(rootDir, childPath));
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
  const rootCheck = checkDirComponentsSafety(extPaths.externalDir, 'External directory');
  if (!rootCheck.safe) {
    return {
      status: rootCheck.sandboxBlocked ? 'blocked' : 'invalid',
      files: [],
      error: rootCheck.error,
    };
  }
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
  if (res.errorCode || res.signal || res.status !== 0) {
    return { status: 'error', error: formatGitFailure('git ls-files', res) };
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

function checkGitIgnoredBatch(gitTop, relPaths, env) {
  const probes = relPaths.map(p => (p.startsWith('./') ? p : `./${p}`));
  const res = spawnSync(
    'git',
    ['-C', gitTop, ...SAFE_GIT_CONFIG, '-c', 'core.excludesFile=/dev/null', 'check-ignore', '--no-index', '-z', '--stdin'],
    {
      encoding: 'utf8',
      maxBuffer: GIT_MAX_BUFFER,
      input: `${probes.join('\0')}\0`,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: buildSanitizedGitEnv(env),
    }
  );
  if (res.error) {
    return { status: 'error', ignored: new Set(), error: `git check-ignore failed (${res.error.code || 'SPAWN_ERROR'}): ${res.error.message}` };
  }
  if (res.signal) {
    return { status: 'error', ignored: new Set(), error: `git check-ignore terminated by signal ${res.signal}` };
  }
  if (res.status !== 0 && res.status !== 1) {
    return { status: 'error', ignored: new Set(), error: `git check-ignore failed (exit ${res.status}): ${(res.stderr || '').trim() || 'unknown git error'}` };
  }
  const ignored = new Set(
    (res.stdout || '')
      .split('\0')
      .filter(Boolean)
      .map(p => (p.startsWith('./') ? p.slice(2) : p))
  );
  return { status: 'ok', ignored, error: null };
}

const NON_GIT_FORBIDDEN_IGNORE_PATTERNS = new Set([
  '*',
  '/*',
  '**',
  '/**',
  '.gitignore',
  '/.gitignore',
  'rules.md',
  '/rules.md',
  '*.md',
  '/*.md',
]);

function checkTruthLinesGitignoreContent(rawText) {
  const lines = String(rawText ?? '')
    .replace(/^\uFEFF/, '')
    .split('\n')
    .map(stripTrailingUnescapedSpaces)
    .filter(l => l.length > 0 && !l.startsWith('#'));
  const missing = REQUIRED_GITIGNORE_ENTRIES.filter(req => !lines.includes(req));
  const negations = lines.filter(l => l.startsWith('!'));
  const overbroad = lines.filter(l => NON_GIT_FORBIDDEN_IGNORE_PATTERNS.has(l.toLowerCase()));
  return {
    ok: missing.length === 0 && negations.length === 0 && overbroad.length === 0,
    missing,
    negations,
    overbroad,
  };
}

function listIndexedTruthLinesPaths(gitTop, env) {
  const res = gitExecRaw(gitTop, ['--literal-pathspecs', 'ls-files', '-z', '--', STATE_DIR_NAME], env);
  if (!res.ok) {
    return {
      ok: false,
      blocked: res.errorCode === 'EACCES' || res.errorCode === 'EPERM',
      paths: [],
      error: formatGitFailure('git ls-files', res),
    };
  }
  const paths = [...new Set(res.stdout.split('\0').filter(Boolean))].sort();
  return { ok: true, blocked: false, paths, error: null };
}

function findTrackedEphemeralTruthLinesPaths(indexedPaths) {
  const forbidden = [];
  for (const entryPath of indexedPaths) {
    const lower = entryPath.toLowerCase();
    const subRel = entryPath.startsWith(`${STATE_DIR_NAME}/`) ? entryPath.slice(STATE_DIR_NAME.length + 1) : '';
    const hasLocalSeg = subRel ? subRel.split('/').some(seg => /\.local\./i.test(seg)) : false;
    if (
      lower === IN_REPO_PREP_REL ||
      lower.startsWith(`${IN_REPO_PREP_REL}/`) ||
      lower === IN_REPO_RUNTIME_REL ||
      lower.startsWith(`${IN_REPO_RUNTIME_REL}/`) ||
      hasLocalSeg
    ) {
      forbidden.push(entryPath);
    }
  }
  return forbidden;
}

function inspectInRepoGitignore(repoRoot, repoIdentity, env, indexedTruthLinesPaths = []) {
  const stateDirAbs = path.join(repoRoot, STATE_DIR_NAME);
  let stateDirStat;
  try {
    stateDirStat = fs.lstatSync(stateDirAbs);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      if (repoIdentity.isGitRepo && indexedTruthLinesPaths.length > 0) {
        const errors = [];
        for (const badPath of findTrackedEphemeralTruthLinesPaths(indexedTruthLinesPaths)) {
          errors.push(`Ephemeral or local override path under ${STATE_DIR_NAME}/ must not be Git-tracked: ${badPath}`);
        }
        errors.push(
          `Tracked or staged ${STATE_DIR_NAME}/ paths exist in the Git index (${indexedTruthLinesPaths.slice(0, 5).join(', ')}) while ${STATE_DIR_NAME}/ is absent from the working tree`
        );
        return { status: 'invalid', path: IN_REPO_GITIGNORE_REL, error: errors.join('; ') };
      }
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
    const errors = [
      `${IN_REPO_GITIGNORE_REL} is required whenever ${STATE_DIR_NAME}/ exists in-repo (copy from assets/templates/truth-lines.gitignore)`,
    ];
    if (repoIdentity.isGitRepo) {
      for (const badPath of findTrackedEphemeralTruthLinesPaths(indexedTruthLinesPaths)) {
        errors.push(`Ephemeral or local override path under ${STATE_DIR_NAME}/ must not be Git-tracked: ${badPath}`);
      }
    }
    return {
      status: 'missing',
      path: IN_REPO_GITIGNORE_REL,
      error: errors.join('; '),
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
      `Invalid, missing, or negated entries in ${IN_REPO_GITIGNORE_REL}: ${[
        ...contentCheck.missing,
        ...contentCheck.negations,
        ...contentCheck.overbroad,
      ].join(', ')}`
    );
  }

  if (repoIdentity.isGitRepo) {
    const giTracked = checkGitTracked(repoIdentity.gitTop, IN_REPO_GITIGNORE_REL, env);
    if (giTracked.status === 'untracked') {
      errors.push(`${IN_REPO_GITIGNORE_REL} must be Git-tracked in Git repositories`);
    } else if (giTracked.status === 'error') {
      errors.push(`Failed checking Git tracking for ${IN_REPO_GITIGNORE_REL}: ${giTracked.error}`);
    }

    const mustNotIgnore = [IN_REPO_GITIGNORE_REL, IN_REPO_RULES_REL];
    const mustIgnore = [
      `${IN_REPO_PREP_REL}/probe.md`,
      `${IN_REPO_RUNTIME_REL}/probe.log`,
      `${STATE_DIR_NAME}/probe.local.md`,
    ];
    const igBatch = checkGitIgnoredBatch(repoIdentity.gitTop, [...mustNotIgnore, ...mustIgnore], env);
    if (igBatch.status === 'error') {
      errors.push(`Failed checking ignore status for ${STATE_DIR_NAME}/: ${igBatch.error}`);
    } else {
      for (const rel of mustNotIgnore) {
        if (igBatch.ignored.has(rel)) {
          errors.push(`Gitignore rules ignore tracked file ${rel}`);
        }
      }
      for (const ephProbe of mustIgnore) {
        if (!igBatch.ignored.has(ephProbe)) {
          errors.push(`${IN_REPO_GITIGNORE_REL} must effectively ignore ${ephProbe}`);
        }
      }
    }

    // Verify no ephemeral or local override files under .truth-lines/ are force-tracked in the index
    for (const badPath of findTrackedEphemeralTruthLinesPaths(indexedTruthLinesPaths)) {
      errors.push(`Ephemeral or local override path under ${STATE_DIR_NAME}/ must not be Git-tracked: ${badPath}`);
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

function inspectRulesInputs({
  activeMode,
  repoRoot,
  repoIdentity,
  externalDir,
  canonicalExternalDir = null,
  ruleDocs = [],
  indexedTruthLinesPaths = [],
  env,
  homeDir = os.homedir(),
}) {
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

  // Check whether optional default rules.md exists (preserving EACCES/EPERM as blocked)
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

  let defaultRulesPresent = false;
  const checkedAbsentPaths = [];
  try {
    fs.lstatSync(normalizeMacSystemAlias(path.resolve(entryAbs)));
    defaultRulesPresent = true;
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      if (!isExternal && repoIdentity.isGitRepo && indexedTruthLinesPaths.includes(IN_REPO_RULES_REL)) {
        return {
          status: 'invalid',
          path: entryDisplay,
          absPath: entryAbs,
          checkedAbsentPaths: [],
          files: [],
          error: `${IN_REPO_RULES_REL} is present in the Git index but missing from the working tree (restore or unstage/remove before review)`,
        };
      }
      checkedAbsentPaths.push(isExternal ? entryAbs : IN_REPO_RULES_REL);
    } else if (isAccessDeniedError(err)) {
      return {
        status: 'blocked',
        path: entryDisplay,
        absPath: entryAbs,
        checkedAbsentPaths: [],
        files: [],
        error: `Permission denied accessing ${entryDisplay}: ${err.message}`,
      };
    } else {
      return {
        status: 'invalid',
        path: entryDisplay,
        absPath: entryAbs,
        checkedAbsentPaths: [],
        files: [],
        error: `Cannot inspect ${entryDisplay}: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }

  const targets = [];
  if (defaultRulesPresent) {
    targets.push({ absPath: entryAbs, label: entryDisplay });
  }
  const baseForExplicitDocs = isExternal ? canonicalExtDir : canonicalRepoRoot;
  for (const rawDoc of ruleDocs) {
    const label = `--rule-doc ${JSON.stringify(rawDoc)}`;
    const validated = validateSuppliedPath(rawDoc, {
      baseDir: baseForExplicitDocs,
      homeDir,
      label,
      expectFile: true,
      allowMissingTail: false,
    });
    if (!validated.ok) {
      return {
        status: validated.sandboxBlocked ? 'blocked' : 'invalid',
        path: defaultRulesPresent ? entryDisplay : null,
        absPath: defaultRulesPresent ? entryAbs : null,
        checkedAbsentPaths,
        files: [],
        error: validated.error,
      };
    }
    targets.push({ absPath: validated.resolvedPath, label });
  }

  if (targets.length === 0) {
    return {
      status: 'none',
      path: null,
      absPath: null,
      checkedAbsentPaths,
      files: [],
      error: null,
    };
  }

  const visited = new Set();
  const files = [];
  const gitMetaRoots = [repoIdentity.gitDir, repoIdentity.gitCommonDir]
    .filter(Boolean)
    .map(p => {
      try {
        return resolveCanonicalPath(p);
      } catch {
        return path.resolve(p);
      }
    });

  const makeFailure = (status, error) => ({
    status,
    path: defaultRulesPresent ? entryDisplay : null,
    absPath: defaultRulesPresent ? entryAbs : null,
    checkedAbsentPaths,
    files: [],
    error,
  });

  for (const { absPath, label } of targets) {
    const normalizedAbs = normalizeMacSystemAlias(path.resolve(absPath));
    const ancestorCheck = checkFileAncestorsSafety(normalizedAbs, label);
    if (!ancestorCheck.safe) {
      return makeFailure(ancestorCheck.sandboxBlocked ? 'blocked' : 'invalid', ancestorCheck.error);
    }

    let leafSt;
    try {
      leafSt = fs.lstatSync(normalizedAbs);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        return makeFailure('invalid', `${label} does not exist: ${absPath}`);
      }
      if (isAccessDeniedError(err)) {
        return makeFailure('blocked', `Permission denied accessing ${label}: ${err.message}`);
      }
      return makeFailure('invalid', `Cannot inspect ${label}: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (leafSt.isSymbolicLink()) {
      return makeFailure('invalid', `${label} must not be a symbolic link: ${absPath}`);
    }
    if (!leafSt.isFile()) {
      return makeFailure('invalid', `${label} must be a regular file: ${absPath}`);
    }

    // Safe after ancestor & leaf symlink checks: canonicalizes exact on-disk casing
    let canonicalFileAbs = normalizedAbs;
    try {
      canonicalFileAbs = fs.realpathSync.native(normalizedAbs);
    } catch (err) {
      if (isAccessDeniedError(err)) {
        return makeFailure('blocked', `Permission denied canonicalizing ${label}: ${err.message}`);
      }
      return makeFailure('invalid', `Cannot canonicalize ${label}: ${err instanceof Error ? err.message : String(err)}`);
    }

    if (isExternal) {
      if (!isSameOrInside(canonicalFileAbs, canonicalExtDir)) {
        return makeFailure('invalid', `${label} escapes external workspace: ${absPath}`);
      }
      for (const forbiddenSub of ['prep', 'runtime', 'worktrees']) {
        const subAbs = path.join(canonicalExtDir, forbiddenSub);
        if (isSameOrInside(canonicalFileAbs, subAbs)) {
          return makeFailure('invalid', `${label} must not reside inside ephemeral ${forbiddenSub}/: ${absPath}`);
        }
      }
      const cont = validateExternalContainment(canonicalFileAbs, label, repoIdentity, env, {
        checkVolatile: true,
        disallowAncestorOfRepo: false,
      });
      if (!cont.safe) {
        return makeFailure(cont.sandboxBlocked ? 'blocked' : 'invalid', cont.error);
      }
    } else {
      if (!isSameOrInside(canonicalFileAbs, canonicalRepoRoot)) {
        return makeFailure('invalid', `${label} escapes repository root: ${absPath}`);
      }
      for (const gm of gitMetaRoots) {
        if (isSameOrInside(canonicalFileAbs, gm)) {
          return makeFailure('invalid', `${label} must not reside inside Git metadata: ${absPath}`);
        }
      }
      const relFromRepo = toPlatformRelativePath(canonicalRepoRoot, canonicalFileAbs);
      if (
        !relFromRepo ||
        relFromRepo.startsWith('..') ||
        isSameOrInside(canonicalFileAbs, path.join(canonicalRepoRoot, '.git'))
      ) {
        return makeFailure('invalid', `${label} resolves outside repository worktree or inside .git/: ${absPath}`);
      }
      if (
        arePathsEquivalent(canonicalFileAbs, path.join(canonicalRepoRoot, IN_REPO_GITIGNORE_REL)) ||
        isSameOrInside(canonicalFileAbs, path.join(canonicalRepoRoot, IN_REPO_PREP_REL)) ||
        isSameOrInside(canonicalFileAbs, path.join(canonicalRepoRoot, IN_REPO_RUNTIME_REL))
      ) {
        return makeFailure('invalid', `${label} collides with reserved ${STATE_DIR_NAME}/ path: ${relFromRepo}`);
      }
    }

    const readRes = readRegularFileStrict(canonicalFileAbs, label);
    if (readRes.status === 'missing') {
      return makeFailure('invalid', `${label} does not exist: ${absPath}`);
    }
    if (readRes.status !== 'ok') {
      return makeFailure(readRes.status === 'blocked' ? 'blocked' : 'invalid', readRes.error);
    }

    try {
      UTF8_STRICT.decode(readRes.bytes);
    } catch {
      return makeFailure('invalid', `${label} must be valid UTF-8`);
    }

    const visitKey = normalizeCanonicalEqualityKey(canonicalFileAbs);
    if (visited.has(visitKey)) continue;
    visited.add(visitKey);

    const displayPath = isExternal
      ? toPlatformRelativePath(canonicalExtDir, canonicalFileAbs)
      : toPlatformRelativePath(canonicalRepoRoot, canonicalFileAbs);

    if (!isExternal && repoIdentity.isGitRepo) {
      const tracked = checkGitTracked(repoIdentity.gitTop, displayPath, env);
      if (tracked.status === 'untracked') {
        return makeFailure('invalid', `In-repo ${displayPath} must be Git-tracked (present-but-untracked rules fail closed)`);
      }
      if (tracked.status === 'error') {
        return makeFailure('invalid', `Failed checking Git tracking for ${displayPath}: ${tracked.error}`);
      }
      const ignored = checkGitIgnoredBatch(repoIdentity.gitTop, [displayPath], env);
      if (ignored.status === 'error') {
        return makeFailure('invalid', `Failed checking .gitignore status for ${displayPath}: ${ignored.error}`);
      }
      if (ignored.ignored.has(displayPath)) {
        return makeFailure('invalid', `In-repo ${displayPath} must not be matched by .gitignore (even if force-tracked)`);
      }
    }

    files.push({ path: displayPath, sha256: readRes.sha256 });
  }

  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return {
    status: 'valid',
    path: defaultRulesPresent ? entryDisplay : null,
    absPath: defaultRulesPresent ? entryAbs : null,
    checkedAbsentPaths,
    files,
    error: null,
  };
}

function inspectPrepDirInputs({ prepDir, source = 'explicit', activeMode, repoIdentity, env, homeDir }) {
  const validated = validateSuppliedPath(prepDir, {
    baseDir: process.cwd(),
    homeDir,
    label: '--prep-dir',
    expectFile: false,
    allowMissingTail: true,
  });
  if (!validated.ok) {
    return {
      status: validated.sandboxBlocked ? 'blocked' : 'invalid',
      source,
      path: String(prepDir ?? ''),
      files: [],
      error: validated.error,
    };
  }
  const absPrepDir = validated.resolvedPath;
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
      disallowContainingVolatile: true,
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
          path: toPlatformRelativePath(canonicalPrepDir, child),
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

function hasTruthLinesIgnorePattern(rawText) {
  const lines = String(rawText ?? '').replace(/^\uFEFF/, '').split('\n');
  for (const rawLine of lines) {
    const line = stripTrailingUnescapedSpaces(rawLine);
    if (!line || line.startsWith('#')) continue;
    const pattern = line.startsWith('!') ? line.slice(1) : line;
    const unescaped = pattern.replace(/\\(.)/g, '$1');
    if (/(?:^|\/)\.truth-lines(?:$|[/*?[\]])/i.test(unescaped)) {
      return true;
    }
  }
  return false;
}

function readFileInCanonicalDirNoFollow(canonicalDir, relSegments, label) {
  let cur = canonicalDir;
  for (let i = 0; i < relSegments.length - 1; i += 1) {
    cur = path.join(cur, relSegments[i]);
    let st;
    try {
      st = fs.lstatSync(cur);
    } catch (err) {
      if (err && err.code === 'ENOENT') return { status: 'missing', error: null };
      if (isAccessDeniedError(err)) {
        return { status: 'blocked', error: `Permission denied accessing ${label}: ${err.message}` };
      }
      return { status: 'invalid', error: `Cannot inspect ${label}: ${err instanceof Error ? err.message : String(err)}` };
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return { status: 'invalid', error: `${label} parent must be a regular non-symlink directory: ${cur}` };
    }
  }
  const filePath = path.join(cur, relSegments[relSegments.length - 1]);
  let st;
  try {
    st = fs.lstatSync(filePath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return { status: 'missing', error: null };
    if (isAccessDeniedError(err)) {
      return { status: 'blocked', error: `Permission denied accessing ${label}: ${err.message}` };
    }
    return { status: 'invalid', error: `Cannot inspect ${label}: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    return { status: 'invalid', error: `${label} must be a regular non-symlink file: ${filePath}` };
  }
  let fd;
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
  try {
    fd = fs.openSync(filePath, flags);
  } catch (err) {
    if (err && err.code === 'ENOENT') return { status: 'missing', error: null };
    if (err && err.code === 'ELOOP') {
      return { status: 'invalid', error: `${label} must not be a symbolic link: ${filePath}` };
    }
    if (isAccessDeniedError(err)) {
      return { status: 'blocked', error: `Permission denied reading ${label}: ${err.message}` };
    }
    return { status: 'invalid', error: `Cannot open ${label}: ${err instanceof Error ? err.message : String(err)}` };
  }
  try {
    if (!fs.fstatSync(fd).isFile()) {
      return { status: 'invalid', error: `${label} must be a regular file: ${filePath}` };
    }
    return { status: 'ok', bytes: fs.readFileSync(fd), error: null };
  } catch (err) {
    if (isAccessDeniedError(err)) {
      return { status: 'blocked', error: `Permission denied reading ${label}: ${err.message}` };
    }
    return { status: 'invalid', error: `Cannot read ${label}: ${err instanceof Error ? err.message : String(err)}` };
  } finally {
    fs.closeSync(fd);
  }
}

function inspectExternalGitExcludeLeak(repoIdentity) {
  if (!repoIdentity.isGitRepo || !repoIdentity.gitCommonDir) {
    return { status: 'clean', error: null };
  }
  let canonicalCommonDir;
  try {
    canonicalCommonDir = resolveCanonicalPath(repoIdentity.gitCommonDir);
  } catch (err) {
    if (isAccessDeniedError(err)) {
      return { status: 'blocked', error: `Permission denied resolving Git common directory: ${err.message}` };
    }
    return {
      status: 'leak',
      error: `Cannot inspect .git/info/exclude: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const readRes = readFileInCanonicalDirNoFollow(canonicalCommonDir, ['info', 'exclude'], '.git/info/exclude');
  if (readRes.status === 'missing') return { status: 'clean', error: null };
  if (readRes.status === 'blocked') return { status: 'blocked', error: readRes.error };
  if (readRes.status !== 'ok') return { status: 'leak', error: readRes.error };
  let text;
  try {
    text = UTF8_STRICT.decode(readRes.bytes);
  } catch {
    return { status: 'leak', error: '.git/info/exclude must be valid UTF-8' };
  }
  if (hasTruthLinesIgnorePattern(text)) {
    return {
      status: 'leak',
      error: 'External zero-footprint violation: .git/info/exclude contains a .truth-lines entry',
    };
  }
  return { status: 'clean', error: null };
}

function readGitBlobText(gitTop, oid, env, label) {
  const res = spawnSync('git', ['-C', gitTop, ...SAFE_GIT_CONFIG, 'cat-file', 'blob', oid], {
    maxBuffer: GIT_MAX_BUFFER,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: buildSanitizedGitEnv(env),
  });
  if (res.error) {
    return {
      status: isAccessDeniedError(res.error) ? 'blocked' : 'error',
      text: null,
      error: `Cannot read ${label}: ${res.error.message}`,
    };
  }
  if (res.signal || res.status !== 0) {
    const stderr = Buffer.isBuffer(res.stderr) ? res.stderr.toString('utf8').trim() : '';
    return {
      status: 'error',
      text: null,
      error: `Cannot read ${label}: ${res.signal ? `terminated by signal ${res.signal}` : stderr || `exit ${res.status}`}`,
    };
  }
  try {
    return { status: 'ok', text: UTF8_STRICT.decode(res.stdout), error: null };
  } catch {
    return { status: 'error', text: null, error: `${label} must be valid UTF-8` };
  }
}

function computeGitBlobOid(bytes, oidHexLength) {
  const alg = oidHexLength === 64 ? 'sha256' : oidHexLength === 40 ? 'sha1' : null;
  if (!alg) return null;
  return crypto.createHash(alg).update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}

function inspectExternalRootGitignoreLeak(repoRoot, repoIdentity, env) {
  let headLoaded = false;
  let headOid = null;
  let headNormText = null;
  const loadHeadGitignore = () => {
    if (headLoaded) return { status: 'ok' };
    headLoaded = true;
    if (!repoIdentity.isGitRepo) return { status: 'ok' };
    const headRev = gitExecRaw(repoIdentity.gitTop, ['rev-parse', '--verify', '-q', 'HEAD:.gitignore^{blob}'], env);
    if (headRev.ok && headRev.stdout.trim()) {
      headOid = headRev.stdout.trim();
      const headBlob = readGitBlobText(repoIdentity.gitTop, headOid, env, 'HEAD:.gitignore');
      if (headBlob.status === 'blocked') return { status: 'blocked', error: headBlob.error };
      if (headBlob.status !== 'ok') return { status: 'leak', error: headBlob.error };
      headNormText = headBlob.text.replace(/\r\n?/g, '\n');
      return { status: 'ok' };
    }
    if (headRev.errorCode || headRev.signal || headRev.status !== 1) {
      const isPerm = headRev.errorCode === 'EACCES' || headRev.errorCode === 'EPERM';
      return {
        status: isPerm ? 'blocked' : 'leak',
        error: `Cannot verify root .gitignore against HEAD: ${formatGitFailure('git rev-parse HEAD:.gitignore', headRev)}`,
      };
    }
    return { status: 'ok' };
  };

  // 1. Inspect working-tree root .gitignore if present
  const readRes = readFileInCanonicalDirNoFollow(repoRoot, ['.gitignore'], '.gitignore');
  if (readRes.status === 'blocked') return { status: 'blocked', error: readRes.error };
  if (readRes.status !== 'missing' && readRes.status !== 'ok') return { status: 'leak', error: readRes.error };
  let wtCleanBytes = null;
  if (readRes.status === 'ok') {
    let text;
    try {
      text = UTF8_STRICT.decode(readRes.bytes);
    } catch {
      return { status: 'leak', error: 'Root .gitignore must be valid UTF-8' };
    }
    if (hasTruthLinesIgnorePattern(text)) {
      const headCheck = loadHeadGitignore();
      if (headCheck.status !== 'ok') return headCheck;
      const normWt = text.replace(/\r\n?/g, '\n');
      if (headNormText === null || normWt !== headNormText) {
        return {
          status: 'leak',
          error: 'External zero-footprint violation: root .gitignore contains a .truth-lines entry',
        };
      }
    } else {
      wtCleanBytes = readRes.bytes;
    }
  }

  // 2. Independently inspect staged index root .gitignore (catches staged-only leaks even when working tree matches HEAD or is deleted)
  if (repoIdentity.isGitRepo) {
    const stageRes = gitExecRaw(repoIdentity.gitTop, ['--literal-pathspecs', 'ls-files', '--stage', '-z', '--', '.gitignore'], env);
    if (!stageRes.ok) {
      const isPerm = stageRes.errorCode === 'EACCES' || stageRes.errorCode === 'EPERM';
      return {
        status: isPerm ? 'blocked' : 'leak',
        error: `Cannot inspect staged root .gitignore: ${formatGitFailure('git ls-files --stage .gitignore', stageRes)}`,
      };
    }
    if (stageRes.stdout) {
      const checkedOids = new Set();
      for (const entry of stageRes.stdout.split('\0')) {
        if (!entry) continue;
        const tabIdx = entry.indexOf('\t');
        if (tabIdx === -1) continue;
        const entryPath = entry.slice(tabIdx + 1);
        if (entryPath !== '.gitignore') continue;
        const parts = entry.slice(0, tabIdx).trim().split(/\s+/);
        const oid = parts[1];
        if (!oid || checkedOids.has(oid)) continue;
        checkedOids.add(oid);
        if (wtCleanBytes && computeGitBlobOid(wtCleanBytes, oid.length) === oid) {
          continue;
        }
        if (headLoaded && headOid && oid === headOid) {
          continue;
        }
        const blobRes = readGitBlobText(repoIdentity.gitTop, oid, env, 'staged .gitignore');
        if (blobRes.status === 'blocked') return { status: 'blocked', error: blobRes.error };
        if (blobRes.status !== 'ok') return { status: 'leak', error: blobRes.error };
        if (hasTruthLinesIgnorePattern(blobRes.text)) {
          const headCheck = loadHeadGitignore();
          if (headCheck.status !== 'ok') return headCheck;
          const normStaged = blobRes.text.replace(/\r\n?/g, '\n');
          if (headNormText === null || normStaged !== headNormText) {
            return {
              status: 'leak',
              error: 'External zero-footprint violation: staged .gitignore in Git index contains a .truth-lines entry',
            };
          }
        }
      }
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

function computeInputsHash({ activeMode, repoId, stateRoot, rulesRoot, rules, prepInputs, defaultPrepInputs = null }) {
  const hasher = crypto.createHash('sha256');
  updateHashField(hasher, 'SCHEMA', STATE_SCHEMA);
  updateHashField(hasher, 'MODE', activeMode);
  updateHashField(hasher, 'REPO_ID', repoId);
  updateHashField(hasher, 'STATE_ROOT', serializeCanonicalRoot(stateRoot));
  updateHashField(hasher, 'RULES_ROOT', serializeCanonicalRoot(rulesRoot));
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
    updateHashField(hasher, 'PREP_ROOT', serializeCanonicalRoot(prepInputs.path));
    updateHashField(hasher, 'PREP_STATUS', prepInputs.status);
    updateHashField(hasher, 'PREP_FILE_COUNT', prepInputs.files.length);
    for (const f of prepInputs.files) {
      updateHashField(hasher, 'PREP_FILE_PATH', f.path);
      updateHashField(hasher, 'PREP_FILE_SHA256', f.sha256);
    }
  } else {
    updateHashField(hasher, 'PREP_STATUS', 'unbound');
  }
  if (defaultPrepInputs) {
    updateHashField(hasher, 'DEFAULT_PREP_ROOT', serializeCanonicalRoot(defaultPrepInputs.path));
    updateHashField(hasher, 'DEFAULT_PREP_STATUS', defaultPrepInputs.status);
    updateHashField(hasher, 'DEFAULT_PREP_FILE_COUNT', defaultPrepInputs.files.length);
    for (const f of defaultPrepInputs.files) {
      updateHashField(hasher, 'DEFAULT_PREP_FILE_PATH', f.path);
      updateHashField(hasher, 'DEFAULT_PREP_FILE_SHA256', f.sha256);
    }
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
  ruleDocs = [],
  env = process.env,
  homeDir = os.homedir(),
} = {}) {
  if (typeof repoDir !== 'string' || repoDir.trim() === '' || CONTROL_CHAR_RE.test(repoDir)) {
    throw new Error('Invalid --repo argument: must be a non-empty directory path');
  }
  if (!Array.isArray(ruleDocs)) {
    throw new Error('Invalid ruleDocs option: must be an array of file paths');
  }
  const rawExtDir = workspaceDir ?? externalDir;
  if (inRepo && (external || rawExtDir !== undefined)) {
    throw new Error('--in-repo cannot be combined with --external, --external-dir, or --workspace');
  }
  if (workspaceDir !== undefined && externalDir !== undefined && workspaceDir !== externalDir) {
    throw new Error('--workspace and --external-dir conflict; pass only one external directory');
  }

  let repoStat;
  try {
    repoStat = fs.statSync(repoDir);
  } catch {
    throw new Error(`Repository path does not exist: ${repoDir}`);
  }
  if (!repoStat.isDirectory()) {
    throw new Error(`Repository path is not a directory: ${repoDir}`);
  }
  const realRepoDir = fs.realpathSync.native(repoDir);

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

  const explicitExternal = Boolean(external || rawExtDir !== undefined);
  const extProbe = probeExternalBindingDir(extPaths.externalDir);
  const extBindingPresent = extProbe.present;
  const hasMultipleExistingExternalBindings = Boolean(
    identity.remoteAmbiguous && Array.isArray(identity.ambiguousBoundRepoIds) && identity.ambiguousBoundRepoIds.length > 1
  );
  const needExtSafety = Boolean(
    explicitExternal || extBindingPresent || hasMultipleExistingExternalBindings || extProbe.sandboxBlocked || identity.probeSandboxBlocked
  );
  let suppliedExtCheck = { ok: true, sandboxBlocked: false, reason: null, error: null };
  if (needExtSafety) {
    if (rawExtDir !== undefined) {
      suppliedExtCheck = validateSuppliedPath(rawExtDir, {
        baseDir: process.cwd(),
        homeDir,
        label: '--external-dir',
        expectFile: false,
        allowMissingTail: true,
      });
    } else if (extPaths.source === 'env_truth_lines_home' && typeof env?.TRUTH_LINES_HOME === 'string') {
      suppliedExtCheck = validateSuppliedPath(env.TRUTH_LINES_HOME, {
        baseDir: process.cwd(),
        homeDir,
        label: 'TRUTH_LINES_HOME',
        expectFile: false,
        allowMissingTail: true,
      });
    } else if (extPaths.source === 'env_xdg' && typeof env?.XDG_CONFIG_HOME === 'string') {
      suppliedExtCheck = validateSuppliedPath(env.XDG_CONFIG_HOME, {
        baseDir: process.cwd(),
        homeDir,
        label: 'XDG_CONFIG_HOME',
        expectFile: false,
        allowMissingTail: true,
      });
    }
  }
  const extSafety = !needExtSafety
    ? { safe: true, sandboxBlocked: false, reason: null, error: null, canonicalDir: null }
    : !suppliedExtCheck.ok
      ? {
          safe: false,
          sandboxBlocked: suppliedExtCheck.sandboxBlocked,
          reason: suppliedExtCheck.reason,
          error: suppliedExtCheck.error,
          canonicalDir: null,
        }
      : validateExternalDirSafety(extPaths.externalDir, identity, env, [
          extPaths.rootPrepDir,
          extPaths.rootRuntimeDir,
          extPaths.worktreesDir,
          extPaths.worktreeDir,
          extPaths.prepDir,
          extPaths.runtimeDir,
        ]);
  const extSandboxBlocked = Boolean(extSafety.sandboxBlocked || extProbe.sandboxBlocked || identity.probeSandboxBlocked);

  let hasInRepoDir = false;
  try {
    fs.lstatSync(path.join(repoRoot, STATE_DIR_NAME));
    hasInRepoDir = true;
  } catch (err) {
    if (err && err.code !== 'ENOENT') hasInRepoDir = true;
  }

  const indexedTruthLines =
    identity.isGitRepo && !identity.gitError
      ? listIndexedTruthLinesPaths(identity.gitTop, env)
      : { ok: true, blocked: false, paths: [], error: null };
  const hasIndexedTruthLines = indexedTruthLines.ok && indexedTruthLines.paths.length > 0;
  const hasInRepoState = hasInRepoDir || hasIndexedTruthLines;

  // Dynamic mode precedence: explicit flags win; otherwise in-repo .truth-lines/ (on disk or in Git index) wins;
  // otherwise any existing external binding(s) or blocked external probe activates external mode (fail closed).
  let activeMode = 'in-repo';
  if (explicitExternal) activeMode = 'external';
  else if (inRepo) activeMode = 'in-repo';
  else if (hasInRepoState) activeMode = 'in-repo';
  else if (extBindingPresent || hasMultipleExistingExternalBindings || extSandboxBlocked) activeMode = 'external';

  const externalDormant = activeMode === 'in-repo' && (extBindingPresent || hasMultipleExistingExternalBindings);
  let unretiredPrepDrafts;
  if (extSandboxBlocked) {
    unretiredPrepDrafts = {
      status: 'blocked',
      files: [],
      error: extSafety.error ?? 'External workspace read denied by sandbox',
    };
  } else if (activeMode === 'external') {
    unretiredPrepDrafts = extSafety.safe
      ? inspectExternalPrepDrafts(extPaths)
      : {
          status: 'invalid',
          files: [],
          error: extSafety.error ?? 'External workspace failed path safety validation',
        };
  } else if (externalDormant) {
    if (hasMultipleExistingExternalBindings) {
      const mergedFiles = [];
      let sawBlocked = false;
      let sawInvalid = false;
      let firstError = null;
      for (const boundRepoId of identity.ambiguousBoundRepoIds) {
        const boundExtPaths = resolveExternalPaths({
          repoId: boundRepoId,
          worktreePath: identity.worktreePath,
          isLinkedWorktree: identity.isLinkedWorktree,
          externalDir: rawExtDir,
          env,
          homeDir,
        });
        const boundSafety = validateExternalDirSafety(boundExtPaths.externalDir, identity, env, [
          boundExtPaths.rootPrepDir,
          boundExtPaths.rootRuntimeDir,
          boundExtPaths.worktreesDir,
          boundExtPaths.worktreeDir,
          boundExtPaths.prepDir,
          boundExtPaths.runtimeDir,
        ]);
        if (!boundSafety.safe) {
          if (boundSafety.sandboxBlocked) sawBlocked = true;
          else sawInvalid = true;
          firstError ??= boundSafety.error;
          continue;
        }
        const res = inspectExternalPrepDrafts(boundExtPaths);
        for (const f of res.files) mergedFiles.push(`${boundExtPaths.repoKey}/${f}`);
        if (res.status === 'blocked') {
          sawBlocked = true;
          firstError ??= res.error;
        } else if (res.status === 'invalid') {
          sawInvalid = true;
          firstError ??= res.error;
        }
      }
      mergedFiles.sort();
      unretiredPrepDrafts = sawBlocked
        ? { status: 'blocked', files: mergedFiles, error: firstError }
        : sawInvalid
          ? { status: 'invalid', files: mergedFiles, error: firstError }
          : { status: mergedFiles.length > 0 ? 'present' : 'none', files: mergedFiles, error: null };
    } else {
      unretiredPrepDrafts = extSafety.safe
        ? inspectExternalPrepDrafts(extPaths)
        : {
            status: 'invalid',
            files: [],
            error: extSafety.error ?? 'External workspace failed path safety validation',
          };
    }
  } else {
    unretiredPrepDrafts = { status: 'none', files: [], error: null };
  }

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

  if (identity.gitError) {
    if (identity.gitBlocked) blocked = true;
    reasons.push(identity.gitError);
  }
  if (!indexedTruthLines.ok) {
    if (indexedTruthLines.blocked) blocked = true;
    reasons.push(`Failed inspecting Git index under ${STATE_DIR_NAME}/: ${indexedTruthLines.error}`);
  }

  if (activeMode === 'external') {
    if (hasInRepoDir || hasIndexedTruthLines) {
      footprintLeaks.push(STATE_DIR_NAME);
      if (hasInRepoDir) {
        reasons.push(`External zero-footprint violation: target repository contains ${STATE_DIR_NAME}`);
      }
      if (hasIndexedTruthLines) {
        reasons.push(
          `External zero-footprint violation: Git index contains ${STATE_DIR_NAME} paths (${indexedTruthLines.paths.slice(0, 5).join(', ')})`
        );
      }
    }
    if (!identity.gitError) {
      const rootGiCheck = inspectExternalRootGitignoreLeak(repoRoot, identity, env);
      if (rootGiCheck.status === 'blocked') {
        blocked = true;
        reasons.push(rootGiCheck.error);
      } else if (rootGiCheck.status === 'leak') {
        footprintLeaks.push('.gitignore');
        reasons.push(rootGiCheck.error);
      }
      const excludeCheck = inspectExternalGitExcludeLeak(identity);
      if (excludeCheck.status === 'blocked') {
        blocked = true;
        reasons.push(excludeCheck.error);
      } else if (excludeCheck.status === 'leak') {
        footprintLeaks.push('.git/info/exclude');
        reasons.push(excludeCheck.error);
      }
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
  if (activeMode === 'in-repo' && !identity.gitError && indexedTruthLines.ok) {
    gitignore = inspectInRepoGitignore(repoRoot, identity, env, indexedTruthLines.paths);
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
  if (!identity.gitError && indexedTruthLines.ok && (activeMode === 'in-repo' || (!extSandboxBlocked && extSafety.safe))) {
    rules = inspectRulesInputs({
      activeMode,
      repoRoot,
      repoIdentity: identity,
      externalDir: canonicalExtDir,
      canonicalExternalDir: extSafety.safe ? canonicalExtDir : null,
      ruleDocs,
      indexedTruthLinesPaths: indexedTruthLines.paths,
      env,
      homeDir,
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
  let defaultPrepInputs = null;
  if (!identity.gitError) {
    const canInspectDefaultPrep = activeMode === 'in-repo' || (!extSandboxBlocked && extSafety.safe);
    const inspectedDefaultPrep = canInspectDefaultPrep
      ? inspectPrepDirInputs({
          prepDir: defaultActivePrepDir,
          source: 'default',
          activeMode,
          repoIdentity: identity,
          env,
          homeDir,
        })
      : null;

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
      if (inspectedDefaultPrep) {
        if (!arePathsEquivalent(prepInputs.path, inspectedDefaultPrep.path)) {
          defaultPrepInputs = inspectedDefaultPrep;
          if (defaultPrepInputs.status === 'blocked') {
            blocked = true;
            reasons.push(defaultPrepInputs.error);
          } else if (defaultPrepInputs.status === 'invalid') {
            reasons.push(defaultPrepInputs.error);
          }
        }
      }
    } else if (inspectedDefaultPrep) {
      prepInputs = inspectedDefaultPrep;
      if (prepInputs.status === 'blocked') {
        blocked = true;
        reasons.push(prepInputs.error);
      } else if (prepInputs.status === 'invalid') {
        reasons.push(prepInputs.error);
      }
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
          defaultPrepInputs,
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
    defaultPrepInputs,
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
        'rule-doc': { type: 'string', multiple: true },
        'verify-inputs-hash': { type: 'string' },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
    const seenOptions = new Set();
    for (const token of parsedCli.tokens) {
      if (token.kind !== 'option') continue;
      if (token.name !== 'rule-doc' && seenOptions.has(token.name)) {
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
      ruleDocs: values['rule-doc'] ?? [],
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
