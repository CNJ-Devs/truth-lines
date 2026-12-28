#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MAX_BUFFER = 64 * 1024 * 1024;
const STREAM_CHUNK_SIZE = 64 * 1024;
const HASH_RE = /^[0-9a-f]{16}$/;

const SAFE_GIT_CONFIG = [
  '-c',
  'core.quotepath=false',
  '-c',
  'color.ui=false',
];

function buildSanitizedGitEnv() {
  const env = { ...process.env };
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

function isMainScript(metaUrl) {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync.native(process.argv[1]) === fs.realpathSync.native(fileURLToPath(metaUrl));
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(metaUrl));
  }
}

function git(repo, args, { encoding = 'utf8', allowFailure = false } = {}) {
  try {
    return execFileSync('git', ['-C', repo, ...SAFE_GIT_CONFIG, ...args], {
      encoding: encoding === null ? undefined : encoding,
      maxBuffer: MAX_BUFFER,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: buildSanitizedGitEnv(),
    });
  } catch (err) {
    if (err && err.code === 'ENOBUFS') {
      throw new Error(
        `git ${args[0]} output exceeded ${MAX_BUFFER} bytes buffer limit; narrow scope or commit large artifacts first`
      );
    }
    if (allowFailure) return null;
    const stderr = err.stderr != null ? String(err.stderr).trim() : err.message;
    throw new Error(`git ${args.join(' ')} failed: ${stderr}`);
  }
}

function gitExecRaw(repo, args) {
  try {
    const stdout = execFileSync('git', ['-C', repo, ...SAFE_GIT_CONFIG, ...args], {
      encoding: 'utf8',
      maxBuffer: MAX_BUFFER,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: buildSanitizedGitEnv(),
    });
    return { ok: true, status: 0, stdout, stderr: '' };
  } catch (err) {
    return {
      ok: false,
      status: typeof err.status === 'number' ? err.status : 1,
      stdout: err.stdout != null ? String(err.stdout) : '',
      stderr: err.stderr != null ? String(err.stderr) : err.message,
      code: err.code || null,
    };
  }
}

function updateField(hasher, tag, payload) {
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  hasher.update(`${tag}\0${buf.length}\0`);
  hasher.update(buf);
  hasher.update('\0');
}

function hashRegularFile(hasher, recordTag, filePathBuf) {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  const fd = fs.openSync(filePathBuf, flags);
  try {
    const fdStat = fs.fstatSync(fd);
    if (!fdStat.isFile()) {
      throw new Error(`Unsupported non-regular file during snapshot hash: ${filePathBuf.toString('utf8')}`);
    }
    const modeOctal = (fdStat.mode & 0o7777).toString(8);
    updateField(hasher, `${recordTag}_TYPE`, 'F');
    updateField(hasher, `${recordTag}_MODE`, modeOctal);
    const size = fdStat.size;
    hasher.update(`${recordTag}_DATA\0${size}\0`);
    const chunk = Buffer.allocUnsafe(Math.min(STREAM_CHUNK_SIZE, Math.max(1, size)));
    let remaining = size;
    while (remaining > 0) {
      const n = fs.readSync(fd, chunk, 0, Math.min(chunk.length, remaining), null);
      if (n <= 0) {
        throw new Error('File shrank while hashing snapshot');
      }
      hasher.update(n === chunk.length ? chunk : chunk.subarray(0, n));
      remaining -= n;
    }
    const probe = Buffer.allocUnsafe(1);
    if (fs.readSync(fd, probe, 0, 1, null) > 0) {
      throw new Error('File grew while hashing snapshot');
    }
    hasher.update('\0');
  } finally {
    fs.closeSync(fd);
  }
}

function splitNulBuffers(buf) {
  const parts = [];
  let start = 0;
  for (let i = 0; i < buf.length; i += 1) {
    if (buf[i] === 0) {
      if (i > start) parts.push(buf.subarray(start, i));
      start = i + 1;
    }
  }
  return parts;
}

function resolveCurrentHead(realRepo) {
  const headRes = gitExecRaw(realRepo, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
  if (headRes.ok && headRes.stdout.trim()) {
    return headRes.stdout.trim();
  }
  // Positively confirm genuinely unborn HEAD without relying on empty stderr (handles benign platform diagnostics)
  const symRes = gitExecRaw(realRepo, ['symbolic-ref', '--quiet', 'HEAD']);
  const symRef = symRes.ok ? symRes.stdout.trim() : '';
  if (symRes.ok && symRef.startsWith('refs/')) {
    const showRes = gitExecRaw(realRepo, ['show-ref', '--verify', '--quiet', symRef]);
    // Exit 1 means ref does not exist; exit 0 (non-commit target) or 128 (corrupt ref) fails closed
    if (!showRes.ok && showRes.status === 1) {
      const refPathRes = gitExecRaw(realRepo, ['rev-parse', '--git-path', symRef]);
      if (refPathRes.ok && refPathRes.stdout.trim()) {
        const looseRefPath = path.resolve(realRepo, refPathRes.stdout.trim());
        if (!fs.existsSync(looseRefPath)) {
          return null;
        }
      }
    }
  }
  throw new Error(`Unable to resolve HEAD commit: ${headRes.stderr.trim() || 'git rev-parse failed'}`);
}

function splitByte(buf, byteVal) {
  const parts = [];
  let start = 0;
  for (let i = 0; i < buf.length; i += 1) {
    if (buf[i] === byteVal) {
      parts.push(buf.subarray(start, i));
      start = i + 1;
    }
  }
  parts.push(buf.subarray(start));
  return parts;
}

function inspectPathWithNoSymlinkAncestors(rootBuf, relBuf) {
  const segments = splitByte(relBuf, 0x2f); // Git always emits '/' separators in ls-files/status
  if (segments.length <= 1) return { status: 'ok' };
  const sepBuf = Buffer.from('/', 'utf8');
  let prefixRelBuf = null;
  for (let i = 0; i < segments.length - 1; i += 1) {
    prefixRelBuf = prefixRelBuf ? Buffer.concat([prefixRelBuf, sepBuf, segments[i]]) : segments[i];
    const ancestorFullBuf = Buffer.concat([rootBuf, prefixRelBuf]);
    let st;
    try {
      st = fs.lstatSync(ancestorFullBuf);
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
        return { status: 'missing' };
      }
      throw err;
    }
    if (st.isSymbolicLink()) {
      return {
        status: 'displaced_symlink',
        ancestorRelBuf: prefixRelBuf,
        linkTarget: fs.readlinkSync(ancestorFullBuf, 'buffer'),
      };
    }
    if (!st.isDirectory()) {
      return { status: 'missing' };
    }
  }
  return { status: 'ok' };
}

function hashFileEntry(
  hasher,
  recordTag,
  rootBuf,
  relBuf,
  { allowMissing = false, allowDirectory = false } = {}
) {
  const ancestorCheck = inspectPathWithNoSymlinkAncestors(rootBuf, relBuf);
  if (ancestorCheck.status === 'displaced_symlink') {
    if (!allowMissing) {
      throw new Error(
        `Cannot safely snapshot untracked path through symlinked ancestor: ${relBuf.toString('utf8')}`
      );
    }
    updateField(hasher, `${recordTag}_PATH`, relBuf);
    updateField(hasher, `${recordTag}_TYPE`, 'DISPLACED_SYMLINK');
    updateField(hasher, `${recordTag}_ANCESTOR`, ancestorCheck.ancestorRelBuf);
    updateField(hasher, `${recordTag}_ANCESTOR_LINK`, ancestorCheck.linkTarget);
    return { displacedSymlink: true };
  }
  if (ancestorCheck.status === 'missing') {
    if (!allowMissing) {
      throw new Error(
        `Cannot safely snapshot untracked path with missing or non-directory ancestor: ${relBuf.toString('utf8')}`
      );
    }
    updateField(hasher, `${recordTag}_PATH`, relBuf);
    updateField(hasher, `${recordTag}_TYPE`, 'MISSING');
    return { displacedSymlink: false };
  }
  const fullBuf = Buffer.concat([rootBuf, relBuf]);
  let st;
  try {
    st = fs.lstatSync(fullBuf);
  } catch (err) {
    if (allowMissing && err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
      updateField(hasher, `${recordTag}_PATH`, relBuf);
      updateField(hasher, `${recordTag}_TYPE`, 'MISSING');
      return { displacedSymlink: false };
    }
    throw err;
  }
  updateField(hasher, `${recordTag}_PATH`, relBuf);
  if (st.isSymbolicLink()) {
    updateField(hasher, `${recordTag}_TYPE`, 'L');
    updateField(hasher, `${recordTag}_LINK`, fs.readlinkSync(fullBuf, 'buffer'));
  } else if (st.isFile()) {
    hashRegularFile(hasher, recordTag, fullBuf);
  } else if (st.isDirectory()) {
    if (!allowDirectory) {
      throw new Error(
        `Untracked directory or nested repository cannot be snapshotted safely: ${relBuf.toString('utf8')}`
      );
    }
    updateField(hasher, `${recordTag}_TYPE`, 'DIR');
  } else {
    throw new Error(`Unsupported file type (must be regular file or symlink): ${relBuf.toString('utf8')}`);
  }
  return { displacedSymlink: false };
}

function readIndexEntries(realRepo) {
  const stageRaw = git(realRepo, ['ls-files', '--stage', '-z', '--', '.'], { encoding: null });
  const tracked = new Map();
  const gitlinks = new Map();
  for (const entry of splitNulBuffers(stageRaw)) {
    const tab = entry.indexOf(9); // '\t'
    if (tab === -1) continue;
    const meta = entry.subarray(0, tab).toString('utf8');
    const relBuf = entry.subarray(tab + 1);
    const key = relBuf.toString('hex');
    if (meta.startsWith('160000 ')) {
      const sha = meta.split(' ')[1] || '';
      gitlinks.set(key, { relBuf, expectedSha: sha, skipWorktree: false });
    } else {
      tracked.set(key, relBuf);
    }
  }
  if (gitlinks.size > 0) {
    const tagRaw = git(realRepo, ['ls-files', '-t', '-z', '--', '.'], { encoding: null });
    for (const entry of splitNulBuffers(tagRaw)) {
      if (entry.length >= 2 && (entry[0] === 0x53 || entry[0] === 0x73) && entry[1] === 0x20) {
        // 'S ' (or 's ' if lowercased) denotes skip-worktree bit set in index (even alongside assume-unchanged)
        const key = entry.subarray(2).toString('hex');
        const gl = gitlinks.get(key);
        if (gl) gl.skipWorktree = true;
      }
    }
  }
  return {
    stageRaw,
    trackedPaths: Array.from(tracked.values()).sort(Buffer.compare),
    gitlinks: Array.from(gitlinks.values()).sort((a, b) => Buffer.compare(a.relBuf, b.relBuf)),
  };
}

function hashScopedWorktree(hasher, prefix, realRepo, visited, currentHead = null) {
  const statusBuf = git(
    realRepo,
    ['status', '--porcelain', '-z', '-uall', '--ignore-submodules=all', '--', '.'],
    { encoding: null }
  );
  // Check staged index changes vs HEAD (including staged gitlink updates hidden by --ignore-submodules=all)
  const stagedDiffBuf = currentHead
    ? git(realRepo, ['diff-index', '--cached', '--raw', '-z', currentHead, '--', '.'], { encoding: null })
    : Buffer.alloc(0);
  const { stageRaw, trackedPaths, gitlinks } = readIndexEntries(realRepo);
  const untrackedParts = splitNulBuffers(
    git(realRepo, ['ls-files', '--others', '--exclude-standard', '-z'], { encoding: null })
  ).sort(Buffer.compare);

  // Hash canonical presentation-independent index + status + raw worktree bytes (never depends on diff.* config)
  updateField(hasher, `${prefix}STATUS`, statusBuf);
  updateField(hasher, `${prefix}INDEX`, stageRaw);

  const realRepoRootBuf = Buffer.from(realRepo + path.sep, 'utf8');
  let dirty = statusBuf.length > 0 || stagedDiffBuf.length > 0;
  updateField(hasher, `${prefix}TRACKED_COUNT`, String(trackedPaths.length));
  for (const relBuf of trackedPaths) {
    const entryRes = hashFileEntry(hasher, `${prefix}TRACKED`, realRepoRootBuf, relBuf, {
      allowMissing: true,
      allowDirectory: true,
    });
    // Genuine working-tree deletions already make `statusBuf` non-empty; preserve `dirty: false`
    // for intentionally absent `skip-worktree` entries in clean sparse checkouts while still
    // flagging symlinked-ancestor displacement as dirty.
    if (entryRes.displacedSymlink) dirty = true;
  }

  updateField(hasher, `${prefix}UNTRACKED_COUNT`, String(untrackedParts.length));
  for (const relBuf of untrackedParts) {
    hashFileEntry(hasher, `${prefix}UNTRACKED`, realRepoRootBuf, relBuf, {
      allowMissing: false,
      allowDirectory: false,
    });
  }

  updateField(hasher, `${prefix}SUBMODULES`, String(gitlinks.length));
  let submoduleCount = gitlinks.length;
  for (const { relBuf: subRelBuf, expectedSha, skipWorktree: subSkipWorktree } of gitlinks) {
    updateField(hasher, `${prefix}SUB_PATH`, subRelBuf);
    const subAncestorCheck = inspectPathWithNoSymlinkAncestors(realRepoRootBuf, subRelBuf);
    if (subAncestorCheck.status === 'displaced_symlink') {
      updateField(hasher, `${prefix}SUB_STATE`, 'DISPLACED_SYMLINK');
      updateField(hasher, `${prefix}SUB_ANCESTOR`, subAncestorCheck.ancestorRelBuf);
      updateField(hasher, `${prefix}SUB_ANCESTOR_LINK`, subAncestorCheck.linkTarget);
      dirty = true;
      continue;
    }
    if (subAncestorCheck.status === 'missing') {
      updateField(hasher, `${prefix}SUB_STATE`, 'MISSING');
      if (!subSkipWorktree) dirty = true;
      continue;
    }
    const subFullBuf = Buffer.concat([realRepoRootBuf, subRelBuf]);
    let subStat;
    try {
      subStat = fs.lstatSync(subFullBuf);
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
        updateField(hasher, `${prefix}SUB_STATE`, 'MISSING');
        if (!subSkipWorktree) dirty = true;
        continue;
      }
      throw err;
    }
    if (subStat.isSymbolicLink()) {
      updateField(hasher, `${prefix}SUB_STATE`, 'SYMLINK');
      updateField(hasher, `${prefix}SUB_LINK`, fs.readlinkSync(subFullBuf, 'buffer'));
      dirty = true;
      continue;
    }
    if (!subStat.isDirectory()) {
      updateField(hasher, `${prefix}SUB_STATE`, 'NON_DIR');
      hashFileEntry(hasher, `${prefix}SUB_FILE`, realRepoRootBuf, subRelBuf);
      dirty = true;
      continue;
    }
    const subPathStr = subFullBuf.toString('utf8');
    const gitMarker = path.join(subPathStr, '.git');
    let hasGitMarker = false;
    try {
      fs.lstatSync(gitMarker);
      hasGitMarker = true;
    } catch (err) {
      if (!err || err.code !== 'ENOENT') throw err;
    }
    if (!hasGitMarker) {
      const entries = fs.readdirSync(subPathStr);
      if (entries.length > 0) {
        throw new Error(
          `Uninitialized submodule directory is non-empty and cannot be snapshotted safely: ${subRelBuf.toString('utf8')}`
        );
      }
      updateField(hasher, `${prefix}SUB_STATE`, 'UNINITIALIZED');
      continue;
    }
    const subReal = fs.realpathSync.native(subPathStr);
    if (visited.has(subReal)) {
      updateField(hasher, `${prefix}SUB_STATE`, 'CYCLE_SKIPPED');
      continue;
    }
    visited.add(subReal);
    updateField(hasher, `${prefix}SUB_STATE`, 'INITIALIZED');
    const subHead = resolveCurrentHead(subReal);
    updateField(hasher, `${prefix}SUB_HEAD`, subHead ?? 'UNBORN_HEAD');
    const subRes = hashScopedWorktree(hasher, `${prefix}SUB_`, subReal, visited, subHead);
    submoduleCount += subRes.submoduleCount;
    if (subRes.dirty || (expectedSha && subHead !== expectedSha)) {
      dirty = true;
    }
  }

  return {
    dirty,
    untrackedCount: untrackedParts.length,
    submoduleCount,
  };
}

export function computeSnapshotHash({ repo = '.', base = null } = {}) {
  if (typeof repo !== 'string' || repo.trim() === '') {
    throw new Error('Invalid --repo argument: must be a non-empty directory path');
  }
  let repoStat;
  try {
    repoStat = fs.statSync(repo);
  } catch {
    throw new Error(`Repository path is not an existing directory: ${repo}`);
  }
  if (!repoStat.isDirectory()) {
    throw new Error(`Repository path is not an existing directory: ${repo}`);
  }
  const realRepo = fs.realpathSync.native(repo);

  const inside = git(realRepo, ['rev-parse', '--is-inside-work-tree'], { allowFailure: true });
  if (!inside || inside.trim() !== 'true') {
    throw new Error(`Path is not inside a Git work tree: ${realRepo}`);
  }

  const topLevel = fs.realpathSync.native(git(realRepo, ['rev-parse', '--show-toplevel']).trim());
  if (realRepo !== topLevel && !realRepo.startsWith(topLevel + path.sep)) {
    throw new Error(`Discovered Git top-level (${topLevel}) does not contain repository path: ${realRepo}`);
  }
  const scopePrefix = path.relative(topLevel, realRepo).replace(/\\/g, '/');

  const currentHead = resolveCurrentHead(realRepo);
  let resolvedBase = null;
  if (base !== null && base !== undefined) {
    if (typeof base !== 'string' || base.trim() === '') {
      throw new Error('Invalid --base argument: must be a non-empty commit reference');
    }
    const verified = git(realRepo, ['rev-parse', '--verify', '--quiet', `${base}^{commit}`], { allowFailure: true });
    if (!verified || !verified.trim()) {
      throw new Error(`Base reference does not resolve to a commit: ${base}`);
    }
    resolvedBase = verified.trim();
  } else {
    resolvedBase = currentHead;
  }

  const hasher = crypto.createHash('sha256');
  updateField(hasher, 'SCHEMA', 'truth-lines/snapshot/v1');
  updateField(hasher, 'SCOPE', scopePrefix);
  updateField(hasher, 'BASE', resolvedBase ?? 'UNBORN_HEAD');
  updateField(hasher, 'HEAD', currentHead ?? 'UNBORN_HEAD');

  const visited = new Set([realRepo]);
  const { dirty, untrackedCount, submoduleCount } = hashScopedWorktree(
    hasher,
    '',
    realRepo,
    visited,
    currentHead
  );

  return {
    schema: 'truth-lines/snapshot/v1',
    repo: realRepo,
    scope_prefix: scopePrefix,
    base_commit: resolvedBase,
    head_commit: currentHead,
    unborn_head: currentHead === null,
    dirty,
    untracked_count: untrackedCount,
    submodule_count: submoduleCount,
    snapshot_hash: hasher.digest('hex').slice(0, 16),
  };
}

function parseArgs(argv) {
  const opts = { repo: '.', base: null, verifyHash: null };
  const seen = new Set();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--repo' || arg === '--base' || arg === '--verify-hash') {
      if (seen.has(arg)) throw new Error(`Duplicate option: ${arg}`);
      seen.add(arg);
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${arg}`);
      const val = argv[++i];
      if (val.trim() === '') throw new Error(`Empty value for ${arg}`);
      if (arg === '--repo') opts.repo = val;
      else if (arg === '--base') opts.base = val;
      else opts.verifyHash = val;
    } else if (arg === '--help' || arg === '-h') {
      return { ...opts, help: true };
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (opts.verifyHash !== null && !HASH_RE.test(opts.verifyHash)) {
    throw new Error(`Invalid --verify-hash format (expected 16 lowercase hex chars): ${opts.verifyHash}`);
  }
  return opts;
}

if (isMainScript(import.meta.url)) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
      process.stdout.write(
        'Usage: node snapshot-hash.mjs [--repo <dir>] [--base <commit>] [--verify-hash <16-hex>]\n' +
          'Note: --base defaults to HEAD (working-tree-only review); pass --base <commit> explicitly for committed branch/PR reviews.\n'
      );
      process.exitCode = 0;
    } else {
      const result = computeSnapshotHash({ repo: opts.repo, base: opts.base });
      if (opts.verifyHash !== null) {
        const matched = result.snapshot_hash === opts.verifyHash;
        const out = {
          ...result,
          expected_hash: opts.verifyHash,
          matched,
          ...(matched ? {} : { error: 'snapshot_changed' }),
        };
        process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
        process.exitCode = matched ? 0 : 2;
      } else {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        process.exitCode = 0;
      }
    }
  } catch (err) {
    process.stderr.write(`${JSON.stringify({ schema: 'truth-lines/snapshot/v1', error: err.message })}\n`);
    process.exitCode = 1;
  }
}
