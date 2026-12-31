import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it, mock } from 'node:test';
import { fileURLToPath } from 'node:url';

import YAML from 'yaml';

import checkRollback from '../.ofidd/scripts/rollback-check.mjs';
import {
  deriveRepoKey,
  deriveWorktreeKey,
  normalizeRepoId,
  resolveExternalPaths,
  resolveState,
} from '../skills/truth-lines/scripts/resolve-state.mjs';
import { computeSnapshotHash } from '../skills/truth-lines/scripts/snapshot-hash.mjs';
import { canonicalFileId, verifyRepo } from '../scripts/verify-hygiene.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SNAPSHOT_CLI = path.join(REPO_ROOT, 'skills/truth-lines/scripts/snapshot-hash.mjs');
const RESOLVE_STATE_CLI = path.join(REPO_ROOT, 'skills/truth-lines/scripts/resolve-state.mjs');
const HYGIENE_CLI = path.join(REPO_ROOT, 'scripts/verify-hygiene.mjs');

function hasAncestorEntry(dirPath, entryName) {
  let cur = fs.realpathSync.native(dirPath);
  while (true) {
    if (fs.existsSync(path.join(cur, entryName))) return true;
    const parent = path.dirname(cur);
    if (parent === cur) return false;
    cur = parent;
  }
}

function getCleanTempRoot() {
  const candidates = [os.tmpdir(), '/tmp', '/var/tmp'];
  for (const cand of candidates) {
    if (!fs.existsSync(cand)) continue;
    if (!hasAncestorEntry(cand, 'node_modules') && !hasAncestorEntry(cand, '.git')) {
      return cand;
    }
  }
  throw new Error('Unable to locate a clean temporary directory without ancestor .git or node_modules');
}

const CLEAN_TEMP_ROOT = getCleanTempRoot();
const ISOLATED_TEST_HOME = fs.mkdtempSync(path.join(CLEAN_TEMP_ROOT, 'tl-test-home-'));
process.once('exit', () => {
  fs.rmSync(ISOLATED_TEST_HOME, { recursive: true, force: true });
});

function sanitizedGitEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('GIT_') && key !== 'GIT_EXEC_PATH') delete env[key];
  }
  delete env.TRUTH_LINES_HOME;
  env.HOME = ISOLATED_TEST_HOME;
  env.XDG_CONFIG_HOME = ISOLATED_TEST_HOME;
  env.USERPROFILE = ISOLATED_TEST_HOME;
  env.GIT_CONFIG_GLOBAL = '/dev/null';
  env.GIT_CONFIG_SYSTEM = '/dev/null';
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_ATTR_NOSYSTEM = '1';
  env.GIT_OPTIONAL_LOCKS = '0';
  return { ...env, ...extra };
}

function runGit(dir, args, opts = {}) {
  return execFileSync('git', args, { cwd: dir, env: sanitizedGitEnv(), ...opts });
}

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(CLEAN_TEMP_ROOT, prefix));
}

function initGitRepo(dir) {
  runGit(dir, ['init', '-q', '--template=', '-b', 'main']);
  runGit(dir, ['config', 'user.email', 'test@example.com']);
  runGit(dir, ['config', 'user.name', 'Test User']);
}

function copyMinimalRepoForHygiene(dst) {
  fs.cpSync(path.join(REPO_ROOT, 'skills'), path.join(dst, 'skills'), { recursive: true });
  fs.cpSync(path.join(REPO_ROOT, '.claude-plugin'), path.join(dst, '.claude-plugin'), { recursive: true });
  fs.mkdirSync(path.join(dst, '.ofidd/scripts'), { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, '.ofidd/.gitignore'), path.join(dst, '.ofidd/.gitignore'));
  fs.copyFileSync(path.join(REPO_ROOT, '.ofidd/config.json'), path.join(dst, '.ofidd/config.json'));
  fs.copyFileSync(
    path.join(REPO_ROOT, '.ofidd/scripts/rollback-check.mjs'),
    path.join(dst, '.ofidd/scripts/rollback-check.mjs')
  );
  fs.mkdirSync(path.join(dst, '.trust-gates'), { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, '.trust-gates/.gitignore'), path.join(dst, '.trust-gates/.gitignore'));
  fs.copyFileSync(path.join(REPO_ROOT, '.trust-gates/config.json'), path.join(dst, '.trust-gates/config.json'));
  fs.copyFileSync(path.join(REPO_ROOT, 'README.md'), path.join(dst, 'README.md'));
  fs.copyFileSync(path.join(REPO_ROOT, 'AGENTS.md'), path.join(dst, 'AGENTS.md'));
  fs.copyFileSync(path.join(REPO_ROOT, 'LICENSE'), path.join(dst, 'LICENSE'));
  fs.copyFileSync(path.join(REPO_ROOT, 'package.json'), path.join(dst, 'package.json'));
  fs.copyFileSync(path.join(REPO_ROOT, 'package-lock.json'), path.join(dst, 'package-lock.json'));
  fs.copyFileSync(path.join(REPO_ROOT, '.gitignore'), path.join(dst, '.gitignore'));
  fs.mkdirSync(path.join(dst, '.github/workflows'), { recursive: true });
  fs.copyFileSync(
    path.join(REPO_ROOT, '.github/workflows/verify.yml'),
    path.join(dst, '.github/workflows/verify.yml')
  );
}

describe('snapshot-hash.mjs', () => {
  const savedHomeEnv = {};
  before(() => {
    for (const k of ['HOME', 'XDG_CONFIG_HOME', 'USERPROFILE']) {
      savedHomeEnv[k] = process.env[k];
      process.env[k] = ISOLATED_TEST_HOME;
    }
  });
  after(() => {
    for (const [k, v] of Object.entries(savedHomeEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it('supports unborn HEAD repos and detects untracked content, mode, and symlink target changes', () => {
    const dir = makeTempDir('tl-unborn-');
    try {
      initGitRepo(dir);
      const r0 = computeSnapshotHash({ repo: dir });
      assert.equal(r0.schema, 'truth-lines/snapshot/v1');
      assert.equal(r0.unborn_head, true);
      assert.equal(r0.base_commit, null);
      assert.equal(r0.head_commit, null);
      assert.match(r0.snapshot_hash, /^[0-9a-f]{16}$/);

      const f = path.join(dir, 'draft.txt');
      fs.writeFileSync(f, 'v1\n', 'utf8');
      const r1 = computeSnapshotHash({ repo: dir });
      assert.notEqual(r1.snapshot_hash, r0.snapshot_hash);
      assert.equal(r1.untracked_count, 1);

      fs.writeFileSync(f, 'v2\n', 'utf8');
      const r2 = computeSnapshotHash({ repo: dir });
      assert.notEqual(r2.snapshot_hash, r1.snapshot_hash);

      if (process.platform !== 'win32') {
        fs.chmodSync(f, 0o755);
        const r3 = computeSnapshotHash({ repo: dir });
        assert.notEqual(r3.snapshot_hash, r2.snapshot_hash);

        // Changing owner execute bit (0755 -> 0655) must change the snapshot hash
        fs.chmodSync(f, 0o655);
        const r3b = computeSnapshotHash({ repo: dir });
        assert.notEqual(r3b.snapshot_hash, r3.snapshot_hash);

        const link = path.join(dir, 'alias.txt');
        fs.symlinkSync('target-a', link);
        const r4 = computeSnapshotHash({ repo: dir });
        assert.notEqual(r4.snapshot_hash, r3b.snapshot_hash);
        fs.unlinkSync(link);
        fs.symlinkSync('target-b', link);
        const r5 = computeSnapshotHash({ repo: dir });
        assert.notEqual(r5.snapshot_hash, r4.snapshot_hash);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('tracks staged, unstaged, commit, explicit --base, raw autocrlf bytes, and dir-to-file replacement', () => {
    const dir = makeTempDir('tl-committed-');
    try {
      initGitRepo(dir);
      fs.mkdirSync(path.join(dir, 'nested'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'app.js'), 'export const x = 1;\n', 'utf8');
      fs.writeFileSync(path.join(dir, 'nested/item.txt'), 'inside\n', 'utf8');
      runGit(dir, ['add', '.']);
      runGit(dir, ['commit', '-q', '-m', 'init']);
      const baseSha = runGit(dir, ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();

      const clean1 = computeSnapshotHash({ repo: dir });
      const clean2 = computeSnapshotHash({ repo: dir });
      assert.equal(clean1.snapshot_hash, clean2.snapshot_hash);
      assert.equal(clean1.unborn_head, false);
      assert.equal(clean1.dirty, false);
      assert.equal(clean1.base_commit, baseSha);

      // Raw CRLF byte change must invalidate snapshot even when core.autocrlf=input leaves git status clean
      runGit(dir, ['config', 'core.autocrlf', 'input']);
      fs.writeFileSync(path.join(dir, 'app.js'), 'export const x = 1;\r\n', 'utf8');
      const crlfHash = computeSnapshotHash({ repo: dir });
      assert.notEqual(crlfHash.snapshot_hash, clean1.snapshot_hash);
      fs.writeFileSync(path.join(dir, 'app.js'), 'export const x = 1;\n', 'utf8');
      assert.equal(computeSnapshotHash({ repo: dir }).snapshot_hash, clean1.snapshot_hash);

      // Presentation-only diff.context change must NOT invalidate snapshot hash
      runGit(dir, ['config', 'diff.context', '0']);
      assert.equal(computeSnapshotHash({ repo: dir, base: baseSha }).snapshot_hash, clean1.snapshot_hash);

      // Replacing a tracked directory with a regular file (ENOTDIR on deleted descendant) must hash cleanly
      fs.rmSync(path.join(dir, 'nested'), { recursive: true, force: true });
      fs.writeFileSync(path.join(dir, 'nested'), 'now-a-file\n', 'utf8');
      const dirToFile = computeSnapshotHash({ repo: dir });
      assert.notEqual(dirToFile.snapshot_hash, clean1.snapshot_hash);
      fs.unlinkSync(path.join(dir, 'nested'));
      runGit(dir, ['checkout', '--', 'nested']);

      // Replacing a tracked directory with a symlink must NOT traverse into the symlink target
      if (process.platform !== 'win32') {
        const extTargetA = makeTempDir('tl-ext-a-');
        const extTargetB = makeTempDir('tl-ext-b-');
        try {
          fs.writeFileSync(path.join(extTargetA, 'item.txt'), 'external-v1\n', 'utf8');
          fs.writeFileSync(path.join(extTargetB, 'item.txt'), 'external-v1\n', 'utf8');
          fs.rmSync(path.join(dir, 'nested'), { recursive: true, force: true });
          fs.symlinkSync(extTargetA, path.join(dir, 'nested'));
          const symDirA1 = computeSnapshotHash({ repo: dir });
          assert.notEqual(symDirA1.snapshot_hash, clean1.snapshot_hash);
          assert.equal(symDirA1.dirty, true);
          // Mutating the external file behind the symlink must NOT alter the repository snapshot
          fs.writeFileSync(path.join(extTargetA, 'item.txt'), 'external-v2-mutated\n', 'utf8');
          const symDirA2 = computeSnapshotHash({ repo: dir });
          assert.equal(symDirA2.snapshot_hash, symDirA1.snapshot_hash);
          // Retargeting the symlink itself MUST alter the repository snapshot
          fs.unlinkSync(path.join(dir, 'nested'));
          fs.symlinkSync(extTargetB, path.join(dir, 'nested'));
          const symDirB = computeSnapshotHash({ repo: dir });
          assert.notEqual(symDirB.snapshot_hash, symDirA1.snapshot_hash);
        } finally {
          fs.rmSync(path.join(dir, 'nested'), { recursive: true, force: true });
          runGit(dir, ['checkout', '--', 'nested']);
          fs.rmSync(extTargetA, { recursive: true, force: true });
          fs.rmSync(extTargetB, { recursive: true, force: true });
        }
      }

      // Intentionally absent skip-worktree entry (sparse checkout) must keep dirty=false while still altering snapshot_hash
      runGit(dir, ['update-index', '--skip-worktree', 'nested/item.txt']);
      fs.unlinkSync(path.join(dir, 'nested/item.txt'));
      const sparseMissing = computeSnapshotHash({ repo: dir });
      assert.equal(sparseMissing.dirty, false);
      assert.notEqual(sparseMissing.snapshot_hash, clean1.snapshot_hash);
      runGit(dir, ['update-index', '--no-skip-worktree', 'nested/item.txt']);
      runGit(dir, ['checkout', '--', 'nested/item.txt']);
      assert.equal(computeSnapshotHash({ repo: dir }).snapshot_hash, clean1.snapshot_hash);

      // Unstaged edit -> staged edit -> commit against fixed --base all produce distinct hashes
      fs.writeFileSync(path.join(dir, 'app.js'), 'export const x = 2;\n', 'utf8');
      const unstaged = computeSnapshotHash({ repo: dir });
      assert.notEqual(unstaged.snapshot_hash, clean1.snapshot_hash);
      assert.equal(unstaged.dirty, true);

      runGit(dir, ['add', 'app.js']);
      const staged = computeSnapshotHash({ repo: dir });
      assert.notEqual(staged.snapshot_hash, unstaged.snapshot_hash);

      const stagedAgainstBase = computeSnapshotHash({ repo: dir, base: baseSha });
      runGit(dir, ['commit', '-q', '-m', 'update']);
      const committedAgainstBase = computeSnapshotHash({ repo: dir, base: baseSha });
      assert.notEqual(committedAgainstBase.snapshot_hash, stagedAgainstBase.snapshot_hash);
      assert.equal(committedAgainstBase.base_commit, baseSha);
      assert.notEqual(committedAgainstBase.head_commit, baseSha);

      // Case-variant --repo root & subdirectory paths must canonicalize via realpathSync.native on case-insensitive filesystems
      const upperRepo = path.join(path.dirname(dir), path.basename(dir).toUpperCase());
      const upperSub = path.join(dir, 'NESTED');
      if (fs.existsSync(upperRepo) && fs.realpathSync.native(upperRepo) === fs.realpathSync.native(dir)) {
        const lowerRootSnap = computeSnapshotHash({ repo: dir, base: baseSha });
        const upperRootSnap = computeSnapshotHash({ repo: upperRepo, base: baseSha });
        assert.equal(upperRootSnap.repo, lowerRootSnap.repo);
        assert.equal(upperRootSnap.scope_prefix, '');
        assert.equal(upperRootSnap.snapshot_hash, lowerRootSnap.snapshot_hash);

        const lowerSubSnap = computeSnapshotHash({ repo: path.join(dir, 'nested'), base: baseSha });
        const upperSubSnap = computeSnapshotHash({ repo: upperSub, base: baseSha });
        assert.equal(upperSubSnap.repo, lowerSubSnap.repo);
        assert.equal(upperSubSnap.scope_prefix, 'nested');
        assert.equal(upperSubSnap.snapshot_hash, lowerSubSnap.snapshot_hash);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enforces CLI exit codes, rejects duplicate/empty flags, and works via symlinked CLI', () => {
    const dir = makeTempDir('tl-cli-');
    const linkDir = makeTempDir('tl-cli-link-');
    try {
      initGitRepo(dir);
      fs.writeFileSync(path.join(dir, 'a.txt'), 'hello\n', 'utf8');
      runGit(dir, ['add', 'a.txt']);
      runGit(dir, ['commit', '-q', '-m', 'init']);

      const first = spawnSync(process.execPath, [SNAPSHOT_CLI, '--repo', dir], {
        encoding: 'utf8',
        env: sanitizedGitEnv(),
      });
      assert.equal(first.status, 0);
      const parsed = JSON.parse(first.stdout);
      assert.match(parsed.snapshot_hash, /^[0-9a-f]{16}$/);

      // Polluted GIT_CONFIG / GIT_DIR / GIT_WORK_TREE / GIT_INDEX_FILE / GIT_TEMPLATE_DIR / GIT_LITERAL_PATHSPECS
      // must NOT hijack snapshot-hash.mjs OR fixture initialization, and must leave the unrelated repo untouched.
      const otherRepo = makeTempDir('tl-other-repo-');
      const pollutedFixture = makeTempDir('tl-polluted-fixture-');
      try {
        initGitRepo(otherRepo);
        fs.writeFileSync(path.join(otherRepo, 'other.txt'), 'other\n', 'utf8');
        runGit(otherRepo, ['add', 'other.txt']);
        runGit(otherRepo, ['commit', '-q', '-m', 'other init']);
        const otherHeadBefore = runGit(otherRepo, ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
        const otherIndexBefore = fs.readFileSync(path.join(otherRepo, '.git/index'));
        const otherConfigBefore = fs.readFileSync(path.join(otherRepo, '.git/config'), 'utf8');

        const savedEnv = {
          GIT_CONFIG: process.env.GIT_CONFIG,
          GIT_DIR: process.env.GIT_DIR,
          GIT_WORK_TREE: process.env.GIT_WORK_TREE,
          GIT_INDEX_FILE: process.env.GIT_INDEX_FILE,
          GIT_LITERAL_PATHSPECS: process.env.GIT_LITERAL_PATHSPECS,
        };
        try {
          process.env.GIT_CONFIG = path.join(otherRepo, '.git/config');
          process.env.GIT_DIR = path.join(otherRepo, '.git');
          process.env.GIT_WORK_TREE = otherRepo;
          process.env.GIT_INDEX_FILE = path.join(otherRepo, '.git/index');
          process.env.GIT_LITERAL_PATHSPECS = '1';
          initGitRepo(pollutedFixture);
          fs.writeFileSync(path.join(pollutedFixture, 'p.txt'), 'ok\n', 'utf8');
          runGit(pollutedFixture, ['add', 'p.txt']);
          runGit(pollutedFixture, ['commit', '-q', '-m', 'fixture init']);
        } finally {
          for (const [k, v] of Object.entries(savedEnv)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
          }
        }

        const polluted = spawnSync(process.execPath, [SNAPSHOT_CLI, '--repo', dir], {
          encoding: 'utf8',
          env: sanitizedGitEnv({
            GIT_CONFIG: path.join(otherRepo, '.git/config'),
            GIT_DIR: path.join(otherRepo, '.git'),
            GIT_WORK_TREE: otherRepo,
            GIT_INDEX_FILE: path.join(otherRepo, '.git/index'),
            GIT_LITERAL_PATHSPECS: '1',
          }),
        });
        assert.equal(polluted.status, 0, polluted.stderr);
        const pollutedJson = JSON.parse(polluted.stdout);
        assert.equal(pollutedJson.head_commit, parsed.head_commit);
        assert.equal(pollutedJson.snapshot_hash, parsed.snapshot_hash);
        assert.equal(pollutedJson.untracked_count, 0);
        assert.notEqual(pollutedJson.head_commit, otherHeadBefore);
        assert.equal(runGit(otherRepo, ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(), otherHeadBefore);
        assert.equal(Buffer.compare(fs.readFileSync(path.join(otherRepo, '.git/index')), otherIndexBefore), 0);
        assert.equal(fs.readFileSync(path.join(otherRepo, '.git/config'), 'utf8'), otherConfigBefore);
      } finally {
        fs.rmSync(otherRepo, { recursive: true, force: true });
        fs.rmSync(pollutedFixture, { recursive: true, force: true });
      }

      // Standalone execution outside the repository (strictly verifying zero node_modules in any ancestor + clearing NODE_PATH)
      const standaloneSkillDir = makeTempDir('tl-standalone-skill-');
      try {
        assert.equal(hasAncestorEntry(standaloneSkillDir, 'node_modules'), false);
        fs.cpSync(path.join(REPO_ROOT, 'skills/truth-lines'), path.join(standaloneSkillDir, 'truth-lines'), {
          recursive: true,
        });
        const isolatedEnv = sanitizedGitEnv();
        delete isolatedEnv.NODE_PATH;
        // Negative control: confirm a root devDependency (`yaml`) cannot resolve from the isolated skill tree
        const yamlProbe = spawnSync(
          process.execPath,
          ['--input-type=module', '-e', "import 'yaml';"],
          {
            cwd: path.join(standaloneSkillDir, 'truth-lines/scripts'),
            encoding: 'utf8',
            env: isolatedEnv,
          }
        );
        assert.equal(
          yamlProbe.error,
          undefined,
          `Expected yaml isolation probe to spawn cleanly: ${yamlProbe.error?.message}`
        );
        assert.equal(
          yamlProbe.signal,
          null,
          `Expected yaml isolation probe not to terminate via signal: ${yamlProbe.signal}`
        );
        assert.equal(
          yamlProbe.status,
          1,
          `Expected isolated skill directory to fail importing yaml with exit 1 (got ${yamlProbe.status}): ${yamlProbe.stderr}`
        );
        assert.match(yamlProbe.stderr, /ERR_MODULE_NOT_FOUND[\s\S]*['"]yaml['"]/);

        const standaloneCli = path.join(standaloneSkillDir, 'truth-lines/scripts/snapshot-hash.mjs');
        const standaloneRun = spawnSync(process.execPath, [standaloneCli, '--repo', dir], {
          cwd: standaloneSkillDir,
          encoding: 'utf8',
          env: isolatedEnv,
        });
        assert.equal(standaloneRun.status, 0, standaloneRun.stderr);
        const standaloneJson = JSON.parse(standaloneRun.stdout);
        assert.equal(standaloneJson.snapshot_hash, parsed.snapshot_hash);

        const standaloneStateCli = path.join(standaloneSkillDir, 'truth-lines/scripts/resolve-state.mjs');
        const standaloneStateRun = spawnSync(process.execPath, [standaloneStateCli, '--repo', dir], {
          cwd: standaloneSkillDir,
          encoding: 'utf8',
          env: isolatedEnv,
        });
        assert.equal(standaloneStateRun.status, 0, standaloneStateRun.stderr);
        const standaloneStateJson = JSON.parse(standaloneStateRun.stdout);
        assert.equal(standaloneStateJson.state, 'ready');
        assert.equal(standaloneStateJson.activeMode, 'in-repo');
      } finally {
        fs.rmSync(standaloneSkillDir, { recursive: true, force: true });
      }

      if (process.platform !== 'win32') {
        const cliLink = path.join(linkDir, 'snapshot-link.mjs');
        fs.symlinkSync(SNAPSHOT_CLI, cliLink);
        const viaLink = spawnSync(
          process.execPath,
          [cliLink, '--repo', dir, '--verify-hash', parsed.snapshot_hash],
          { encoding: 'utf8', env: sanitizedGitEnv() }
        );
        assert.equal(viaLink.status, 0);
        assert.equal(JSON.parse(viaLink.stdout).matched, true);
      }

      fs.writeFileSync(path.join(dir, 'a.txt'), 'mutated\n', 'utf8');
      const changed = spawnSync(
        process.execPath,
        [SNAPSHOT_CLI, '--repo', dir, '--verify-hash', parsed.snapshot_hash],
        { encoding: 'utf8', env: sanitizedGitEnv() }
      );
      assert.equal(changed.status, 2);
      const changedJson = JSON.parse(changed.stdout);
      assert.equal(changedJson.matched, false);
      assert.equal(changedJson.error, 'snapshot_changed');

      for (const badArgs of [
        ['--repo', dir, '--verify-hash', 'NOTHEX'],
        ['--repo', ''],
        ['--repo', dir, '--repo', dir],
        ['--repo', dir, '--base', 'nonexistent-ref-xyz'],
        ['--unknown-flag'],
      ]) {
        const res = spawnSync(process.execPath, [SNAPSHOT_CLI, ...badArgs], {
          encoding: 'utf8',
          env: sanitizedGitEnv(),
        });
        assert.equal(res.status, 1, `Expected exit 1 for args: ${badArgs.join(' ')}`);
      }

      const nonGit = makeTempDir('tl-nongit-');
      try {
        const ng = spawnSync(process.execPath, [SNAPSHOT_CLI, '--repo', nonGit], {
          encoding: 'utf8',
          env: sanitizedGitEnv(),
        });
        assert.equal(ng.status, 1);
      } finally {
        fs.rmSync(nonGit, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      fs.rmSync(linkDir, { recursive: true, force: true });
    }
  });

  it('resists framing collisions, scopes --repo subdirs, fails closed on untracked nested repos and corrupt HEAD', () => {
    const dir = makeTempDir('tl-hardening-');
    try {
      initGitRepo(dir);
      fs.mkdirSync(path.join(dir, 'pkg'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'root.txt'), 'root-v1\n', 'utf8');
      fs.writeFileSync(path.join(dir, 'pkg/mod.txt'), 'mod-v1\n', 'utf8');
      runGit(dir, ['add', '.']);
      runGit(dir, ['commit', '-q', '-m', 'init']);

      // 1. Subdirectory scope_prefix distinguishes subdir from root and ignores edits outside subdir
      const rootClean = computeSnapshotHash({ repo: dir });
      const pkgClean = computeSnapshotHash({ repo: path.join(dir, 'pkg') });
      assert.equal(rootClean.scope_prefix, '');
      assert.equal(pkgClean.scope_prefix, 'pkg');
      assert.notEqual(rootClean.snapshot_hash, pkgClean.snapshot_hash);

      fs.writeFileSync(path.join(dir, 'root.txt'), 'root-v2\n', 'utf8');
      assert.equal(computeSnapshotHash({ repo: path.join(dir, 'pkg') }).snapshot_hash, pkgClean.snapshot_hash);
      assert.notEqual(computeSnapshotHash({ repo: dir }).snapshot_hash, rootClean.snapshot_hash);
      fs.writeFileSync(path.join(dir, 'root.txt'), 'root-v1\n', 'utf8');

      // 2. diff.external config never interferes with snapshot hashing
      runGit(dir, ['config', 'diff.external', '/nonexistent/ext-diff-tool']);
      fs.writeFileSync(path.join(dir, 'pkg/mod.txt'), 'mod-v2\n', 'utf8');
      assert.notEqual(computeSnapshotHash({ repo: path.join(dir, 'pkg') }).snapshot_hash, pkgClean.snapshot_hash);
      fs.writeFileSync(path.join(dir, 'pkg/mod.txt'), 'mod-v1\n', 'utf8');

      // 3. Length-prefixed framing prevents untracked byte-redistribution collisions
      fs.writeFileSync(path.join(dir, 'a.txt'), '12', 'utf8');
      fs.writeFileSync(path.join(dir, 'b.txt'), '3', 'utf8');
      const combo1 = computeSnapshotHash({ repo: dir });
      fs.writeFileSync(path.join(dir, 'a.txt'), '1', 'utf8');
      fs.writeFileSync(path.join(dir, 'b.txt'), '23', 'utf8');
      const combo2 = computeSnapshotHash({ repo: dir });
      assert.notEqual(combo1.snapshot_hash, combo2.snapshot_hash);
      fs.unlinkSync(path.join(dir, 'a.txt'));
      fs.unlinkSync(path.join(dir, 'b.txt'));

      // 4. Untracked nested Git repository fails closed instead of silently hashing 'DIR'
      const nestedRepo = path.join(dir, 'untracked-nested');
      fs.mkdirSync(nestedRepo, { recursive: true });
      initGitRepo(nestedRepo);
      fs.writeFileSync(path.join(nestedRepo, 'secret.txt'), 'v1\n', 'utf8');
      assert.throws(() => computeSnapshotHash({ repo: dir }), /Untracked directory or nested repository/);
      fs.rmSync(nestedRepo, { recursive: true, force: true });

      // 5. Corrupt loose branch ref and corrupt detached HEAD both fail closed
      const mainRef = path.join(dir, '.git/refs/heads/main');
      const origRef = fs.readFileSync(mainRef, 'utf8');
      fs.writeFileSync(mainRef, 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef\n', 'utf8');
      assert.throws(() => computeSnapshotHash({ repo: dir }), /Unable to resolve HEAD/);
      fs.writeFileSync(mainRef, origRef, 'utf8');

      fs.writeFileSync(path.join(dir, '.git/HEAD'), 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef\n', 'utf8');
      assert.throws(() => computeSnapshotHash({ repo: dir }), /Unable to resolve HEAD/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('detects tracked, raw autocrlf, and untracked mutations inside initialized git submodules', () => {
    const subSrc = makeTempDir('tl-sub-src-');
    const parent = makeTempDir('tl-sub-parent-');
    try {
      initGitRepo(subSrc);
      fs.writeFileSync(path.join(subSrc, 'lib.txt'), 'v1\n', 'utf8');
      runGit(subSrc, ['add', 'lib.txt']);
      runGit(subSrc, ['commit', '-q', '-m', 'sub init']);

      initGitRepo(parent);
      runGit(parent, ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', subSrc, 'vendor/sub']);
      runGit(parent, ['commit', '-q', '-m', 'add submodule']);

      const clean = computeSnapshotHash({ repo: parent });
      assert.equal(clean.submodule_count, 1);

      // Tracked raw CRLF edit inside submodule with core.autocrlf=input invalidates hash
      runGit(path.join(parent, 'vendor/sub'), ['config', 'core.autocrlf', 'input']);
      fs.writeFileSync(path.join(parent, 'vendor/sub/lib.txt'), 'v1\r\n', 'utf8');
      assert.notEqual(computeSnapshotHash({ repo: parent }).snapshot_hash, clean.snapshot_hash);
      fs.writeFileSync(path.join(parent, 'vendor/sub/lib.txt'), 'v1\n', 'utf8');

      // Tracked content edit inside submodule invalidates hash
      fs.writeFileSync(path.join(parent, 'vendor/sub/lib.txt'), 'v2\n', 'utf8');
      assert.notEqual(computeSnapshotHash({ repo: parent }).snapshot_hash, clean.snapshot_hash);
      fs.writeFileSync(path.join(parent, 'vendor/sub/lib.txt'), 'v1\n', 'utf8');

      // Untracked file inside submodule invalidates hash
      const subUntrackedFile = path.join(parent, 'vendor/sub/extra.txt');
      fs.writeFileSync(subUntrackedFile, 'temp\n', 'utf8');
      assert.notEqual(computeSnapshotHash({ repo: parent }).snapshot_hash, clean.snapshot_hash);
      fs.unlinkSync(subUntrackedFile);

      assert.equal(computeSnapshotHash({ repo: parent }).snapshot_hash, clean.snapshot_hash);

      // Staged gitlink update (submodule HEAD matches new index SHA) must still report dirty=true and new hash
      const subDir = path.join(parent, 'vendor/sub');
      runGit(subDir, ['config', 'user.email', 'test@example.com']);
      runGit(subDir, ['config', 'user.name', 'Test User']);
      fs.writeFileSync(path.join(subDir, 'lib.txt'), 'v3\n', 'utf8');
      runGit(subDir, ['add', 'lib.txt']);
      runGit(subDir, ['commit', '-q', '-m', 'sub v3']);
      runGit(parent, ['add', 'vendor/sub']);
      const stagedGitlink = computeSnapshotHash({ repo: parent });
      assert.equal(stagedGitlink.dirty, true);
      assert.notEqual(stagedGitlink.snapshot_hash, clean.snapshot_hash);
      runGit(parent, ['reset', '--hard', '-q', 'HEAD']);
      runGit(subDir, ['checkout', '-q', 'HEAD~1']);

      // Intentionally absent skip-worktree submodule gitlink (alone AND combined with assume-unchanged) must keep dirty=false while altering hash
      runGit(parent, ['update-index', '--skip-worktree', 'vendor/sub']);
      fs.rmSync(subDir, { recursive: true, force: true });
      const sparseSub = computeSnapshotHash({ repo: parent });
      assert.equal(sparseSub.dirty, false);
      assert.notEqual(sparseSub.snapshot_hash, clean.snapshot_hash);
      runGit(parent, ['update-index', '--assume-unchanged', 'vendor/sub']);
      runGit(parent, ['update-index', '--skip-worktree', 'vendor/sub']);
      const sparseAssumeSub = computeSnapshotHash({ repo: parent });
      assert.equal(sparseAssumeSub.dirty, false);
      assert.notEqual(sparseAssumeSub.snapshot_hash, clean.snapshot_hash);
      runGit(parent, ['update-index', '--no-assume-unchanged', 'vendor/sub']);
      runGit(parent, ['update-index', '--no-skip-worktree', 'vendor/sub']);
      fs.mkdirSync(subDir, { recursive: true });
      runGit(parent, ['-c', 'protocol.file.allow=always', 'submodule', 'update', '--force', '-q', 'vendor/sub']);
      assert.equal(computeSnapshotHash({ repo: parent }).snapshot_hash, clean.snapshot_hash);

      // Replacing a tracked submodule or its parent directory with a symlink must never traverse into symlink target
      if (process.platform !== 'win32') {
        fs.rmSync(subDir, { recursive: true, force: true });
        fs.symlinkSync('dangling-target-a', subDir);
        const symA = computeSnapshotHash({ repo: parent });
        assert.notEqual(symA.snapshot_hash, clean.snapshot_hash);
        fs.unlinkSync(subDir);
        fs.symlinkSync('dangling-target-b', subDir);
        const symB = computeSnapshotHash({ repo: parent });
        assert.notEqual(symB.snapshot_hash, symA.snapshot_hash);

        // Replace parent directory `vendor` with symlink to an external directory containing a fake `sub`
        const extVendor = makeTempDir('tl-ext-vendor-');
        try {
          fs.mkdirSync(path.join(extVendor, 'sub'), { recursive: true });
          fs.writeFileSync(path.join(extVendor, 'sub/fake.txt'), 'ext-v1\n', 'utf8');
          fs.rmSync(path.join(parent, 'vendor'), { recursive: true, force: true });
          fs.symlinkSync(extVendor, path.join(parent, 'vendor'));
          const symVendor1 = computeSnapshotHash({ repo: parent });
          assert.equal(symVendor1.dirty, true);
          assert.notEqual(symVendor1.snapshot_hash, clean.snapshot_hash);
          fs.writeFileSync(path.join(extVendor, 'sub/fake.txt'), 'ext-v2\n', 'utf8');
          assert.equal(computeSnapshotHash({ repo: parent }).snapshot_hash, symVendor1.snapshot_hash);
        } finally {
          fs.rmSync(extVendor, { recursive: true, force: true });
        }
      }
    } finally {
      fs.rmSync(subSrc, { recursive: true, force: true });
      fs.rmSync(parent, { recursive: true, force: true });
    }
  });
});

describe('verify-hygiene.mjs (5-layer DAG, headers, neutrality, manifests)', () => {
  it('passes cleanly on the live truth-lines repository and via symlinked CLI', () => {
    const res = verifyRepo(REPO_ROOT);
    assert.equal(res.ok, true, `Expected clean repo hygiene, got errors:\n${res.errors.join('\n')}`);
    assert.equal(res.badHeaders, 0);
    assert.equal(res.dagViolations, 0);
    assert.ok(res.refCount >= 4);
    assert.ok(res.harnessCount >= 1);

    if (process.platform !== 'win32') {
      const linkDir = makeTempDir('tl-hyg-link-');
      try {
        const cliLink = path.join(linkDir, 'hygiene-link.mjs');
        fs.symlinkSync(HYGIENE_CLI, cliLink);
        const run = spawnSync(process.execPath, [cliLink, REPO_ROOT], { encoding: 'utf8', env: sanitizedGitEnv() });
        assert.equal(run.status, 0, run.stderr);
        assert.match(run.stdout, /^Hygiene OK:/);
      } finally {
        fs.rmSync(linkDir, { recursive: true, force: true });
      }
    }
  });

  it('fails closed on DAG violations, cycles, self-links, fences, neutrality, imports, symlinks, and manifest drift', () => {
    const dir = makeTempDir('tl-hygiene-neg-');
    try {
      copyMinimalRepoForHygiene(dir);
      const baseRes = verifyRepo(dir);
      assert.equal(baseRes.ok, true, `Baseline temp copy failed: ${baseRes.errors.join('; ')}`);

      // 1. Privacy leaks (raw + decoded Markdown entities + Unicode Linux home) & case-sensitive false-positive guards
      const refFile = path.join(dir, 'skills/truth-lines/references/basis-practice.md');
      const origRef = fs.readFileSync(refFile, 'utf8');
      fs.writeFileSync(refFile, `${origRef}\nRoute \`/users/123\` avoids head-of-line blocking.\n`, 'utf8');
      assert.equal(verifyRepo(dir).ok, true);
      for (const homePath of [
        '/Users/alice/dev',
        '/Users/李/dev',
        '/home/alice/dev',
        '/home/李/dev',
        'C:\\users\\alice\\dev',
        '&#47;Users&#47;alice&#47;dev',
        '![&#47;Users&#47;alice&#47;dev][refimg]\n\n[refimg]: ../assets/templates/decision-index.md',
        '~~~sh &#47;Users&#47;alice&#47;dev\necho ok\n~~~',
      ]) {
        fs.writeFileSync(refFile, `${origRef}\nPath leak: ${homePath}\n`, 'utf8');
        assert.ok(verifyRepo(dir).errors.some(e => e.includes('local user path leak')), `Expected home path leak for ${homePath}`);
      }
      fs.writeFileSync(refFile, `${origRef}\nHost-hack ref: AskUserQuestion\n`, 'utf8');
      assert.ok(verifyRepo(dir).errors.some(e => e.includes('forbidden private/host-hack term')));

      // 2. One-way 5-layer DAG enforcement (inline links, reference-style definitions, and fake frontmatter)
      for (const dagMd of [
        `\nSee [runtime](../harness/review-runtime.md).\n`,
        `\nSee [rt].\n\n[rt]: ../harness/review-runtime.md\n`,
        `\nSee [rt](../harness/review-runtime.md "Review runtime").\n`,
      ]) {
        fs.writeFileSync(refFile, `${origRef}${dagMd}`, 'utf8');
        const r = verifyRepo(dir);
        assert.equal(r.ok, false);
        assert.ok(r.dagViolations >= 1, `Expected DAG violation for: ${dagMd}`);
      }
      fs.writeFileSync(refFile, `---\n[rt](../harness/review-runtime.md)\n---\n${origRef}`, 'utf8');
      assert.ok(verifyRepo(dir).dagViolations >= 1);

      // 3. Markdown anchors, code-block isolation, broken links, exact fragment matching, raw HTML & UTF-8 BOM rejection
      fs.writeFileSync(
        refFile,
        `${origRef}\n\`\`\`sh\n# shell comment not an anchor\necho ok\n\`\`\`\n[bad](#shell-comment-not-an-anchor)\n`,
        'utf8'
      );
      assert.ok(verifyRepo(dir).errors.some(e => e.includes('broken anchor #shell-comment-not-an-anchor')));
      fs.writeFileSync(refFile, `${origRef}\n[broken](does-not-exist.md)\n`, 'utf8');
      assert.ok(verifyRepo(dir).errors.some(e => e.includes('broken link does-not-exist.md')));
      for (const validMd of [
        `\n\`\`\`md\n> [example](missing.md)\n<!-- ok -->\n[id]: missing.md\n\`\`\`\n`,
        `\nPlain prose a<b with [query](whitebox-review.md?x=1&y=2).\n`,
        `\n# \` abc \`\n\nSee [anchor](#abc).\n`,
        `\n# \`  abc  \`\n\n# *\`  abc  \`*\n\nSee [first](#-abc-) and [second](#-abc--1).\n`,
        `\n# Truth Lines — White-Box\n\nSee [ok](#truth-lines--white-box).\n`,
        `\n# Fix → Verify → Re-Review\n\nSee [ok](#fix--verify--re-review).\n`,
        `\n# [Field](#field_name)\n\n## \`field_name\`\n\nSee [ok](#field).\n`,
        `\n# foxtrot-1\n\n# foxtrot\n\n# foxtrot\n\nSee [ok](#foxtrot-2).\n`,
        `\n# K\n\nSee [ok](#k).\n`,
      ]) {
        fs.writeFileSync(refFile, `${origRef}${validMd}`, 'utf8');
        assert.equal(verifyRepo(dir).ok, true, `Expected clean pass for valid Markdown: ${validMd}`);
      }
      for (const badFrag of ['#K', '#%E2%84%AA']) {
        fs.writeFileSync(refFile, `${origRef}\n# K\n\n[bad](${badFrag})\n`, 'utf8');
        assert.ok(verifyRepo(dir).errors.some(e => e.includes(`broken anchor ${badFrag}`)));
      }
      for (const emptyFrag of ['[empty](#)', '[empty](whitebox-review.md#)']) {
        fs.writeFileSync(refFile, `${origRef}\n${emptyFrag}\n`, 'utf8');
        assert.ok(verifyRepo(dir).errors.some(e => e.includes('empty anchor fragment')));
      }
      // GitHub ignores <img> alt text in heading slugs (`# ![alt](...) Title` -> `#-title`, not `#alt-title`)
      const dummyImg = path.join(dir, 'skills/truth-lines/assets/templates/sample.md');
      fs.writeFileSync(dummyImg, '# Sample\n', 'utf8');
      try {
        fs.writeFileSync(
          refFile,
          `${origRef}\n# ![alt](../assets/templates/sample.md) Title\n\n[ok](#-title)\n`,
          'utf8'
        );
        assert.equal(verifyRepo(dir).ok, true);
        fs.writeFileSync(
          refFile,
          `${origRef}\n# ![alt](../assets/templates/sample.md) Title\n\n[bad](#alt-title)\n`,
          'utf8'
        );
        assert.ok(verifyRepo(dir).errors.some(e => e.includes('broken anchor #alt-title')));
      } finally {
        fs.rmSync(dummyImg, { force: true });
      }
      fs.writeFileSync(refFile, `${origRef}\n<a href="../harness/review-runtime.md">raw</a>\n`, 'utf8');
      assert.ok(verifyRepo(dir).errors.some(e => e.includes('raw HTML is not allowed')));
      fs.writeFileSync(refFile, `\uFEFF${origRef}`, 'utf8');
      assert.ok(verifyRepo(dir).errors.some(e => e.includes('UTF-8 BOM')));
      fs.writeFileSync(refFile, `${origRef}\n[empty]()\n`, 'utf8');
      assert.ok(verifyRepo(dir).errors.some(e => e.includes('empty link destination')));

      // 4. Malformed percent-encoding, directory anchors, and repository-root escape checks
      fs.writeFileSync(refFile, `${origRef}\n[bad](%E0%A4%A.md)\n`, 'utf8');
      assert.ok(verifyRepo(dir).errors.some(e => e.includes('malformed percent-encoding')));
      fs.writeFileSync(refFile, `${origRef}\n[diranchor](../references/#foo)\n`, 'utf8');
      assert.ok(verifyRepo(dir).errors.some(e => e.includes('cannot target non-file')));
      fs.writeFileSync(refFile, origRef, 'utf8');

      const readmeFile = path.join(dir, 'README.md');
      const origReadme = fs.readFileSync(readmeFile, 'utf8');
      const outsideDoc = path.join(path.dirname(dir), `outside-${path.basename(dir)}.md`);
      fs.writeFileSync(outsideDoc, '# Outside\n', 'utf8');
      try {
        fs.writeFileSync(readmeFile, `${origReadme}\n[out](../${path.basename(outsideDoc)})\n`, 'utf8');
        assert.ok(verifyRepo(dir).errors.some(e => e.includes('escapes repository root')));
      } finally {
        fs.rmSync(outsideDoc, { force: true });
        fs.writeFileSync(readmeFile, origReadme, 'utf8');
      }

      // Missing required root docs (README.md / AGENTS.md) must fail explicitly
      const agentsFile = path.join(dir, 'AGENTS.md');
      const origAgents = fs.readFileSync(agentsFile, 'utf8');
      fs.unlinkSync(readmeFile);
      assert.ok(verifyRepo(dir).errors.some(e => e.includes('Missing required repository document: README.md')));
      fs.writeFileSync(readmeFile, origReadme, 'utf8');
      fs.unlinkSync(agentsFile);
      assert.ok(verifyRepo(dir).errors.some(e => e.includes('Missing required repository document: AGENTS.md')));
      fs.writeFileSync(agentsFile, origAgents, 'utf8');

      // 5. Tool/host/VCS neutrality in references/, harness/, and assets/templates/ (raw + decoded HTML entities + fenced lang/meta)
      for (const neutralLeak of [
        'Use git status here.',
        'Use &#103;it status here.',
        '~~~&#103;it\necho ok\n~~~',
      ]) {
        fs.writeFileSync(refFile, `${origRef}\n${neutralLeak}\n`, 'utf8');
        assert.ok(verifyRepo(dir).errors.some(e => e.includes('tool/host neutrality')), `Expected neutrality failure for ${neutralLeak}`);
      }
      fs.writeFileSync(refFile, origRef, 'utf8');

      const harnessFile = path.join(dir, 'skills/truth-lines/harness/review-runtime.md');
      const origHarness = fs.readFileSync(harnessFile, 'utf8');
      for (const harnessLeak of ['Compare against HEAD directly.', 'Delegate to ofidd here.', 'Invoke resolve-state.mjs directly.']) {
        fs.writeFileSync(harnessFile, `${origHarness}\n${harnessLeak}\n`, 'utf8');
        assert.ok(verifyRepo(dir).errors.some(e => e.includes('tool/host neutrality')), `Expected neutrality failure for ${harnessLeak}`);
      }
      fs.writeFileSync(harnessFile, origHarness, 'utf8');

      const tplGiFile = path.join(dir, 'skills/truth-lines/assets/templates/truth-lines.gitignore');
      const origTplGi = fs.readFileSync(tplGiFile, 'utf8');
      // Independent missing-entry and arbitrary-negation checks
      fs.writeFileSync(tplGiFile, '*.local.*\nprep/\n', 'utf8');
      assert.ok(verifyRepo(dir).errors.some(e => e.includes('missing or negated required entries')));
      fs.writeFileSync(tplGiFile, '*.local.*\nprep/\nruntime/\n!keep.md\n', 'utf8');
      assert.ok(verifyRepo(dir).errors.some(e => e.includes('missing or negated required entries')));
      fs.writeFileSync(tplGiFile, '*.local.*\nprep/\nruntime/\n!prep/\n', 'utf8');
      assert.ok(verifyRepo(dir).errors.some(e => e.includes('missing or negated required entries')));
      fs.writeFileSync(tplGiFile, origTplGi, 'utf8');

      const tplFile = path.join(dir, 'skills/truth-lines/assets/templates/decision-index.md');
      const origTpl = fs.readFileSync(tplFile, 'utf8');
      fs.writeFileSync(tplFile, `${origTpl}\nRun trust-gates first.\n`, 'utf8');
      assert.ok(verifyRepo(dir).errors.some(e => e.includes('tool/host neutrality')));
      fs.writeFileSync(tplFile, `${origTpl}\nSee [basis](../../references/basis-practice.md).\n`, 'utf8');
      assert.ok(verifyRepo(dir).dagViolations >= 1);
      fs.writeFileSync(tplFile, origTpl, 'utf8');

      // 6. Whitespace-only 3-line header in references/
      fs.writeFileSync(refFile, 'Owns:   \nExcludes: none\nRecheck when: never\n\n# Body\n', 'utf8');
      assert.ok(verifyRepo(dir).badHeaders >= 1);
      fs.writeFileSync(refFile, origRef, 'utf8');

      // 7. Playbook cycles, self-file links, deep iterative DFS (--stack-size=256), and bounded cycle diagnostics
      const alignFile = path.join(dir, 'skills/truth-lines/playbooks/align.md');
      const auditFile = path.join(dir, 'skills/truth-lines/playbooks/audit.md');
      const origAlign = fs.readFileSync(alignFile, 'utf8');
      const origAudit = fs.readFileSync(auditFile, 'utf8');
      fs.writeFileSync(auditFile, `${origAudit}\nBack to [align](align.md).\n`, 'utf8');
      assert.ok(verifyRepo(dir).errors.some(e => e.includes('DAG cycle')));
      fs.writeFileSync(auditFile, origAudit, 'utf8');

      fs.writeFileSync(alignFile, `${origAlign}\nSelf [self](align.md).\n`, 'utf8');
      assert.ok(verifyRepo(dir).errors.some(e => e.includes('self-file link')));
      fs.writeFileSync(alignFile, origAlign, 'utf8');

      const chainDir = path.join(dir, 'skills/truth-lines/references');
      const chainFiles = [];
      // canonicalFileId must preserve exact 64-bit bigint inode identity (distinguishing adjacent inodes above Number.MAX_SAFE_INTEGER)
      const stBig = fs.statSync(dir, { bigint: true });
      if (stBig.ino !== 0n) {
        assert.equal(canonicalFileId(dir), `${stBig.dev}:${stBig.ino}`);
      }
      {
        const origStatSync = fs.statSync.bind(fs);
        const realDir = fs.realpathSync.native(dir);
        const realSkill = fs.realpathSync.native(path.join(dir, 'skills'));
        const statMock = mock.method(fs, 'statSync', (p, opts) => {
          const target = String(p);
          if (target === realDir || target === realSkill) {
            const bigIno = target === realDir ? 9007199254740992n : 9007199254740993n;
            return opts?.bigint ? { dev: 1n, ino: bigIno } : { dev: 1, ino: Number(bigIno) };
          }
          return origStatSync(p, opts);
        });
        try {
          const idA = canonicalFileId(dir);
          const idB = canonicalFileId(path.join(dir, 'skills'));
          assert.equal(idA, '1:9007199254740992');
          assert.equal(idB, '1:9007199254740993');
          assert.notEqual(idA, idB);
        } finally {
          statMock.mock.restore();
        }
      }

      try {
        const BACK_EDGES = 1500;
        const N = BACK_EDGES + 1;
        for (let k = 0; k < N; k += 1) {
          const fname = `chain-${String(k).padStart(4, '0')}.md`;
          const fpath = path.join(chainDir, fname);
          chainFiles.push(fpath);
          const nextLink = k + 1 < N ? `\nSee [next](chain-${String(k + 1).padStart(4, '0')}.md).\n` : '\nEnd.\n';
          fs.writeFileSync(
            fpath,
            `Owns: Chain node ${k}.\nExcludes: Everything else.\nRecheck when: Chain changes.\n${nextLink}`,
            'utf8'
          );
        }
        const cliRes = spawnSync(process.execPath, ['--stack-size=256', HYGIENE_CLI, dir], {
          encoding: 'utf8',
          env: sanitizedGitEnv(),
        });
        assert.equal(cliRes.status, 0, `Expected iterative DFS to pass under --stack-size=256: ${cliRes.stderr}`);
        for (let k = 1; k < N; k += 1) {
          fs.appendFileSync(chainFiles[k], `\nBack [root](chain-0000.md).\n`, 'utf8');
        }
        const rCyc = verifyRepo(dir);
        assert.equal(rCyc.ok, false);
        assert.equal(rCyc.dagViolations, BACK_EDGES);
        assert.equal(rCyc.errors.filter(e => e.startsWith('DAG cycle detected')).length, 50);
        assert.ok(rCyc.errors.includes(`DAG cycle diagnostics capped: ${BACK_EDGES - 50} additional cycles omitted`));
        assert.ok(rCyc.errors.join('\n').length < 50000, 'Expected bounded cycle diagnostic output');
      } finally {
        for (const fpath of chainFiles) fs.rmSync(fpath, { force: true });
      }

      // 8. Skill script zero-external-dependency AST enforcement (acorn)
      const scriptFile = path.join(dir, 'skills/truth-lines/scripts/snapshot-hash.mjs');
      const origScript = fs.readFileSync(scriptFile, 'utf8');
      fs.writeFileSync(scriptFile, `${origScript}\n// comment mentioning from 'HEAD'\n`, 'utf8');
      assert.equal(verifyRepo(dir).ok, true);
      fs.writeFileSync(scriptFile, origScript, 'utf8');

      const badScript = path.join(dir, 'skills/truth-lines/scripts/bad-helper.mjs');
      try {
        for (const [snippet, expected] of [
          ["import 'lodash';\nimport fs from 'node:fs';\nconsole.log(fs);\n", 'third-party import'],
          ["import{camelCase}from'lodash';\nconsole.log(camelCase);\n", 'third-party import'],
          ["export * from 'lodash';\n", 'third-party import'],
          ["export { foo } from 'lodash';\n", 'third-party import'],
          ["// helpers\rimport 'lodash';\n", 'third-party import'],
          ["console.log(`${(await import('lodash')).default.VERSION}`);\n", 'third-party import'],
          ["let π = 2; const x = π++ / (await import('lodash')).default.VERSION.length;\n", 'third-party import'],
          ["for (const m of /'/.exec('') ?? []) {} await import('lodash');\n", 'third-party import'],
          ["export default ++/'/.lastIndex; await import('lodash');\n", 'third-party import'],
          ["do --/'/.lastIndex; while (false); await import('lodash');\n", 'third-party import'],
          ["const x = requ\\u0069re('lodash');\nconsole.log(x);\n", 'third-party import'],
          ["const x = globalThis?.require('lodash');\nconsole.log(x);\n", 'global object container (globalThis) forbidden'],
          ["const m = globalThis.process['getBuiltinModule']('node:module');\nconsole.log(m);\n", 'global object container (globalThis) forbidden'],
          ["const m = global.process['getBuiltin' + 'Module']('node:module');\nconsole.log(m);\n", 'global object container (global) forbidden'],
          ["import { createRequire } from 'node:module';\nconst load = createRequire(import.meta.url);\nexport const y = load('yaml');\n", 'node:module loader import forbidden'],
          ["await import('node:module');\n", 'node:module loader import forbidden'],
          ["const m = process.getBuiltinModule('node:module');\nconsole.log(m);\n", 'dynamic module loader API (getBuiltinModule)'],
          ["const g = process['getBuiltinModule'];\nconsole.log(g('module'));\n", 'indirect, destructured, computed, or non-allowlisted access to process'],
          ["const { getBuiltinModule: g } = process;\nconsole.log(g('module'));\n", 'dynamic module loader API (getBuiltinModule)'],
          ["const { ['getBuiltinModule']: g } = process;\nconsole.log(g('module'));\n", 'computed destructuring key forbidden'],
          ["import { getBuiltinModule as builtin } from 'node:process';\nexport const y = builtin('module');\n", 'node:process import forbidden'],
          ["import { default as proc } from 'node:process';\nconsole.log(proc['getBuiltin' + 'Module']('module'));\n", 'node:process import forbidden'],
          ["const proc = await import('node:process');\nconsole.log(proc);\n", 'node:process import forbidden'],
          ["import * as proc from 'node:process';\nconsole.log(proc);\n", 'node:process import forbidden'],
          ["const g = process['getBuiltin' + 'Module'];\nconsole.log(g('module'));\n", 'indirect, destructured, computed, or non-allowlisted access to process'],
          ["const g = process[`${'getBuiltin'}Module`];\nconsole.log(g('module'));\n", 'indirect, destructured, computed, or non-allowlisted access to process'],
          ["const k = 'getBuiltinModule';\nconst g = process[k];\nconsole.log(g('module'));\n", 'indirect, destructured, computed, or non-allowlisted access to process'],
          ["function load(k) { return process[k]; }\nexport default load;\n", 'indirect, destructured, computed, or non-allowlisted access to process'],
          ["function load(k) { const { [k]: api } = process; return api; }\nexport default load;\n", 'indirect, destructured, computed, or non-allowlisted access to process'],
          ["const p = process.on('exit', () => {});\nconsole.log(p['getBuiltin' + 'Module']('node:module'));\n", 'indirect, destructured, computed, or non-allowlisted access to process'],
          ["const p = process.once('exit', () => {});\nconsole.log(p['getBuiltin' + 'Module']('node:module'));\n", 'indirect, destructured, computed, or non-allowlisted access to process'],
          ["export const resolved = import.meta.resolve('yaml');\n", 'indirect, computed, or non-allowlisted access to import.meta'],
          ["const m = import.meta;\nexport const resolved = m.resolve('yaml');\n", 'indirect, computed, or non-allowlisted access to import.meta'],
          ["function f() { const specifier = 'node:fs'; return specifier; }\nawait import(specifier);\n", 'dynamic or computed import()'],
          ["import 'node:no_such_module';\n", 'unknown or unsupported Node built-in import'],
          ["import './not-here.mjs';\n", 'relative import target does not exist or is not a regular file'],
          ["import '../SKILL.md';\n", 'relative import target must be a loadable JS/ESM module'],
          ["import './snapshot-hash.MJS';\n", 'relative import target must be a loadable JS/ESM module'],
          ["const p = 'C:\\\\Users\\\\alice\\\\dev';\nconsole.log(p);\n", 'local user path leak'],
          ["export const cfg = { 'C:\\\\Users\\\\alice\\\\dev': 1 };\n", 'local user path leak'],
          ["const { 'C:\\\\Users\\\\alice\\\\dev': leaked } = {};\nconsole.log(leaked);\n", 'local user path leak'],
          ["const v = 1;\nexport { v as 'C:\\\\Users\\\\alice\\\\dev' };\n", 'local user path leak'],
          ["const r = require;\nexport default r;\n", 'indirect require reference forbidden'],
          ["await import(dynamicPath);\n", 'dynamic or computed import()'],
          ["await import('./' + '../../../scripts/verify-hygiene.mjs');\n", 'dynamic or computed import()'],
          ["const r = require(dynamicPath);\nconsole.log(r);\n", 'dynamic or computed require()'],
          ["import x from '../../../scripts/verify-hygiene.mjs';\nconsole.log(x);\n", 'relative import escapes'],
          ["await import('./%2E%2E/%2E%2E/%2E%2E/scripts/verify-hygiene.mjs');\n", 'relative import escapes'],
          ["const cfg = require('./#/../../../../.trust-gates/config.json');\nconsole.log(cfg);\n", 'relative import escapes'],
          ["import './\\x2e./../../scripts/verify-hygiene.mjs';\n", 'relative import escapes'],
          ["await import(`./\\x2e\\x2e/\\x2e\\x2e/outside.mjs`);\n", 'relative import escapes'],
        ]) {
          fs.writeFileSync(badScript, snippet, 'utf8');
          const r = verifyRepo(dir);
          assert.equal(r.ok, false, `Expected failure for: ${snippet}`);
          assert.ok(r.errors.some(e => e.includes(expected)), `Expected ${expected} for: ${snippet}; got: ${r.errors.join('; ')}`);
        }
      } finally {
        fs.rmSync(badScript, { force: true });
      }

      // 9. Skill tree isolation: unclassified files, node_modules, and symlinks inside skills/truth-lines/ rejected
      const stray = path.join(dir, 'skills/truth-lines/stray.txt');
      fs.writeFileSync(stray, 'oops\n', 'utf8');
      assert.ok(verifyRepo(dir).errors.some(e => e.includes('Unclassified file')));
      fs.unlinkSync(stray);

      const nestedNm = path.join(dir, 'skills/truth-lines/node_modules');
      fs.mkdirSync(nestedNm, { recursive: true });
      assert.ok(verifyRepo(dir).errors.some(e => e.includes('Forbidden entry inside skills/truth-lines/')));
      fs.rmSync(nestedNm, { recursive: true, force: true });

      if (process.platform !== 'win32') {
        const symNm = path.join(dir, 'skills/truth-lines/node_modules');
        fs.symlinkSync(path.join(dir, 'README.md'), symNm);
        assert.ok(verifyRepo(dir).errors.some(e => e.includes('Symlink not allowed')));
        fs.unlinkSync(symNm);
      }

      // 10. SKILL.md YAML 1.2 frontmatter validation (structurally built fixtures) + designated Playbook column routing + containment
      const skillFile = path.join(dir, 'skills/truth-lines/SKILL.md');
      const origSkill = fs.readFileSync(skillFile, 'utf8');
      const normSkill = origSkill.replace(/\r\n?/g, '\n');
      const fmSplit = normSkill.match(/^---\n[\s\S]*?\n---([\s\S]*)$/);
      assert.ok(fmSplit, 'Expected SKILL.md to contain YAML frontmatter');
      const skillBody = fmSplit[1];
      const withFm = fmBody => `---\n${fmBody}\n---${skillBody}`;
      const validDesc = 'description: Valid long enough description text here';
      const aliasBombFm =
        'a: &a [x,x,x,x,x,x,x,x,x,x]\nb: &b [*a,*a,*a,*a,*a,*a,*a,*a,*a,*a]\nc: &c [*b,*b,*b,*b,*b,*b,*b,*b,*b,*b]\nname: truth-lines\n' +
        validDesc;
      for (const badFm of [
        'name: truth-lines\ndescription: ""\ndescription: Valid description text that is long enough',
        `&n name: wrong\n*n : truth-lines\n${validDesc}`,
        `name: truth-lines\n  staging\n${validDesc}`,
        `name: truth-lines\u00a0#staging\n${validDesc}`,
        `name: "truth-\\U00110000lines"\n${validDesc}`,
        'name: truth-lines\ndescription:release-notes-v1: some extra notes',
        'name: truth-lines\ndescription: >- # comment only, not a real description',
        'name: truth-lines\ndescription: >-\u00a0# malformed block header comment',
        'name: truth-lines\ndescription: |3-\n  Only two spaces of indentation here.',
        `name: truth-lines\ndescription: ${'\u0085'.repeat(20)}`,
        'name: truth-lines\ndescription: "Sufficiently long quoted description with \\uD800 surrogate"',
        'name: truth-lines\ndescription: Valid description containing \u0000 nul byte',
        'name: truth-lines\ndescription: Valid description containing \u0081 c1 control',
        'name: truth-lines\ndescription: Valid description containing \x7f unquoted DEL',
        'name: truth-lines\ndescription: *missing',
        aliasBombFm,
        'name: truth-lines\ndescription: !custom Valid description text that is long enough',
        'name: truth-lines\ndescription: "Review code from C:\\\\Users\\\\alice\\\\Documents safely"',
        '',
        '# comment only',
        'null',
        '~',
        `name: truth-lines\n${validDesc}\nextra: !!set {"C:\\\\Users\\\\alice\\\\dev": null}`,
      ]) {
        fs.writeFileSync(skillFile, withFm(badFm), 'utf8');
        const rSkill = verifyRepo(dir);
        assert.equal(rSkill.ok, false, `Expected malformed or leaking SKILL.md YAML frontmatter to fail closed: ${JSON.stringify(badFm)}`);
      }
      // YAML 1.2.2 §7.3.1 & §7.3.2 allow nb-json (including literal DEL U+007F and C1) inside double- and single-quoted scalars
      for (const quotedDesc of [
        'description: "Valid long enough description with \x7f DEL allowed in double quotes"',
        "description: 'Valid long enough description with \x7f DEL and \u0081 C1 allowed in single quotes'",
      ]) {
        fs.writeFileSync(skillFile, withFm(`name: truth-lines\n${quotedDesc}`), 'utf8');
        assert.equal(verifyRepo(dir).ok, true, `Expected valid quoted YAML scalar to pass: ${quotedDesc}`);
      }
      // SKILL.md routing checks using independent canonical table fixtures (independent of live label/pipe style)
      const makeRoutingSkill = body => `---\nname: truth-lines\n${validDesc}\n---\n\n# Truth Lines\n\n${body}\n`;
      const baseRows = [
        'align | Align pre-code basis | [align](playbooks/align.md)',
        'audit | Audit logic closure | [audit](playbooks/audit.md)',
        'review | Independent review | [review](playbooks/review.md)',
        'evaluate | Evaluate findings | [evaluate](playbooks/evaluate.md)',
      ];
      // Valid pipe-less GFM table with reference-style link must pass cleanly
      fs.writeFileSync(
        skillFile,
        makeRoutingSkill(
          'Mode | When to Use | Playbook\n--- | --- | ---\n' +
            'align | Align pre-code basis | [align][a]\n' +
            baseRows.slice(1).join('\n') +
            '\n\n[a]: playbooks/align.md'
        ),
        'utf8'
      );
      assert.equal(verifyRepo(dir).ok, true);

      // Prose-only mention without link must fail
      fs.writeFileSync(
        skillFile,
        makeRoutingSkill(
          'Mode | When to Use | Playbook\n--- | --- | ---\n' +
            'align | Align pre-code basis | `playbooks/align.md`\n' +
            baseRows.slice(1).join('\n')
        ),
        'utf8'
      );
      assert.ok(verifyRepo(dir).errors.some(e => e.includes('SKILL.md must link to playbooks/align.md')));

      // Swapped target in Playbook cell must fail
      fs.writeFileSync(
        skillFile,
        makeRoutingSkill(
          'Mode | When to Use | Playbook\n--- | --- | ---\n' +
            'align | Align pre-code basis | [align](playbooks/evaluate.md)\n' +
            baseRows.slice(1).join('\n')
        ),
        'utf8'
      );
      assert.ok(verifyRepo(dir).errors.some(e => e.includes('mode "align" Playbook cell must link exclusively to playbooks/align.md')));

      // Moving valid link into description cell while pointing Playbook cell at a fragment must fail
      fs.writeFileSync(
        skillFile,
        makeRoutingSkill(
          'Mode | When to Use | Playbook\n--- | --- | ---\n' +
            'align | Align [align](playbooks/align.md) | [align](#truth-lines)\n' +
            baseRows.slice(1).join('\n')
        ),
        'utf8'
      );
      assert.ok(verifyRepo(dir).errors.some(e => e.includes('mode "align" Playbook cell must link exclusively to playbooks/align.md')));

      // Second ambiguous Mode/Playbook routing table must fail
      fs.writeFileSync(
        skillFile,
        makeRoutingSkill(
          'Mode | When to Use | Playbook\n--- | --- | ---\n' +
            baseRows.join('\n') +
            '\n\nMode | Playbook\n--- | ---\nalign | [wrong](playbooks/audit.md)'
        ),
        'utf8'
      );
      assert.ok(verifyRepo(dir).errors.some(e => e.includes('must not declare multiple Mode/Playbook routing tables')));

      // Duplicate Mode or Playbook columns inside a single routing table must fail
      fs.writeFileSync(
        skillFile,
        makeRoutingSkill(
          'Mode | Playbook | Playbook\n--- | --- | ---\n' +
            'align | [align](playbooks/align.md) | [wrong](playbooks/audit.md)\n' +
            'audit | [audit](playbooks/audit.md) | [audit](playbooks/audit.md)\n' +
            'review | [review](playbooks/review.md) | [review](playbooks/review.md)\n' +
            'evaluate | [evaluate](playbooks/evaluate.md) | [evaluate](playbooks/evaluate.md)'
        ),
        'utf8'
      );
      assert.ok(verifyRepo(dir).errors.some(e => e.includes('exactly one Mode column and one Playbook column')));

      fs.writeFileSync(
        skillFile,
        makeRoutingSkill(
          'Mode | Mode | Playbook\n--- | --- | ---\n' +
            'align | audit | [align](playbooks/align.md)\n' +
            'audit | audit | [audit](playbooks/audit.md)\n' +
            'review | review | [review](playbooks/review.md)\n' +
            'evaluate | evaluate | [evaluate](playbooks/evaluate.md)'
        ),
        'utf8'
      );
      assert.ok(verifyRepo(dir).errors.some(e => e.includes('exactly one Mode column and one Playbook column')));

      fs.writeFileSync(skillFile, `${normSkill}\nSee [ext](https://example.com).\n`, 'utf8');
      assert.ok(verifyRepo(dir).errors.some(e => e.includes('external link forbidden')));

      fs.writeFileSync(skillFile, `${normSkill}\nSee [root](../../README.md).\n`, 'utf8');
      assert.ok(verifyRepo(dir).errors.some(e => e.includes('escapes self-contained')));
      fs.writeFileSync(skillFile, origSkill, 'utf8');

      // 11. Manifests, canonical duplicate targets (including case-insensitive spelling), nested manifest validation, duplicate JSON keys, decoded privacy, root lockfile parity, and effective .gitignore
      const pluginFile = path.join(dir, '.claude-plugin/plugin.json');
      const origPlugin = fs.readFileSync(pluginFile, 'utf8');
      const badSkillEntries = ['./skills/missing', './skills/truth-lines/', 'skills/truth-lines', './skills/../skills/truth-lines', 42];
      if (fs.existsSync(path.join(dir, 'skills/TRUTH-LINES'))) {
        badSkillEntries.push('./skills/TRUTH-LINES');
      }
      for (const badSkillEntry of badSkillEntries) {
        const badPlugin = JSON.parse(origPlugin);
        badPlugin.skills.push(badSkillEntry);
        fs.writeFileSync(pluginFile, JSON.stringify(badPlugin, null, 2), 'utf8');
        assert.equal(verifyRepo(dir).ok, false, `Expected plugin.json to reject invalid or duplicate skill entry ${JSON.stringify(badSkillEntry)}`);
      }
      // Extra skill directory with SKILL.md as directory or symlink outside repo must fail closed
      const extraSkillDir = path.join(dir, 'skills/extra');
      const extraSkillMd = path.join(extraSkillDir, 'SKILL.md');
      try {
        fs.mkdirSync(extraSkillMd, { recursive: true });
        const dirPlugin = JSON.parse(origPlugin);
        dirPlugin.skills.push('./skills/extra');
        fs.writeFileSync(pluginFile, JSON.stringify(dirPlugin, null, 2), 'utf8');
        assert.ok(verifyRepo(dir).errors.some(e => e.includes('must be a regular file')));
        if (process.platform !== 'win32') {
          fs.rmSync(extraSkillMd, { recursive: true, force: true });
          const extTarget = path.join(path.dirname(dir), `ext-skill-${path.basename(dir)}.md`);
          fs.writeFileSync(extTarget, '---\nname: extra\n---\n', 'utf8');
          try {
            fs.symlinkSync(extTarget, extraSkillMd);
            assert.ok(verifyRepo(dir).errors.some(e => e.includes('must be a regular file')));
          } finally {
            fs.rmSync(extTarget, { force: true });
          }
        }
      } finally {
        fs.rmSync(extraSkillDir, { recursive: true, force: true });
        fs.writeFileSync(pluginFile, origPlugin, 'utf8');
      }
      // Duplicate JSON key hiding an escaped private path must fail closed
      fs.writeFileSync(
        pluginFile,
        origPlugin.replace('{', '{\n  "extra": "C:\\\\Users\\\\alice\\\\dev",\n  "extra": "safe",'),
        'utf8'
      );
      const rDupJson = verifyRepo(dir);
      assert.equal(rDupJson.ok, false);
      assert.ok(rDupJson.errors.some(e => e.includes('duplicate-key JSON')));
      assert.ok(rDupJson.errors.some(e => e.includes('local user path leak')));
      const leakPlugin = JSON.parse(origPlugin);
      leakPlugin.description = 'C:\\Users\\alice\\Documents';
      fs.writeFileSync(pluginFile, JSON.stringify(leakPlugin, null, 2), 'utf8');
      assert.ok(verifyRepo(dir).errors.some(e => e.includes('local user path leak')));
      fs.writeFileSync(pluginFile, origPlugin, 'utf8');

      const marketFile = path.join(dir, '.claude-plugin/marketplace.json');
      const origMarket = fs.readFileSync(marketFile, 'utf8');
      fs.writeFileSync(marketFile, 'null\n', 'utf8');
      assert.ok(verifyRepo(dir).errors.some(e => e.includes('must be a JSON object')));
      for (const badVer of ['0.1.0garbage', '01.1.0', '0.1.0-01', '0.1.0-rc..1']) {
        const badMarket = JSON.parse(origMarket);
        badMarket.plugins[0].version = badVer;
        fs.writeFileSync(marketFile, JSON.stringify(badMarket, null, 2), 'utf8');
        assert.ok(verifyRepo(dir).errors.some(e => e.includes('valid semver version')), `Expected semver failure for ${badVer}`);
      }
      const mismatchMarket = JSON.parse(origMarket);
      mismatchMarket.plugins[0].version = '9.9.9';
      fs.writeFileSync(marketFile, JSON.stringify(mismatchMarket, null, 2), 'utf8');
      assert.ok(verifyRepo(dir).errors.some(e => e.includes('Plugin version mismatch')));

      const noNameMarket = JSON.parse(origMarket);
      delete noNameMarket.name;
      fs.writeFileSync(marketFile, JSON.stringify(noNameMarket, null, 2), 'utf8');
      assert.ok(verifyRepo(dir).errors.some(e => e.includes('must declare a non-empty "name"')));

      const noOwnerMarket = JSON.parse(origMarket);
      delete noOwnerMarket.owner;
      fs.writeFileSync(marketFile, JSON.stringify(noOwnerMarket, null, 2), 'utf8');
      assert.ok(verifyRepo(dir).errors.some(e => e.includes('must declare "owner.name"')));

      const emptySourceMarket = JSON.parse(origMarket);
      emptySourceMarket.plugins[0].source = '';
      fs.writeFileSync(marketFile, JSON.stringify(emptySourceMarket, null, 2), 'utf8');
      assert.ok(verifyRepo(dir).errors.some(e => e.includes('source must be a relative "./" path')));

      // Extra marketplace entry targeting the same canonical plugin dir with a different name/version must fail
      const dupSourceMarket = JSON.parse(origMarket);
      dupSourceMarket.plugins.push({ name: 'other-plugin', version: '9.9.9', source: './.' });
      fs.writeFileSync(marketFile, JSON.stringify(dupSourceMarket, null, 2), 'utf8');
      const rDupMarket = verifyRepo(dir);
      assert.equal(rDupMarket.ok, false);
      assert.ok(rDupMarket.errors.some(e => e.includes('duplicate plugin source target')));
      assert.ok(rDupMarket.errors.some(e => e.includes('Plugin name mismatch')));

      // Primary "truth-lines" entry redirected to a nested 9.9.9 manifest AND nested manifest with duplicate/leaking JSON keys must both fail
      const nestedPlugDir = path.join(dir, 'nested-plugin/.claude-plugin');
      try {
        fs.mkdirSync(nestedPlugDir, { recursive: true });
        fs.writeFileSync(
          path.join(nestedPlugDir, 'plugin.json'),
          '{\n  "name": "truth-lines",\n  "version": "9.9.9",\n  "extra": "C:\\\\Users\\\\alice\\\\dev",\n  "extra": "safe"\n}\n',
          'utf8'
        );
        const nestedMarket = JSON.parse(origMarket);
        nestedMarket.plugins[0].source = './nested-plugin';
        nestedMarket.plugins[0].version = '9.9.9';
        fs.writeFileSync(marketFile, JSON.stringify(nestedMarket, null, 2), 'utf8');
        const rNested = verifyRepo(dir);
        assert.equal(rNested.ok, false);
        assert.ok(rNested.errors.some(e => e.includes('must target the repository root plugin')));
        assert.ok(rNested.errors.some(e => e.includes('Plugin version mismatch')));
        assert.ok(rNested.errors.some(e => e.includes('duplicate-key JSON')));
        assert.ok(rNested.errors.some(e => e.includes('local user path leak')));
      } finally {
        fs.rmSync(path.join(dir, 'nested-plugin'), { recursive: true, force: true });
      }
      // Symlinked .claude-plugin directory escaping repo root (root or nested marketplace source) must fail closed
      if (process.platform !== 'win32') {
        const extMetaDir = makeTempDir('tl-ext-meta-');
        try {
          fs.writeFileSync(
            path.join(extMetaDir, 'plugin.json'),
            JSON.stringify({ name: 'extra-plugin', version: '0.1.0', skills: ['./skills/truth-lines'] }, null, 2),
            'utf8'
          );
          const nestedEscDir = path.join(dir, 'nested-esc');
          fs.mkdirSync(nestedEscDir, { recursive: true });
          fs.symlinkSync(extMetaDir, path.join(nestedEscDir, '.claude-plugin'));
          const escMarket = JSON.parse(origMarket);
          escMarket.plugins.push({ name: 'extra-plugin', version: '0.1.0', source: './nested-esc' });
          fs.writeFileSync(marketFile, JSON.stringify(escMarket, null, 2), 'utf8');
          assert.ok(verifyRepo(dir).errors.some(e => e.includes('does not resolve to a contained plugin.json')));
          fs.rmSync(nestedEscDir, { recursive: true, force: true });
          fs.writeFileSync(marketFile, origMarket, 'utf8');

          // Also verify root .claude-plugin symlinked outside repo fails closed
          fs.copyFileSync(marketFile, path.join(extMetaDir, 'marketplace.json'));
          fs.writeFileSync(path.join(extMetaDir, 'plugin.json'), origPlugin, 'utf8');
          const rootPluginDir = path.join(dir, '.claude-plugin');
          fs.rmSync(rootPluginDir, { recursive: true, force: true });
          fs.symlinkSync(extMetaDir, rootPluginDir);
          assert.ok(verifyRepo(dir).errors.some(e => e.includes('must be a contained non-symlink regular file')));
          fs.unlinkSync(rootPluginDir);
          fs.cpSync(path.join(REPO_ROOT, '.claude-plugin'), rootPluginDir, { recursive: true });
        } finally {
          fs.rmSync(extMetaDir, { recursive: true, force: true });
        }
      }
      fs.writeFileSync(marketFile, origMarket, 'utf8');

      const pkgFile = path.join(dir, 'package.json');
      const origPkg = fs.readFileSync(pkgFile, 'utf8');
      for (const depField of ['dependencies', 'optionalDependencies', 'peerDependencies', 'bundleDependencies', 'bundledDependencies']) {
        const badPkg = JSON.parse(origPkg);
        badPkg[depField] = depField.startsWith('bundle') ? ['lodash'] : { lodash: '^4.17.21' };
        fs.writeFileSync(pkgFile, JSON.stringify(badPkg, null, 2), 'utf8');
        assert.ok(verifyRepo(dir).errors.some(e => e.includes(`must not declare runtime "${depField}"`)));
      }
      fs.writeFileSync(pkgFile, origPkg, 'utf8');

      const lockFile = path.join(dir, 'package-lock.json');
      const origLock = fs.readFileSync(lockFile, 'utf8');
      fs.writeFileSync(lockFile, '{}\n', 'utf8');
      assert.ok(verifyRepo(dir).errors.some(e => e.includes('packages[""] root entry')));
      const nonDevLock = JSON.parse(origLock);
      nonDevLock.packages['node_modules/fake-runtime'] = { version: '1.0.0' };
      fs.writeFileSync(lockFile, JSON.stringify(nonDevLock, null, 2), 'utf8');
      assert.ok(verifyRepo(dir).errors.some(e => e.includes('non-dev or malformed package entry forbidden')));
      const specMismatchLock = JSON.parse(origLock);
      specMismatchLock.packages[''].devDependencies.yaml = '0.0.0';
      fs.writeFileSync(lockFile, JSON.stringify(specMismatchLock, null, 2), 'utf8');
      assert.ok(verifyRepo(dir).errors.some(e => e.includes('devDependency spec mismatch for "yaml"')));
      const missingDirectLock = JSON.parse(origLock);
      delete missingDirectLock.packages['node_modules/yaml'];
      fs.writeFileSync(lockFile, JSON.stringify(missingDirectLock, null, 2), 'utf8');
      assert.ok(verifyRepo(dir).errors.some(e => e.includes('missing valid dev entry for declared dependency "node_modules/yaml"')));
      const bundledLock = JSON.parse(origLock);
      bundledLock.packages[''].bundleDependencies = ['lodash'];
      fs.writeFileSync(lockFile, JSON.stringify(bundledLock, null, 2), 'utf8');
      assert.ok(verifyRepo(dir).errors.some(e => e.includes('must not declare runtime "bundleDependencies"')));
      const rangeMismatchLock = JSON.parse(origLock);
      rangeMismatchLock.packages['node_modules/yaml'].version = '1.0.0';
      fs.writeFileSync(lockFile, JSON.stringify(rangeMismatchLock, null, 2), 'utf8');
      assert.ok(verifyRepo(dir).errors.some(e => e.includes('does not satisfy declared range')));
      fs.writeFileSync(
        lockFile,
        origLock.replace('{', '{\n  "extra": "C:\\\\Users\\\\alice\\\\dev",\n  "extra": "safe",'),
        'utf8'
      );
      const rDupLock = verifyRepo(dir);
      assert.equal(rDupLock.ok, false);
      assert.ok(rDupLock.errors.some(e => e.includes('duplicate-key JSON')));
      assert.ok(rDupLock.errors.some(e => e.includes('local user path leak')));
      fs.writeFileSync(lockFile, origLock, 'utf8');

      const giFile = path.join(dir, '.gitignore');
      const origGi = fs.readFileSync(giFile, 'utf8');
      for (const [badGi, expectedErr] of [
        ['# empty\n', 'must effectively ignore'],
        ['node_modules/\n!node_modules/\n', 'must effectively ignore'],
        ['node_modules/**/*.js\n', 'must effectively ignore'],
        ['node_modules/\n.ofidd/\n', 'must not ignore tracked .ofidd/'],
        ['node_modules/\n.ofidd/*\n', 'must not ignore tracked .ofidd/'],
        ['node_modules/\n.ofidd/.gitignore\n', 'must not ignore tracked .ofidd/'],
        ['node_modules/\n.trust-gates/\n', 'must not ignore tracked .trust-gates/'],
        ['node_modules/\n.trust-gates/.gitignore\n', 'must not ignore tracked .trust-gates/'],
      ]) {
        fs.writeFileSync(giFile, badGi, 'utf8');
        assert.ok(verifyRepo(dir).errors.some(e => e.includes(expectedErr)), `Expected ${expectedErr} for .gitignore: ${JSON.stringify(badGi)}`);
      }
      // Root-anchored /.ofidd/ must still be caught when invoked from a subdirectory with polluted Git env vars
      fs.writeFileSync(giFile, '/node_modules/\n/.ofidd/\n', 'utf8');
      const subRun = spawnSync(process.execPath, [HYGIENE_CLI, '..'], {
        cwd: path.join(dir, 'skills'),
        encoding: 'utf8',
        env: sanitizedGitEnv({
          GIT_DIR: '/nonexistent-git-dir',
          GIT_WORK_TREE: path.join(dir, 'skills'),
          GIT_LITERAL_PATHSPECS: '1',
        }),
      });
      assert.notEqual(subRun.status, 0);
      assert.ok(subRun.stderr.includes('must not ignore tracked .ofidd/'));
      // Machine-local .git/info/exclude AND poisoned GIT_TEMPLATE_DIR must NOT mask a missing node_modules/ rule
      initGitRepo(dir);
      fs.mkdirSync(path.join(dir, '.git/info'), { recursive: true });
      fs.writeFileSync(path.join(dir, '.git/info/exclude'), 'node_modules/\n', 'utf8');
      fs.writeFileSync(giFile, '# empty\n', 'utf8');
      assert.ok(verifyRepo(dir).errors.some(e => e.includes('must effectively ignore')));

      const poisonedTpl = makeTempDir('tl-git-tpl-');
      try {
        fs.mkdirSync(path.join(poisonedTpl, 'info'), { recursive: true });
        fs.writeFileSync(path.join(poisonedTpl, 'info/exclude'), 'node_modules/\n', 'utf8');
        const tplRun = spawnSync(process.execPath, [HYGIENE_CLI, dir], {
          encoding: 'utf8',
          env: sanitizedGitEnv({ GIT_TEMPLATE_DIR: poisonedTpl }),
        });
        assert.notEqual(tplRun.status, 0);
        assert.ok(tplRun.stderr.includes('must effectively ignore'));
      } finally {
        fs.rmSync(poisonedTpl, { recursive: true, force: true });
      }
      fs.writeFileSync(giFile, origGi, 'utf8');
      const cleanEnvRun = spawnSync(process.execPath, [HYGIENE_CLI, REPO_ROOT], {
        encoding: 'utf8',
        env: sanitizedGitEnv({
          GIT_WORK_TREE: path.join(REPO_ROOT, 'tests'),
          GIT_LITERAL_PATHSPECS: '1',
        }),
      });
      assert.equal(cleanEnvRun.status, 0, cleanEnvRun.stderr);

      // 12. truth-lines.gitignore template whitespace semantics, effective ignore coverage, and expanded neutrality rules (W03 + W04)
      {
        const tplGiW03 = path.join(dir, 'skills/truth-lines/assets/templates/truth-lines.gitignore');
        const origTplGiW03 = fs.readFileSync(tplGiW03, 'utf8');
        // Leading spaces before prep/ must fail (significant in Git patterns)
        fs.writeFileSync(tplGiW03, '*.local.*\n  prep/\nruntime/\n', 'utf8');
        assert.equal(verifyRepo(dir).ok, false);
        // Overbroad wildcard '*' ignoring persistent .gitignore / rules.md must fail effective check
        fs.writeFileSync(tplGiW03, '*.local.*\nprep/\nruntime/\n*\n', 'utf8');
        assert.ok(verifyRepo(dir).errors.some(e => e.includes('must not ignore persistent file')));
        // Vendor mention in truth-lines.gitignore comment must fail neutrality
        fs.writeFileSync(tplGiW03, `# Managed by Claude\n${origTplGiW03}`, 'utf8');
        assert.ok(verifyRepo(dir).errors.some(e => e.includes('violates tool/host neutrality')));
        fs.writeFileSync(tplGiW03, origTplGiW03, 'utf8');

        // Neutrality in references/: plain upward layer refs and .gitignore/.gitattributes must fail; HTTP HEAD must pass while VCS HEAD fails
        const refBasis = path.join(dir, 'skills/truth-lines/references/basis-practice.md');
        const origRefBasis = fs.readFileSync(refBasis, 'utf8');
        fs.writeFileSync(refBasis, `${origRefBasis}\nSee harness/workspace-state.md and playbooks/align.md.\n`, 'utf8');
        assert.ok(verifyRepo(dir).errors.some(e => e.includes('violates tool/host neutrality')));
        fs.writeFileSync(refBasis, `${origRefBasis}\nUpdate .gitignore and .gitattributes carefully.\n`, 'utf8');
        assert.ok(verifyRepo(dir).errors.some(e => e.includes('violates tool/host neutrality')));
        fs.writeFileSync(refBasis, `${origRefBasis}\nCompare changes against HEAD before shipping.\n`, 'utf8');
        assert.ok(verifyRepo(dir).errors.some(e => e.includes('violates tool/host neutrality')));
        fs.writeFileSync(refBasis, `${origRefBasis}\nCompare changes against \`HEAD\` before shipping.\n`, 'utf8');
        assert.ok(verifyRepo(dir).errors.some(e => e.includes('violates tool/host neutrality')));
        fs.writeFileSync(refBasis, `${origRefBasis}\nResolve unborn HEAD references cleanly.\n`, 'utf8');
        assert.ok(verifyRepo(dir).errors.some(e => e.includes('violates tool/host neutrality')));
        fs.writeFileSync(
          refBasis,
          `${origRefBasis}\nUse an HTTP \`HEAD\` request, \`GET\` or \`HEAD\`, HEAD / OPTIONS, and HTTP HEAD probes.\n`,
          'utf8'
        );
        assert.equal(verifyRepo(dir).ok, true, verifyRepo(dir).errors.join('; '));
        fs.writeFileSync(refBasis, origRefBasis, 'utf8');
      }

      // 13. .trust-gates/ v2 config schema, pin parity, dual-config guard, and .trust-gates/.gitignore checks
      {
        const tgCfgPath = path.join(dir, '.trust-gates/config.json');
        const tgGiPath = path.join(dir, '.trust-gates/.gitignore');
        const pkgPath = path.join(dir, 'package.json');
        const wfPath = path.join(dir, '.github/workflows/verify.yml');
        const legacyTgPath = path.join(dir, 'trust-gates.json');
        const origTgCfgRaw = fs.readFileSync(tgCfgPath, 'utf8');
        const origTgCfg = JSON.parse(origTgCfgRaw);
        const origTgGiRaw = fs.readFileSync(tgGiPath, 'utf8');
        const origPkgRaw = fs.readFileSync(pkgPath, 'utf8');
        const origPkg = JSON.parse(origPkgRaw);
        const origWfRaw = fs.readFileSync(wfPath, 'utf8');

        // Positive variants: omitted receiptPath, null receiptPath, valid rulesFile, allowSkipped, SemVer & SHA-256 refs (with synced pins)
        for (const [mutator, pinRef] of [
          [c => { delete c.receiptPath; }, origTgCfg.ref],
          [c => { c.receiptPath = null; }, origTgCfg.ref],
          [c => { c.rulesFile = '.trust-gates/rules.md'; c.gates[0].allowSkipped = false; }, origTgCfg.ref],
          [
            c => {
              c.ref = 'v0.2.0';
              c.$schema = 'https://raw.githubusercontent.com/CNJ-Devs/trust-gates/v0.2.0/skills/trust-gates/assets/templates/trust-gates.schema.json';
            },
            'v0.2.0',
          ],
          [
            c => {
              const sha256 = 'a'.repeat(64);
              c.ref = sha256;
              c.$schema = `https://raw.githubusercontent.com/CNJ-Devs/trust-gates/${sha256}/skills/trust-gates/assets/templates/trust-gates.schema.json`;
            },
            'a'.repeat(64),
          ],
        ]) {
          const c = structuredClone(origTgCfg);
          mutator(c);
          fs.writeFileSync(tgCfgPath, `${JSON.stringify(c, null, 2)}\n`, 'utf8');
          const p = structuredClone(origPkg);
          p.scripts.verify = p.scripts.verify.replace(origTgCfg.ref, pinRef);
          fs.writeFileSync(pkgPath, `${JSON.stringify(p, null, 2)}\n`, 'utf8');
          fs.writeFileSync(wfPath, origWfRaw.replaceAll(origTgCfg.ref, pinRef), 'utf8');
          const r = verifyRepo(dir);
          assert.equal(r.ok, true, `Expected valid v2 config (${pinRef}): ${r.errors.join('; ')}`);
        }
        fs.writeFileSync(tgCfgPath, origTgCfgRaw, 'utf8');
        fs.writeFileSync(pkgPath, origPkgRaw, 'utf8');
        fs.writeFileSync(wfPath, origWfRaw, 'utf8');

        // Negative v2 schema & gate cases
        for (const [mutator, expectedErr] of [
          [c => { c.version = 1; }, 'must conform to Trust Gates v2 config schema'],
          [c => { c.extra = true; }, 'contains unknown key "extra"'],
          [c => { c.$schema = 'https://example.com/bad schema.json'; }, 'must conform to Trust Gates v2 config schema'],
          [c => { c.ref = 'main'; }, 'must conform to Trust Gates v2 config schema'],
          [c => { c.ref = 'v1.0.0-rc.lock'; }, 'must conform to Trust Gates v2 config schema'],
          [c => { delete c.ref; }, 'must conform to Trust Gates v2 config schema'],
          [c => { c.receiptPath = ''; }, 'must conform to Trust Gates v2 config schema'],
          [c => { c.receiptPath = ' .trust-gates/runtime/receipt.json'; }, 'must conform to Trust Gates v2 config schema'],
          [c => { c.receiptPath = '.trust-gates/runtime/'; }, 'must conform to Trust Gates v2 config schema'],
          [c => { c.receiptPath = '.trust-gates/runtime/..'; }, 'must conform to Trust Gates v2 config schema'],
          [c => { c.receiptPath = '~'; }, 'must conform to Trust Gates v2 config schema'],
          [c => { c.receiptPath = '~/'; }, 'must conform to Trust Gates v2 config schema'],
          [c => { c.receiptPath = 'a\nb.json'; }, 'must conform to Trust Gates v2 config schema'],
          [c => { c.rulesFile = '../escape.md'; }, 'must conform to Trust Gates v2 config schema'],
          [c => { c.rulesFile = '.git/rules.md'; }, 'must conform to Trust Gates v2 config schema'],
          [c => { c.rulesFile = '.trust-gates/rules.txt'; }, 'must conform to Trust Gates v2 config schema'],
          [c => { c.rulesFile = '.md'; }, 'must conform to Trust Gates v2 config schema'],
          [c => { c.gates = []; }, 'must declare at least one gate'],
          [c => { c.gates[0].extra = 1; }, 'contains malformed gate entry'],
          [c => { c.gates[0][''] = 1; }, 'contains malformed gate entry'],
          [c => { c.gates[0].id = 'bad\0id'; }, 'contains malformed gate entry'],
          [c => { c.gates[0].budgetMs = 0; }, 'contains malformed gate entry'],
          [c => { c.gates[0].budgetMs = 1.5; }, 'contains malformed gate entry'],
          [c => { c.gates[0].allowSkipped = 'yes'; }, 'contains malformed gate entry'],
          [c => { c.gates[1].id = c.gates[0].id; }, 'contains duplicate gate id'],
          [
            c => {
              c.$schema =
                'https://raw.githubusercontent.com/CNJ-Devs/trust-gates/0000000000000000000000000000000000000000/skills/trust-gates/assets/templates/trust-gates.schema.json';
            },
            '$schema ref',
          ],
        ]) {
          const c = structuredClone(origTgCfg);
          mutator(c);
          fs.writeFileSync(tgCfgPath, `${JSON.stringify(c, null, 2)}\n`, 'utf8');
          const r = verifyRepo(dir);
          assert.ok(r.errors.some(e => e.includes(expectedErr)), `Expected ${expectedErr}, got: ${r.errors.join('; ')}`);
        }
        fs.writeFileSync(tgCfgPath, origTgCfgRaw, 'utf8');

        // Runner invocation & pin parity in package.json & .github/workflows/verify.yml (structural YAML mutations; CRLF/name/case-independent)
        // Lowercase owner/repo with matching case-sensitive ref + shell override precedence (safe higher-precedence shell overrides unsafe lower default)
        {
          const lowerPkg = structuredClone(origPkg);
          lowerPkg.scripts.verify = `npx --yes --package=https://github.com/cnj-devs/trust-gates/archive/${origTgCfg.ref}.tar.gz -- trust-gates-run --repo .`;
          fs.writeFileSync(pkgPath, `${JSON.stringify(lowerPkg, null, 2)}\n`, 'utf8');
          const lowerWf = YAML.parse(origWfRaw);
          const runnerStep = lowerWf.jobs.verify.steps.find(s => typeof s?.run === 'string' && /trust-gates-run/.test(s.run));
          assert.ok(runnerStep, 'Expected trust-gates-run step in verify.yml');
          runnerStep.run = `npx --yes --package=https://github.com/cnj-devs/trust-gates/archive/${origTgCfg.ref}.tar.gz -- trust-gates-run --repo .`;
          // Step shell overrides unsafe job & workflow defaults
          lowerWf.defaults = { run: { shell: 'bash -n {0}' } };
          lowerWf.jobs.verify.defaults = { run: { shell: 'bash -n {0}' } };
          runnerStep.shell = 'bash';
          fs.writeFileSync(wfPath, YAML.stringify(lowerWf), 'utf8');
          assert.equal(verifyRepo(dir).ok, true, verifyRepo(dir).errors.join('; '));
          // Job default shell overrides unsafe workflow default when step shell is unset
          delete runnerStep.shell;
          lowerWf.jobs.verify.defaults = { run: { shell: 'bash' } };
          fs.writeFileSync(wfPath, YAML.stringify(lowerWf), 'utf8');
          assert.equal(verifyRepo(dir).ok, true, verifyRepo(dir).errors.join('; '));
          fs.writeFileSync(pkgPath, origPkgRaw, 'utf8');
          fs.writeFileSync(wfPath, origWfRaw, 'utf8');
        }

        for (const [badVerify, expectedErr] of [
          [
            'npx --yes --package=https://github.com/CNJ-Devs/trust-gates/archive/0000000000000000000000000000000000000000.tar.gz -- trust-gates-run --repo .',
            'package.json scripts.verify trust-gates ref',
          ],
          [
            'npx --yes --package=https://github.com/cnj-devs/trust-gates/archive/0000000000000000000000000000000000000000.tar.gz -- trust-gates-run --repo .',
            'package.json scripts.verify trust-gates ref',
          ],
          [
            `npx --yes --package=github:CNJ-Devs/trust-gates#${origTgCfg.ref} -- trust-gates-run --repo .`,
            'package.json scripts.verify must invoke pinned trust-gates-run',
          ],
          [
            `npx --yes --package=https://github.com/CNJ-Devs/trust-gates/archive/${origTgCfg.ref} -- trust-gates-run --repo .`,
            'package.json scripts.verify must invoke pinned trust-gates-run',
          ],
          [
            `npx --yes --package=https://github.com/OtherOrg/trust-gates/archive/${origTgCfg.ref}.tar.gz -- trust-gates-run --repo .`,
            'package.json scripts.verify must invoke pinned trust-gates-run',
          ],
          [
            `npx --yes --package=https://github.com/CNJ-Devs/trust-gates/archive/${origTgCfg.ref}.tar.gz -- trust-gates-check --repo .`,
            'package.json scripts.verify must invoke pinned trust-gates-run',
          ],
          [undefined, 'package.json scripts.verify must invoke pinned trust-gates-run'],
        ]) {
          const p = structuredClone(origPkg);
          if (badVerify === undefined) delete p.scripts.verify;
          else p.scripts.verify = badVerify;
          fs.writeFileSync(pkgPath, `${JSON.stringify(p, null, 2)}\n`, 'utf8');
          assert.ok(verifyRepo(dir).errors.some(e => e.includes(expectedErr)), `Expected ${expectedErr} for scripts.verify=${badVerify}`);
        }
        fs.writeFileSync(pkgPath, origPkgRaw, 'utf8');

        const parsedOrigWf = YAML.parse(origWfRaw);
        const runnerStepIdx = parsedOrigWf.jobs.verify.steps.findIndex(
          s => typeof s?.run === 'string' && /trust-gates-run/.test(s.run)
        );
        assert.ok(runnerStepIdx >= 0, 'Expected trust-gates-run step in verify.yml');
        for (const [mutateWf, expectedErr] of [
          [
            wf => {
              wf.jobs.verify.steps[runnerStepIdx].run =
                'npx --yes --package=https://github.com/CNJ-Devs/trust-gates/archive/0000000000000000000000000000000000000000.tar.gz -- trust-gates-run --repo .';
            },
            '.github/workflows/verify.yml trust-gates ref',
          ],
          [
            wf => {
              wf.jobs.verify.steps[runnerStepIdx].run =
                'npx --yes --package=https://github.com/CNJ-Devs/trust-gates/archive/.tar.gz -- trust-gates-run --repo .';
            },
            'must use canonical pinned archive tarball trust-gates-run',
          ],
          [
            wf => {
              wf.jobs.verify.steps[runnerStepIdx].run =
                `npx --yes --package=github:CNJ-Devs/trust-gates#${origTgCfg.ref} -- trust-gates-run --repo .`;
            },
            'must use canonical pinned archive tarball trust-gates-run',
          ],
          [
            wf => {
              wf.jobs.verify.steps.push({
                name: 'Extra drifted legacy step',
                run: 'npx --yes --package=github:CNJ-Devs/trust-gates#v0.1.0 -- trust-gates-run --repo .',
              });
            },
            'must use canonical pinned archive tarball trust-gates-run',
          ],
          [
            wf => {
              wf.jobs.verify.steps.push({
                name: 'Extra legacy .git step',
                run: 'npx --yes --package=github:CNJ-Devs/trust-gates.git#main -- trust-gates-run --repo .',
              });
            },
            'must use canonical pinned archive tarball trust-gates-run',
          ],
          [
            wf => {
              wf.jobs.extra = {
                'runs-on': 'ubuntu-latest',
                steps: [
                  {
                    run: 'npx --yes --package=github:CNJ-Devs/trust-gates.git#main -- trust-gates-run --repo .',
                  },
                ],
              };
            },
            'must use canonical pinned archive tarball trust-gates-run',
          ],
          [
            wf => {
              wf.jobs.verify.steps[runnerStepIdx].run =
                `npx --yes --package=https://github.com/CNJ-Devs/trust-gates/archive/${origTgCfg.ref}.tar.gz -- trust-gates-check --repo .`;
            },
            'must use canonical pinned archive tarball trust-gates-run',
          ],
          [
            wf => {
              wf.jobs.verify.steps[runnerStepIdx].run = 'node scripts/verify-hygiene.mjs';
            },
            '.github/workflows/verify.yml jobs.verify must include an unconditional pinned trust-gates-run',
          ],
          [
            wf => {
              wf.jobs.verify.steps[runnerStepIdx].if = 'false';
            },
            '.github/workflows/verify.yml jobs.verify must include an unconditional pinned trust-gates-run',
          ],
          [
            wf => {
              wf.jobs.verify.steps[runnerStepIdx]['continue-on-error'] = true;
            },
            '.github/workflows/verify.yml jobs.verify must include an unconditional pinned trust-gates-run',
          ],
          [
            wf => {
              wf.jobs.verify.if = 'false';
            },
            '.github/workflows/verify.yml jobs.verify must include an unconditional pinned trust-gates-run',
          ],
          [
            wf => {
              wf.jobs.verify['continue-on-error'] = true;
            },
            '.github/workflows/verify.yml jobs.verify must include an unconditional pinned trust-gates-run',
          ],
          [
            wf => {
              wf.jobs.verify.steps[runnerStepIdx].shell = 'bash -n {0}';
            },
            '.github/workflows/verify.yml jobs.verify must include an unconditional pinned trust-gates-run',
          ],
          [
            wf => {
              delete wf.jobs.verify.steps[runnerStepIdx].shell;
              wf.jobs.verify.defaults = { run: { shell: 'bash -n {0}' } };
            },
            '.github/workflows/verify.yml jobs.verify must include an unconditional pinned trust-gates-run',
          ],
          [
            wf => {
              delete wf.jobs.verify.steps[runnerStepIdx].shell;
              if (wf.jobs.verify.defaults?.run) delete wf.jobs.verify.defaults.run.shell;
              wf.defaults = { run: { shell: 'bash -n {0}' } };
            },
            '.github/workflows/verify.yml jobs.verify must include an unconditional pinned trust-gates-run',
          ],
        ]) {
          const wf = structuredClone(parsedOrigWf);
          mutateWf(wf);
          fs.writeFileSync(wfPath, YAML.stringify(wf), 'utf8');
          assert.ok(verifyRepo(dir).errors.some(e => e.includes(expectedErr)), `Expected ${expectedErr}`);
        }
        // Comment-only pinned command in YAML must not satisfy the runner check
        {
          const wfNoRunner = structuredClone(parsedOrigWf);
          wfNoRunner.jobs.verify.steps[runnerStepIdx].run = 'node scripts/verify-hygiene.mjs';
          const commentedWf = `${YAML.stringify(wfNoRunner)}# run: npx --yes --package=https://github.com/CNJ-Devs/trust-gates/archive/${origTgCfg.ref}.tar.gz -- trust-gates-run --repo .\n`;
          fs.writeFileSync(wfPath, commentedWf, 'utf8');
          assert.ok(
            verifyRepo(dir).errors.some(e =>
              e.includes('.github/workflows/verify.yml jobs.verify must include an unconditional pinned trust-gates-run')
            )
          );
        }
        fs.writeFileSync(wfPath, origWfRaw, 'utf8');

        // Legacy dual-config guard: regular file AND dangling symlink must fail closed
        fs.writeFileSync(legacyTgPath, '{"version":1}\n', 'utf8');
        assert.ok(verifyRepo(dir).errors.some(e => e.includes('Legacy root trust-gates.json must not coexist')));
        fs.unlinkSync(legacyTgPath);
        if (process.platform !== 'win32') {
          fs.symlinkSync('nonexistent-legacy-target.json', legacyTgPath);
          assert.ok(verifyRepo(dir).errors.some(e => e.includes('Legacy root trust-gates.json must not coexist')));
          fs.unlinkSync(legacyTgPath);
        }

        // .trust-gates/.gitignore existence, non-symlink regularity, required entries, weakening negations, whitespace parity, effective ignore, and overbroad wildcard
        fs.unlinkSync(tgGiPath);
        const rMissingTgGi = verifyRepo(dir);
        assert.ok(rMissingTgGi.errors.some(e => e.includes('Missing or unsafe required file: .trust-gates/.gitignore')));
        assert.ok(rMissingTgGi.errors.some(e => e.includes('.trust-gates/.gitignore must effectively ignore')));

        if (process.platform !== 'win32') {
          fs.symlinkSync('../.gitignore', tgGiPath);
          assert.ok(verifyRepo(dir).errors.some(e => e.includes('Missing or unsafe required file: .trust-gates/.gitignore')));
          fs.unlinkSync(tgGiPath);
        }

        // Non-weakening negation (!config.json) matches upstream runner and must remain valid
        fs.writeFileSync(tgGiPath, '*.local.*\nruntime/\n!config.json\n', 'utf8');
        assert.equal(verifyRepo(dir).ok, true, verifyRepo(dir).errors.join('; '));

        for (const [badTgGi, expectedErr] of [
          ['*.local.*\n', 'missing or weakening negated entries'],
          ['runtime/\n', 'missing or weakening negated entries'],
          ['*.local.*\nruntime/ \n', 'missing or weakening negated entries'],
          ['*.local.*\nruntime/\n!runtime/\n', 'missing or weakening negated entries'],
          ['*.local.*\nruntime/\n !runtime/\n', 'missing or weakening negated entries'],
          ['*.local.*\nruntime/\n!*.local.*\n', 'missing or weakening negated entries'],
          ['\uFEFF*.local.*\nruntime/\n', 'UTF-8 BOM'],
          ['*.local.*\nruntime/\n*\n', 'must not ignore tracked .trust-gates/'],
        ]) {
          fs.writeFileSync(tgGiPath, badTgGi, 'utf8');
          const r = verifyRepo(dir);
          assert.ok(r.errors.some(e => e.includes(expectedErr)), `Expected ${expectedErr} for .trust-gates/.gitignore: ${JSON.stringify(badTgGi)}`);
        }
        fs.writeFileSync(tgGiPath, origTgGiRaw, 'utf8');
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('installed OFIDD rollback-check.mjs', () => {
  it('enforces rollback-required rules for scripts and plugin manifests while allowing normal docs', () => {
    const benign = checkRollback({ files: ['README.md', 'skills/truth-lines/SKILL.md'] });
    assert.equal(benign.required, false);
    assert.deepEqual(benign.reasons, []);

    const scriptHit = checkRollback({ files: ['skills/truth-lines/scripts/snapshot-hash.mjs'] });
    assert.equal(scriptHit.required, true);
    assert.ok(Array.isArray(scriptHit.reasons) && scriptHit.reasons.length >= 1);
    assert.ok(scriptHit.reasons.every(r => typeof r === 'string' && r.trim().length > 0));

    const resolveHit = checkRollback({ files: ['skills/truth-lines/scripts/resolve-state.mjs'] });
    assert.equal(resolveHit.required, true);

    const manifestHit = checkRollback({ files: ['.claude-plugin/plugin.json'] });
    assert.equal(manifestHit.required, true);
    assert.ok(manifestHit.reasons.length >= 1);
  });
});

function pickPersistentTestBase() {
  // Choose a writable non-volatile base dir (not under /tmp or /var/tmp) so volatile-dir rejection
  // stays strictly enforced in production code without any backdoor bypass env var.
  const candidates = [];
  if (typeof process.env.RUNNER_TEMP === 'string' && process.env.RUNNER_TEMP.trim()) {
    candidates.push(process.env.RUNNER_TEMP.trim());
  }
  if (process.platform === 'darwin') {
    candidates.push(os.tmpdir());
  }
  candidates.push(os.homedir());
  for (const cand of candidates) {
    if (!fs.existsSync(cand)) continue;
    const real = fs.realpathSync.native(cand);
    const lower = real.toLowerCase();
    if (
      lower === '/tmp' ||
      lower.startsWith('/tmp/') ||
      lower === '/private/tmp' ||
      lower.startsWith('/private/tmp/') ||
      lower === '/var/tmp' ||
      lower.startsWith('/var/tmp/') ||
      lower === '/private/var/tmp' ||
      lower.startsWith('/private/var/tmp/')
    ) {
      continue;
    }
    if (hasAncestorEntry(real, '.git')) continue;
    try {
      const probe = fs.mkdtempSync(path.join(real, '.tl-persist-probe-'));
      fs.rmSync(probe, { recursive: true, force: true });
      return real;
    } catch {
      // try next candidate
    }
  }
  throw new Error('Unable to find a writable non-volatile directory outside /tmp and any Git repo');
}

describe('resolve-state.mjs (unified <state-root>, external zero-footprint, rules.md fail-closed)', () => {
  const PERSIST_BASE = pickPersistentTestBase();
  const FAKE_VOL_TMP = path.join('/tmp', `tl-vol-marker-${process.pid}`);
  const persistDirs = [];

  function makePersistDir(prefix) {
    const dir = fs.mkdtempSync(path.join(PERSIST_BASE, prefix));
    persistDirs.push(dir);
    return dir;
  }

  function makeNonVolEnv(extra = {}) {
    return sanitizedGitEnv({
      TMPDIR: FAKE_VOL_TMP,
      TEMP: FAKE_VOL_TMP,
      TMP: FAKE_VOL_TMP,
      ...extra,
    });
  }

  after(() => {
    for (const d of persistDirs) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  });

  it('normalizes repoId, repoKey, and worktreeKey identically to OFIDD/Trust-Gates across remote formats', () => {
    assert.equal(normalizeRepoId('https://github.com/CNJ-Devs/truth-lines.git'), 'github.com/cnj-devs/truth-lines');
    assert.equal(normalizeRepoId('git@github.com:CNJ-Devs/truth-lines.git'), 'github.com/cnj-devs/truth-lines');
    assert.equal(normalizeRepoId('ssh://git@github.com:22/CNJ-Devs/truth-lines'), 'github.com/cnj-devs/truth-lines');
    assert.equal(
      normalizeRepoId('https://user:token@git.example.com:8443/Org/Sub/Repo.git'),
      'git.example.com:8443/org/sub/repo'
    );
    assert.equal(normalizeRepoId('file:///var/repos/demo'), 'local:/var/repos/demo');
    assert.equal(normalizeRepoId('local:/var/repos/demo'), 'local:/var/repos/demo');
    assert.equal(normalizeRepoId('https://github.com/org/../evil.git'), null);
    assert.equal(normalizeRepoId('local:/var/repos/../evil'), null);

    // Independent SHA-256 + exact OFIDD parity vectors (W02)
    const repoIdVec = 'github.com/cnj-devs/truth-lines';
    const expectedRepoDigest = crypto.createHash('sha256').update(repoIdVec, 'utf8').digest('hex').slice(0, 12);
    const k1 = deriveRepoKey(repoIdVec);
    assert.equal(k1, `github-com-cnj-devs-truth-lines-${expectedRepoDigest}`);
    assert.equal(k1, 'github-com-cnj-devs-truth-lines-c91c2e914c78');

    const wtPathVec = '/work/wt-feature-a';
    const expectedWtDigest = crypto.createHash('sha256').update(wtPathVec, 'utf8').digest('hex').slice(0, 12);
    const wtKey = deriveWorktreeKey(wtPathVec);
    assert.equal(wtKey, `wt-feature-a-${expectedWtDigest}`);

    const extPrimary = resolveExternalPaths({
      repoId: 'github.com/cnj-devs/truth-lines',
      worktreePath: '/work/main',
      isLinkedWorktree: false,
      env: { TRUTH_LINES_HOME: '/opt/tl-home' },
    });
    assert.equal(extPrimary.source, 'env_truth_lines_home');
    assert.equal(extPrimary.externalDir, path.resolve('/opt/tl-home/projects', k1));
    assert.equal(extPrimary.prepDir, path.join(extPrimary.externalDir, 'prep'));
    assert.equal(extPrimary.runtimeDir, path.join(extPrimary.externalDir, 'runtime'));

    const extLinked = resolveExternalPaths({
      repoId: 'github.com/cnj-devs/truth-lines',
      worktreePath: '/work/wt-feature-a',
      isLinkedWorktree: true,
      env: { XDG_CONFIG_HOME: '/opt/xdg' },
    });
    assert.equal(extLinked.source, 'env_xdg');
    assert.equal(extLinked.externalDir, path.resolve('/opt/xdg/truth-lines/projects', k1));
    assert.equal(extLinked.prepDir, path.join(extLinked.externalDir, 'worktrees', wtKey, 'prep'));
    assert.equal(extLinked.runtimeDir, path.join(extLinked.externalDir, 'worktrees', wtKey, 'runtime'));

    // Explicit byte-for-byte parity vectors with OFIDD inspect-setup.mjs (normalizeRepoId / deriveRepoKey / deriveWorktreeKey)
    const ofiddParityVectors = [
      ['https://github.com/CNJ-Devs/truth-lines.git', 'github.com/cnj-devs/truth-lines', 'github-com-cnj-devs-truth-lines-c91c2e914c78'],
      ['git@github.com:CNJ-Devs/ofidd.git', 'github.com/cnj-devs/ofidd', 'github-com-cnj-devs-ofidd-76e6524422e4'],
      ['https://user:token@git.example.com:8443/Org/Sub/Repo.git', 'git.example.com:8443/org/sub/repo', 'git-example-com-8443-org-sub-repo-b71f8e11f2c3'],
      ['file:///var/repos/demo', 'local:/var/repos/demo', 'demo-18947edbc075'],
    ];
    for (const [rawUrl, expectedId, expectedKey] of ofiddParityVectors) {
      const gotId = normalizeRepoId(rawUrl);
      assert.equal(gotId, expectedId);
      assert.equal(deriveRepoKey(gotId), expectedKey);
    }
    // Worktree key normalization aligns byte-for-byte with OFIDD normalizePosixPath (including backslash normalization)
    assert.equal(deriveWorktreeKey('/work/feature/api'), 'api-c24eb606f94c');
    assert.equal(deriveWorktreeKey('/work/feature\\api'), 'api-c24eb606f94c');
    assert.equal(deriveWorktreeKey('C:\\work\\wt-feature-a'), 'wt-feature-a-c05db0e2bc55');
    assert.equal(deriveWorktreeKey('C:/work/wt-feature-a'), 'wt-feature-a-c05db0e2bc55');
  });

  it('matches all shared canonical repoId and repoKey conformance vectors', () => {
    const fixturePath = path.join(REPO_ROOT, 'tests/fixtures/repo-id-vectors.json');
    const vectors = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));
    assert.equal(vectors.valid.length, 17);
    assert.equal(vectors.invalid.length, 28);
    for (const vec of vectors.valid) {
      const gotId = normalizeRepoId(vec.input);
      assert.equal(gotId, vec.expected, `normalizeRepoId mismatch for valid input ${JSON.stringify(vec.input)}`);
      assert.equal(normalizeRepoId(gotId), gotId, `normalizeRepoId must be idempotent for ${JSON.stringify(gotId)}`);
      assert.equal(
        deriveRepoKey(gotId),
        vec.expectedRepoKey,
        `deriveRepoKey mismatch for valid input ${JSON.stringify(vec.input)}`
      );
    }
    for (const raw of vectors.invalid) {
      assert.equal(normalizeRepoId(raw), null, `Expected null for invalid repoId input ${JSON.stringify(raw)}`);
    }

    // Supplementary single-letter host:port, single-letter host, and reserved/case-variant local host checks
    for (const invalidUrl of [
      'https://a:8080/org/repo.git',
      'ssh://git@a:2222/org/repo.git',
      'https://C:8443/org/repo.git',
      'LOCAL/org/repo',
      'LOCAL:80/org/repo',
    ]) {
      assert.equal(normalizeRepoId(invalidUrl), null, `Expected null for ${JSON.stringify(invalidUrl)}`);
    }
    assert.equal(normalizeRepoId('https://a/org/repo.git'), 'a/org/repo');
    assert.equal(normalizeRepoId('https://a:443/org/repo.git'), 'a/org/repo');
    assert.equal(normalizeRepoId('a/org/repo'), 'a/org/repo');
    assert.equal(normalizeRepoId('localhost/org/repo'), 'localhost/org/repo');
    assert.equal(normalizeRepoId('local.example.com/org/repo'), 'local.example.com/org/repo');
  });

  it('validates in-repo zero-config, tracked rules.md + repeatable --rule-doc, inputs_hash verification, and fail-closed checks', () => {
    const base = makePersistDir('.tl-inrepo-');
    const repo = path.join(base, 'repo');
    const home = path.join(base, 'home');
    fs.mkdirSync(repo, { recursive: true });
    fs.mkdirSync(home, { recursive: true });
    const env = makeNonVolEnv({ HOME: home, XDG_CONFIG_HOME: home });

    initGitRepo(repo);
    fs.writeFileSync(path.join(repo, 'app.js'), 'export const v = 1;\n', 'utf8');
    runGit(repo, ['add', 'app.js']);
    runGit(repo, ['commit', '-q', '-m', 'init']);

    // 1. Zero-config repo without .truth-lines/ is immediately ready
    const zeroCfg = resolveState({ repoDir: repo, env, homeDir: home });
    assert.equal(zeroCfg.state, 'ready');
    assert.equal(zeroCfg.activeMode, 'in-repo');
    assert.equal(zeroCfg.rules.status, 'none');
    assert.deepEqual(zeroCfg.rules.checkedAbsentPaths, ['.truth-lines/rules.md']);
    assert.match(zeroCfg.inputs_hash, /^[0-9a-f]{16}$/);

    // 2. .truth-lines/ without .truth-lines/.gitignore fails closed
    fs.mkdirSync(path.join(repo, '.truth-lines'), { recursive: true });
    const noGi = resolveState({ repoDir: repo, env, homeDir: home });
    assert.equal(noGi.state, 'broken');
    assert.ok(noGi.reasons.some(r => r.includes('.truth-lines/.gitignore is required')));

    // 3. Track .truth-lines/.gitignore first, then add untracked .truth-lines/rules.md -> MUST fail closed specifically on untracked rules.md (W02)
    fs.copyFileSync(
      path.join(REPO_ROOT, 'skills/truth-lines/assets/templates/truth-lines.gitignore'),
      path.join(repo, '.truth-lines/.gitignore')
    );
    runGit(repo, ['add', '.truth-lines/.gitignore']);
    fs.writeFileSync(path.join(repo, '.truth-lines/rules.md'), '# Rules\nSee [extra](../docs/extra.md).\n', 'utf8');
    fs.mkdirSync(path.join(repo, 'docs'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'docs/extra.md'), '# Extra Rules\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'docs/policy.md'), '# Policy v1\n', 'utf8');
    const untrackedRules = resolveState({ repoDir: repo, env, homeDir: home });
    assert.equal(untrackedRules.state, 'broken');
    assert.ok(untrackedRules.reasons.some(r => r.includes('.truth-lines/rules.md must be Git-tracked')));
    assert.ok(!untrackedRules.reasons.some(r => r.includes('.truth-lines/.gitignore')));

    // 4. Stage rules.md without staging explicit --rule-doc docs/extra.md -> MUST fail closed on untracked split rule doc
    runGit(repo, ['add', '.truth-lines/rules.md']);
    const untrackedRuleDoc = resolveState({ repoDir: repo, ruleDocs: ['docs/extra.md'], env, homeDir: home });
    assert.equal(untrackedRuleDoc.state, 'broken');
    assert.ok(untrackedRuleDoc.reasons.some(r => r.includes('docs/extra.md must be Git-tracked')));

    // 5. Stage split rule docs -> ready, repeatable CLI --rule-doc binds all docs deterministically, and catches mutation (exit 2)
    runGit(repo, ['add', 'docs/extra.md', 'docs/policy.md']);
    runGit(repo, ['commit', '-q', '-m', 'add truth-lines rules']);
    const valid = resolveState({ repoDir: repo, ruleDocs: ['docs/extra.md', 'docs/policy.md'], env, homeDir: home });
    assert.equal(valid.state, 'ready', valid.reasons.join('; '));
    assert.equal(valid.rules.status, 'valid');
    assert.deepEqual(
      valid.rules.files.map(f => f.path),
      ['.truth-lines/rules.md', 'docs/extra.md', 'docs/policy.md']
    );
    assert.notEqual(valid.inputs_hash, zeroCfg.inputs_hash);

    const cliMatch = spawnSync(
      process.execPath,
      [
        RESOLVE_STATE_CLI,
        '--repo',
        repo,
        '--rule-doc',
        'docs/extra.md',
        '--rule-doc',
        'docs/policy.md',
        '--verify-inputs-hash',
        valid.inputs_hash,
      ],
      { encoding: 'utf8', env }
    );
    assert.equal(cliMatch.status, 0, cliMatch.stderr || cliMatch.stdout);
    assert.equal(JSON.parse(cliMatch.stdout).matched, true);

    // Mutating bound split rule doc invalidates inputs_hash -> exit 2
    fs.writeFileSync(path.join(repo, 'docs/extra.md'), '# Extra Rules v2\n', 'utf8');
    const cliChanged = spawnSync(
      process.execPath,
      [
        RESOLVE_STATE_CLI,
        '--repo',
        repo,
        '--rule-doc',
        'docs/extra.md',
        '--rule-doc',
        'docs/policy.md',
        '--verify-inputs-hash',
        valid.inputs_hash,
      ],
      { encoding: 'utf8', env }
    );
    assert.equal(cliChanged.status, 2);
    assert.equal(JSON.parse(cliChanged.stdout).error, 'inputs_changed');
    fs.writeFileSync(path.join(repo, 'docs/extra.md'), '# Extra Rules\n', 'utf8');

    // Duplicate --rule-doc targeting rules.md itself deduplicates cleanly; missing --rule-doc fails closed
    const dedupRules = resolveState({ repoDir: repo, ruleDocs: ['.truth-lines/rules.md', 'docs/extra.md', 'docs/extra.md'], env, homeDir: home });
    assert.equal(dedupRules.state, 'ready', dedupRules.reasons.join('; '));
    assert.deepEqual(
      dedupRules.rules.files.map(f => f.path),
      ['.truth-lines/rules.md', 'docs/extra.md']
    );
    assert.equal(resolveState({ repoDir: repo, ruleDocs: ['docs/missing.md'], env, homeDir: home }).state, 'broken');

    // 6. Force-tracked rules.md matched by root .gitignore MUST fail closed; arbitrary negation in .truth-lines/.gitignore fails closed
    fs.writeFileSync(path.join(repo, '.gitignore'), '.truth-lines/rules.md\n', 'utf8');
    const ignoredRules = resolveState({ repoDir: repo, env, homeDir: home });
    assert.equal(ignoredRules.state, 'broken');
    assert.ok(ignoredRules.reasons.some(r => r.includes('ignore')));
    fs.unlinkSync(path.join(repo, '.gitignore'));

    const giPath = path.join(repo, '.truth-lines/.gitignore');
    const origGiContent = fs.readFileSync(giPath, 'utf8');
    fs.writeFileSync(giPath, `${origGiContent}!keep.md\n`, 'utf8');
    const arbNeg = resolveState({ repoDir: repo, env, homeDir: home });
    assert.equal(arbNeg.state, 'broken');
    assert.ok(arbNeg.reasons.some(r => r.includes('!keep.md')));
    fs.writeFileSync(giPath, origGiContent, 'utf8');

    // 6b. Exact Git tracking: glob-like filenames (`rule[1].md`) and directory-replaced-by-file must NOT bypass tracking check
    fs.writeFileSync(path.join(repo, 'docs/rule1.md'), '# Tracked rule1\n', 'utf8');
    fs.mkdirSync(path.join(repo, 'docs/sub'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'docs/sub/child.md'), '# Tracked child\n', 'utf8');
    runGit(repo, ['add', 'docs/rule1.md', 'docs/sub/child.md']);
    runGit(repo, ['commit', '-q', '-m', 'add glob/dir tracking fixtures']);
    // Untracked glob-like filename `docs/rule[1].md` must fail closed (NOT match tracked `docs/rule1.md`)
    fs.writeFileSync(path.join(repo, 'docs/rule[1].md'), '# Untracked glob name\n', 'utf8');
    const globUntracked = resolveState({ repoDir: repo, ruleDocs: ['docs/rule[1].md'], env, homeDir: home });
    assert.equal(globUntracked.state, 'broken');
    assert.ok(globUntracked.reasons.some(r => r.includes('must be Git-tracked')));
    // Tracking `docs/rule[1].md` makes it pass cleanly (literal pathspec)
    runGit(repo, ['add', 'docs/rule[1].md']);
    const globTracked = resolveState({ repoDir: repo, ruleDocs: ['docs/rule[1].md'], env, homeDir: home });
    assert.equal(globTracked.state, 'ready', globTracked.reasons.join('; '));
    // Replacing tracked directory `docs/sub` with an untracked regular file must fail closed
    fs.rmSync(path.join(repo, 'docs/sub'), { recursive: true, force: true });
    fs.writeFileSync(path.join(repo, 'docs/sub'), '# Untracked file replacing tracked dir\n', 'utf8');
    const dirReplaced = resolveState({ repoDir: repo, ruleDocs: ['docs/sub'], env, homeDir: home });
    assert.equal(dirReplaced.state, 'broken');
    assert.ok(dirReplaced.reasons.some(r => r.includes('must be Git-tracked')));
    fs.unlinkSync(path.join(repo, 'docs/sub'));
    runGit(repo, ['checkout', '--', 'docs/sub']);

    // 7. --rule-doc colliding with .truth-lines/.gitignore, escaping repo, or targeting .git/ fails closed
    assert.equal(resolveState({ repoDir: repo, ruleDocs: ['.truth-lines/.gitignore'], env, homeDir: home }).state, 'broken');
    assert.equal(resolveState({ repoDir: repo, ruleDocs: ['../outside.md'], env, homeDir: home }).state, 'broken');
    assert.equal(resolveState({ repoDir: repo, ruleDocs: ['.git/HEAD'], env, homeDir: home }).state, 'broken');

    // 7b. Force-tracked rule whose path starts with ':' (Git pathspec magic) must still fail closed when ignored (B04)
    if (process.platform !== 'win32') {
      fs.writeFileSync(path.join(repo, ':foo.md'), '# Colon rule\n', 'utf8');
      fs.writeFileSync(path.join(repo, '.gitignore'), '/:foo.md\n', 'utf8');
      runGit(repo, ['add', '-f', '--', './:foo.md']);
      const colonIgnored = resolveState({ repoDir: repo, ruleDocs: [':foo.md'], env, homeDir: home });
      assert.equal(colonIgnored.state, 'broken');
      assert.ok(colonIgnored.reasons.some(r => r.includes('must not be matched by .gitignore')));
      runGit(repo, ['rm', '-f', '-q', '--', './:foo.md']);
      fs.unlinkSync(path.join(repo, '.gitignore'));
    }

    // 7c. Untracked .truth-lines/.gitignore, all 3 force-tracked ephemeral/local categories (W02), staged-only index leaks & sparse checkout (B03), leading-space ignore, absent rules.md + explicit --rule-doc (R9-4 + B09)
    for (const [subRel, content] of [
      ['.truth-lines/runtime/reviewer.log', 'scratch\n'],
      ['.truth-lines/prep/draft.md', '# Draft\n'],
      ['.truth-lines/override.local.md', '# Local\n'],
    ]) {
      const absSub = path.join(repo, subRel);
      fs.mkdirSync(path.dirname(absSub), { recursive: true });
      fs.writeFileSync(absSub, content, 'utf8');
      runGit(repo, ['add', '-f', subRel]);
      const trackedEph = resolveState({ repoDir: repo, env, homeDir: home });
      assert.equal(trackedEph.state, 'broken', `Expected broken for force-tracked ${subRel}`);
      assert.ok(trackedEph.reasons.some(r => r.includes('must not be Git-tracked')));
      runGit(repo, ['rm', '-f', '-q', '--cached', subRel]);
      fs.rmSync(absSub, { force: true });
    }
    fs.rmSync(path.join(repo, '.truth-lines/runtime'), { recursive: true, force: true });
    fs.rmSync(path.join(repo, '.truth-lines/prep'), { recursive: true, force: true });

    // Staged-then-deleted .truth-lines/prep/spec.md (working-tree .truth-lines/ ENOENT while staged in index) must fail closed in BOTH modes (B03)
    fs.mkdirSync(path.join(repo, '.truth-lines/prep'), { recursive: true });
    fs.writeFileSync(path.join(repo, '.truth-lines/prep/spec.md'), '# Staged draft\n', 'utf8');
    runGit(repo, ['add', '-f', '.truth-lines/prep/spec.md']);
    fs.rmSync(path.join(repo, '.truth-lines'), { recursive: true, force: true });
    const stagedOnlyInRepo = resolveState({ repoDir: repo, env, homeDir: home });
    assert.equal(stagedOnlyInRepo.state, 'broken');
    assert.ok(stagedOnlyInRepo.reasons.some(r => r.includes('must not be Git-tracked')));
    const stagedOnlyExt = resolveState({ repoDir: repo, external: true, env, homeDir: home });
    assert.equal(stagedOnlyExt.state, 'broken');
    assert.ok(stagedOnlyExt.footprintLeaks.includes('.truth-lines'));
    runGit(repo, ['rm', '-f', '-q', '--cached', '.truth-lines/prep/spec.md']);
    // Sparse-checkout / index-present .truth-lines/rules.md missing from working tree must fail closed (B03)
    runGit(repo, ['checkout', 'HEAD', '--', '.truth-lines/.gitignore']);
    const missingIndexedRules = resolveState({ repoDir: repo, env, homeDir: home });
    assert.equal(missingIndexedRules.state, 'broken');
    assert.ok(missingIndexedRules.reasons.some(r => r.includes('present in the Git index')));
    runGit(repo, ['checkout', 'HEAD', '--', '.truth-lines/rules.md']);

    // Untracked .truth-lines/.gitignore must fail closed
    runGit(repo, ['rm', '-q', '--cached', '.truth-lines/.gitignore']);
    const untrackedGi = resolveState({ repoDir: repo, env, homeDir: home });
    assert.equal(untrackedGi.state, 'broken');
    assert.ok(untrackedGi.reasons.some(r => r.includes('.truth-lines/.gitignore must be Git-tracked')));
    runGit(repo, ['add', '.truth-lines/.gitignore']);

    // Ignoring .truth-lines/rules.md fails closed even when rules.md is absent on disk; absent rules.md + explicit --rule-doc keeps checkedAbsentPaths
    runGit(repo, ['rm', '-f', '-q', '.truth-lines/rules.md']);
    const explicitWithoutDefault = resolveState({ repoDir: repo, ruleDocs: ['docs/extra.md'], env, homeDir: home });
    assert.equal(explicitWithoutDefault.state, 'ready', explicitWithoutDefault.reasons.join('; '));
    assert.deepEqual(explicitWithoutDefault.rules.checkedAbsentPaths, ['.truth-lines/rules.md']);
    assert.deepEqual(
      explicitWithoutDefault.rules.files.map(f => f.path),
      ['docs/extra.md']
    );

    fs.writeFileSync(path.join(repo, '.gitignore'), '.truth-lines/rules.md\n', 'utf8');
    const absentRulesIgnored = resolveState({ repoDir: repo, env, homeDir: home });
    assert.equal(absentRulesIgnored.state, 'broken');
    assert.ok(absentRulesIgnored.reasons.some(r => r.includes('ignore tracked file .truth-lines/rules.md')));
    fs.unlinkSync(path.join(repo, '.gitignore'));

    fs.writeFileSync(giPath, '*.local.*\n  prep/\nruntime/\n', 'utf8');
    const leadingSpaceGi = resolveState({ repoDir: repo, env, homeDir: home });
    assert.equal(leadingSpaceGi.state, 'broken');
    fs.writeFileSync(giPath, origGiContent, 'utf8');
    runGit(repo, ['checkout', 'HEAD', '--', '.truth-lines/rules.md']);

    // 7d. Git execution failures (PATH=/nonexistent inside Git checkout or signaled git) must fail closed (B03)
    const noGitEnv = makeNonVolEnv({ HOME: home, XDG_CONFIG_HOME: home, PATH: '/nonexistent' });
    const gitMissingRes = resolveState({ repoDir: repo, env: noGitEnv, homeDir: home });
    assert.equal(gitMissingRes.state, 'broken');
    assert.equal(gitMissingRes.inputs_hash, null);
    assert.ok(gitMissingRes.reasons.some(r => r.includes('Git executable unavailable')));

    if (process.platform !== 'win32') {
      const fakeBin = path.join(base, 'fake-git-bin');
      fs.mkdirSync(fakeBin, { recursive: true });
      const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
      const fakeGitPath = path.join(fakeBin, 'git');
      fs.writeFileSync(
        fakeGitPath,
        `#!/bin/sh\nfor a in "$@"; do\n  if [ "$a" = "check-ignore" ]; then kill -9 $$; fi\ndone\nexec "${realGit}" "$@"\n`,
        { mode: 0o755 }
      );
      const sigEnv = makeNonVolEnv({ HOME: home, XDG_CONFIG_HOME: home, PATH: `${fakeBin}:${process.env.PATH || ''}` });
      const sigRes = resolveState({ repoDir: repo, env: sigEnv, homeDir: home });
      assert.equal(sigRes.state, 'broken');
      assert.ok(sigRes.reasons.some(r => r.includes('signal')));

      // Locale stabilization: non-English LC_ALL/LANG/LANGUAGE must be overridden to C locale when invoking git (BLOCK-1 + B06)
      const localeCheckBin = path.join(base, 'locale-git-bin');
      fs.mkdirSync(localeCheckBin, { recursive: true });
      fs.writeFileSync(
        path.join(localeCheckBin, 'git'),
        `#!/bin/sh\nif [ "$LC_ALL" != "C" ] || [ "$LANG" != "C" ] || [ -n "$LANGUAGE" ]; then echo "bad-locale" >&2; exit 99; fi\nexec "${realGit}" "$@"\n`,
        { mode: 0o755 }
      );
      const nonEnglishEnv = makeNonVolEnv({
        HOME: home,
        XDG_CONFIG_HOME: home,
        LC_ALL: 'fr_FR.UTF-8',
        LANG: 'zh_CN.UTF-8',
        LANGUAGE: 'de_DE:fr_FR',
        PATH: `${localeCheckBin}:${process.env.PATH || ''}`,
      });
      const localeRes = resolveState({ repoDir: repo, env: nonEnglishEnv, homeDir: home });
      assert.equal(localeRes.state, 'ready', localeRes.reasons.join('; '));
    }

    // 8. Symlinked rules.md and symlinked --rule-doc fail closed
    if (process.platform !== 'win32') {
      const symDoc = path.join(repo, 'docs/sym-extra.md');
      fs.symlinkSync(path.join(repo, 'docs/extra.md'), symDoc);
      assert.equal(resolveState({ repoDir: repo, ruleDocs: ['docs/sym-extra.md'], env, homeDir: home }).state, 'broken');
      fs.unlinkSync(symDoc);

      fs.unlinkSync(path.join(repo, '.truth-lines/rules.md'));
      fs.symlinkSync(path.join(repo, 'docs/extra.md'), path.join(repo, '.truth-lines/rules.md'));
      const symRules = resolveState({ repoDir: repo, env, homeDir: home });
      assert.equal(symRules.state, 'broken');
      assert.ok(symRules.reasons.some(r => r.includes('symbolic link')));
    }
  });

  it('supports external zero-footprint mode, linked worktrees, dormancy/wake-up, --prep-dir, multi-remote, containment, and sandbox-blocked', () => {
    const base = makePersistDir('.tl-ext-');
    const repo = path.join(base, 'target-repo');
    const wtLinked = path.join(base, 'target-wt-linked');
    const tlHome = path.join(base, 'tl-home');
    const extPrep = path.join(base, 'orchestrator-prep');
    fs.mkdirSync(repo, { recursive: true });
    fs.mkdirSync(tlHome, { recursive: true });
    fs.mkdirSync(extPrep, { recursive: true });
    const env = makeNonVolEnv({ TRUTH_LINES_HOME: tlHome, HOME: base, XDG_CONFIG_HOME: base });

    initGitRepo(repo);
    runGit(repo, ['remote', 'add', 'origin', 'https://github.com/example-org/sample-app.git']);
    fs.writeFileSync(path.join(repo, 'index.js'), 'export const ok = true;\n', 'utf8');
    runGit(repo, ['add', 'index.js']);
    runGit(repo, ['commit', '-q', '-m', 'init']);
    runGit(repo, ['worktree', 'add', '-q', '-b', 'feat-wt', wtLinked]);

    // 1. Primary checkout vs linked worktree external paths share externalDir & rules.md while isolating prep/ & runtime/
    const primInit = resolveState({ repoDir: repo, external: true, env, homeDir: base });
    assert.equal(primInit.state, 'ready', primInit.reasons.join('; '));
    assert.equal(primInit.activeMode, 'external');
    assert.equal(primInit.repo.repoId, 'github.com/example-org/sample-app');
    assert.equal(primInit.paths.prepDir, path.join(primInit.paths.stateRoot, 'prep'));
    assert.equal(primInit.paths.runtimeDir, path.join(primInit.paths.stateRoot, 'runtime'));
    assert.deepEqual(primInit.footprintLeaks, []);

    const linkedInit = resolveState({ repoDir: wtLinked, external: true, env, homeDir: base });
    assert.equal(linkedInit.state, 'ready', linkedInit.reasons.join('; '));
    assert.equal(linkedInit.paths.stateRoot, primInit.paths.stateRoot);
    assert.equal(linkedInit.repo.isLinkedWorktree, true);
    assert.ok(linkedInit.paths.prepDir.includes(`${path.sep}worktrees${path.sep}`));
    assert.notEqual(linkedInit.paths.prepDir, primInit.paths.prepDir);

    // 2. External rules.md + explicit --rule-doc + auto-wake-up when .truth-lines/ absent
    const extDir = primInit.paths.stateRoot;
    fs.mkdirSync(path.join(extDir, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(extDir, 'rules.md'), '# Ext Rules\nSee [sub](sub/more.md).\n', 'utf8');
    fs.writeFileSync(path.join(extDir, 'sub/more.md'), '# More Ext Rules\n', 'utf8');
    // Auto-detect (without --external) wakes up existing external binding automatically!
    const autoWake = resolveState({ repoDir: repo, ruleDocs: ['sub/more.md'], env, homeDir: base });
    assert.equal(autoWake.state, 'ready', autoWake.reasons.join('; '));
    assert.equal(autoWake.activeMode, 'external');
    assert.equal(autoWake.rules.status, 'valid');
    assert.deepEqual(
      autoWake.rules.files.map(f => f.path),
      ['rules.md', 'sub/more.md']
    );
    // Zero files created in target repo
    assert.equal(fs.existsSync(path.join(repo, '.truth-lines')), false);

    // 3. External --rule-doc inside prep/ or runtime/ or worktrees/ fails closed; default external prep/ auto-binds into inputs_hash
    fs.mkdirSync(path.join(extDir, 'prep'), { recursive: true });
    fs.writeFileSync(path.join(extDir, 'prep/spec.md'), '# Draft Spec v1\n', 'utf8');
    const defPrep1 = resolveState({ repoDir: repo, external: true, ruleDocs: ['sub/more.md'], env, homeDir: base });
    assert.equal(defPrep1.state, 'ready', defPrep1.reasons.join('; '));
    assert.equal(defPrep1.prepInputs.source, 'default');
    assert.deepEqual(
      defPrep1.prepInputs.files.map(f => f.path),
      ['spec.md']
    );
    fs.writeFileSync(path.join(extDir, 'prep/spec.md'), '# Draft Spec v2\n', 'utf8');
    const defPrep2 = resolveState({ repoDir: repo, external: true, ruleDocs: ['sub/more.md'], env, homeDir: base });
    assert.notEqual(defPrep2.inputs_hash, defPrep1.inputs_hash);
    fs.writeFileSync(path.join(extDir, 'prep/spec.md'), '# Draft Spec\n', 'utf8');
    const beforeRelocate = resolveState({ repoDir: repo, external: true, ruleDocs: ['sub/more.md'], env, homeDir: base });

    // Workspace relocation with byte-identical rules + prep must produce a distinct inputs_hash (canonical roots bound, W02)
    const extDirClone = path.join(base, 'cloned-ext-workspace');
    fs.cpSync(extDir, extDirClone, { recursive: true });
    const relocated = resolveState({ repoDir: repo, externalDir: extDirClone, ruleDocs: ['sub/more.md'], env, homeDir: base });
    assert.equal(relocated.state, 'ready', relocated.reasons.join('; '));
    assert.notEqual(relocated.inputs_hash, beforeRelocate.inputs_hash);

    // On case-insensitive volumes, case-variant externalDir & --rule-doc must canonicalize cleanly without corrupting rules.files[].path
    const upperBase = path.join(base, 'CLONED-EXT-WORKSPACE');
    const isCaseInsensitiveVol =
      fs.existsSync(upperBase) && fs.realpathSync.native(upperBase) === fs.realpathSync.native(extDirClone);
    if (isCaseInsensitiveVol) {
      const caseVar = resolveState({ repoDir: repo, externalDir: upperBase, ruleDocs: ['SUB/MORE.MD'], env, homeDir: base });
      assert.equal(caseVar.state, 'ready', caseVar.reasons.join('; '));
      assert.deepEqual(
        caseVar.rules.files.map(f => f.path),
        ['rules.md', 'sub/more.md']
      );
      assert.equal(caseVar.inputs_hash, relocated.inputs_hash);
    }

    // All three external reserved directories (prep/, runtime/, worktrees/) must fail closed for --rule-doc (W02)
    fs.mkdirSync(path.join(extDir, 'runtime'), { recursive: true });
    fs.writeFileSync(path.join(extDir, 'runtime/disposable.log'), 'ignore me\n', 'utf8');
    fs.mkdirSync(path.join(extDir, 'worktrees/wt-1'), { recursive: true });
    fs.writeFileSync(path.join(extDir, 'worktrees/wt-1/leak.md'), '# Leak\n', 'utf8');
    for (const [reservedDoc, expectedSub] of [
      ['prep/spec.md', 'ephemeral prep/'],
      ['runtime/disposable.log', 'ephemeral runtime/'],
      ['worktrees/wt-1/leak.md', 'ephemeral worktrees/'],
    ]) {
      const badExtRuleDoc = resolveState({ repoDir: repo, external: true, ruleDocs: [reservedDoc], env, homeDir: base });
      assert.equal(badExtRuleDoc.state, 'broken', `Expected broken for external ${reservedDoc}`);
      assert.ok(badExtRuleDoc.reasons.some(r => r.includes(expectedSub)));
    }
    fs.rmSync(path.join(extDir, 'worktrees'), { recursive: true, force: true });
    assert.equal(resolveState({ repoDir: repo, external: true, ruleDocs: ['../outside.md'], env, homeDir: base }).state, 'broken');

    // 4. Orchestrator --prep-dir hashing, mixed-source default prep binding (B10), containment, volatile temp rejection, and single-root POSIX backslash identity (B11 + W02)
    fs.writeFileSync(path.join(extPrep, 'tech-plan.md'), '# Plan v1\n', 'utf8');
    const withPrep1 = resolveState({ repoDir: repo, external: true, prepDir: extPrep, env, homeDir: base });
    assert.equal(withPrep1.state, 'ready', withPrep1.reasons.join('; '));
    assert.equal(withPrep1.prepInputs.source, 'explicit');
    assert.deepEqual(
      withPrep1.prepInputs.files.map(f => f.path),
      ['tech-plan.md']
    );
    assert.ok(withPrep1.defaultPrepInputs && withPrep1.defaultPrepInputs.files.some(f => f.path === 'spec.md'));
    fs.writeFileSync(path.join(extPrep, 'tech-plan.md'), '# Plan v2\n', 'utf8');
    const withPrep2 = resolveState({ repoDir: repo, external: true, prepDir: extPrep, env, homeDir: base });
    assert.notEqual(withPrep2.inputs_hash, withPrep1.inputs_hash);
    // Mutating default external prep/spec.md while explicit --prep-dir is active MUST also invalidate inputs_hash (B10)
    fs.writeFileSync(path.join(extDir, 'prep/spec.md'), '# Draft Spec mutated\n', 'utf8');
    const withPrep3 = resolveState({ repoDir: repo, external: true, prepDir: extPrep, env, homeDir: base });
    assert.notEqual(withPrep3.inputs_hash, withPrep2.inputs_hash);
    fs.writeFileSync(path.join(extDir, 'prep/spec.md'), '# Draft Spec\n', 'utf8');
    // --prep-dir inside target repo or volatile /tmp fails closed in external mode
    assert.equal(resolveState({ repoDir: repo, external: true, prepDir: repo, env, homeDir: base }).state, 'broken');
    assert.equal(resolveState({ repoDir: repo, external: true, prepDir: '/tmp/tl-vol-prep', env, homeDir: base }).state, 'broken');

    // POSIX literal backslash filename vs nested path with identical content inside ONE unchanged prep root (B11 + W02)
    if (process.platform !== 'win32') {
      const bsSingle = path.join(base, 'bs-prep-single');
      fs.mkdirSync(bsSingle, { recursive: true });
      fs.writeFileSync(path.join(bsSingle, 'a\\b.md'), '# Same bytes\n', 'utf8');
      const bsResA = resolveState({ repoDir: repo, external: true, prepDir: bsSingle, env, homeDir: base });
      assert.equal(bsResA.state, 'ready', bsResA.reasons.join('; '));
      assert.deepEqual(
        bsResA.prepInputs.files.map(f => f.path),
        ['a\\b.md']
      );
      fs.unlinkSync(path.join(bsSingle, 'a\\b.md'));
      fs.mkdirSync(path.join(bsSingle, 'a'), { recursive: true });
      fs.writeFileSync(path.join(bsSingle, 'a', 'b.md'), '# Same bytes\n', 'utf8');
      const bsResB = resolveState({ repoDir: repo, external: true, prepDir: bsSingle, env, homeDir: base });
      assert.equal(bsResB.state, 'ready', bsResB.reasons.join('; '));
      assert.deepEqual(
        bsResB.prepInputs.files.map(f => f.path),
        ['a/b.md']
      );
      assert.notEqual(bsResA.inputs_hash, bsResB.inputs_hash);
      // Distinct missing explicit --prep-dir roots differing only by literal backslash vs slash must not collide
      const missBs = resolveState({ repoDir: repo, external: true, prepDir: path.join(base, 'missing-a\\b'), env, homeDir: base });
      const missSl = resolveState({ repoDir: repo, external: true, prepDir: path.join(base, 'missing-a', 'b'), env, homeDir: base });
      assert.equal(missBs.state, 'ready');
      assert.equal(missSl.state, 'ready');
      assert.notEqual(missBs.inputs_hash, missSl.inputs_hash);
    }

    // 4b. External .git/info/exclude (including negation/glob) & root .gitignore footprint leaks fail closed; symlinked gitCommonDir ancestor does NOT false-positive (R9-3 + R9-6 + B08)
    const excludeFile = path.join(repo, '.git/info/exclude');
    fs.mkdirSync(path.dirname(excludeFile), { recursive: true });
    const origExclude = fs.existsSync(excludeFile) ? fs.readFileSync(excludeFile, 'utf8') : '';
    for (const leakLine of ['.truth-lines/', '!.truth-lines/', '.truth-lines*']) {
      fs.writeFileSync(excludeFile, `${origExclude}\n${leakLine}\n`, 'utf8');
      const excludeLeak = resolveState({ repoDir: repo, external: true, env, homeDir: base });
      assert.equal(excludeLeak.state, 'broken', `Expected broken for exclude leak: ${leakLine}`);
      assert.ok(excludeLeak.footprintLeaks.includes('.git/info/exclude'));
    }
    fs.writeFileSync(excludeFile, origExclude, 'utf8');

    // Root .gitignore external footprint leak (untracked new .gitignore or modified tracked .gitignore)
    const rootGiFile = path.join(repo, '.gitignore');
    fs.writeFileSync(rootGiFile, 'dist/\n.truth-lines/\n', 'utf8');
    const rootGiLeak = resolveState({ repoDir: repo, external: true, env, homeDir: base });
    assert.equal(rootGiLeak.state, 'broken');
    assert.ok(rootGiLeak.footprintLeaks.includes('.gitignore'));
    // Untouched committed upstream .gitignore (both without .truth-lines AND with pre-existing .truth-lines matching HEAD) stays clean;
    // working-tree or staged-only edits adding/changing .truth-lines entries fail closed (B03 + R11 BLOCK-1)
    fs.writeFileSync(rootGiFile, 'dist/\n.truth-lines/\n', 'utf8');
    runGit(repo, ['add', '.gitignore']);
    runGit(repo, ['commit', '-q', '-m', 'add upstream gitignore with pre-existing truth-lines']);
    const headCommittedTl = resolveState({ repoDir: repo, external: true, env, homeDir: base });
    assert.equal(headCommittedTl.state, 'ready', headCommittedTl.reasons.join('; '));
    assert.deepEqual(headCommittedTl.footprintLeaks, []);
    // Modifying committed .gitignore in working tree or staging a changed version must still fail closed
    fs.writeFileSync(rootGiFile, 'dist/\n.truth-lines/\n# extra local edit\n', 'utf8');
    const modPreexistingGi = resolveState({ repoDir: repo, external: true, env, homeDir: base });
    assert.equal(modPreexistingGi.state, 'broken');
    assert.ok(modPreexistingGi.footprintLeaks.includes('.gitignore'));
    runGit(repo, ['add', '.gitignore']);
    fs.writeFileSync(rootGiFile, 'dist/\n.truth-lines/\n', 'utf8');
    const stagedModPreexistingGi = resolveState({ repoDir: repo, external: true, env, homeDir: base });
    assert.equal(stagedModPreexistingGi.state, 'broken');
    assert.ok(stagedModPreexistingGi.footprintLeaks.includes('.gitignore'));
    runGit(repo, ['reset', '-q', 'HEAD', '--', '.gitignore']);
    runGit(repo, ['checkout', '--', '.gitignore']);

    fs.writeFileSync(rootGiFile, 'dist/\n', 'utf8');
    runGit(repo, ['add', '.gitignore']);
    runGit(repo, ['commit', '-q', '-m', 'add upstream gitignore']);
    assert.equal(resolveState({ repoDir: repo, external: true, env, homeDir: base }).state, 'ready');
    fs.writeFileSync(rootGiFile, 'dist/\n!.truth-lines/\n', 'utf8');
    const rootGiModLeak = resolveState({ repoDir: repo, external: true, env, homeDir: base });
    assert.equal(rootGiModLeak.state, 'broken');
    assert.ok(rootGiModLeak.footprintLeaks.includes('.gitignore'));
    // Staged-only .gitignore leak (working tree restored to HEAD or deleted while index still holds .truth-lines/) must fail closed (B03)
    runGit(repo, ['add', '.gitignore']);
    fs.writeFileSync(rootGiFile, 'dist/\n', 'utf8');
    const stagedGiRestoredWt = resolveState({ repoDir: repo, external: true, env, homeDir: base });
    assert.equal(stagedGiRestoredWt.state, 'broken');
    assert.ok(stagedGiRestoredWt.footprintLeaks.includes('.gitignore'));
    fs.unlinkSync(rootGiFile);
    const stagedGiDeletedWt = resolveState({ repoDir: repo, external: true, env, homeDir: base });
    assert.equal(stagedGiDeletedWt.state, 'broken');
    assert.ok(stagedGiDeletedWt.footprintLeaks.includes('.gitignore'));
    runGit(repo, ['reset', '-q', 'HEAD', '--', '.gitignore']);
    runGit(repo, ['checkout', '--', '.gitignore']);

    // Linked worktree / separate git-dir accessed through a symlinked parent must NOT false-positive on .git/info/exclude (R9-3)
    if (process.platform !== 'win32') {
      const symGitReal = path.join(base, 'real-gitdir-holder');
      const symGitLink = path.join(base, 'sym-gitdir-holder');
      const sepRepo = path.join(base, 'sep-git-repo');
      fs.mkdirSync(symGitReal, { recursive: true });
      fs.symlinkSync(symGitReal, symGitLink);
      fs.mkdirSync(sepRepo, { recursive: true });
      runGit(sepRepo, ['init', '-q', '--template=', '-b', 'main', `--separate-git-dir=${path.join(symGitLink, 'repo.git')}`]);
      runGit(sepRepo, ['config', 'user.email', 'test@example.com']);
      runGit(sepRepo, ['config', 'user.name', 'Test User']);
      fs.writeFileSync(path.join(sepRepo, 'a.txt'), 'hi\n', 'utf8');
      runGit(sepRepo, ['add', 'a.txt']);
      runGit(sepRepo, ['commit', '-q', '-m', 'init']);
      const sepExtRes = resolveState({ repoDir: sepRepo, external: true, env, homeDir: base });
      assert.equal(sepExtRes.state, 'ready', sepExtRes.reasons.join('; '));
      assert.deepEqual(sepExtRes.footprintLeaks, []);
    }

    // 4c. Volatility checks on protected child dirs & linked external rules (B07)
    for (const volChild of [path.join(extDir, 'runtime'), path.join(extDir, 'worktrees')]) {
      const volChildEnv = makeNonVolEnv({ TRUTH_LINES_HOME: tlHome, HOME: base, XDG_CONFIG_HOME: base, TMPDIR: volChild });
      const volChildRes = resolveState({ repoDir: repo, external: true, env: volChildEnv, homeDir: base });
      assert.equal(volChildRes.state, 'broken', `Expected volatile failure for TMPDIR=${volChild}`);
    }
    const volRuleDir = path.join(extDir, 'volatile-rules');
    fs.mkdirSync(volRuleDir, { recursive: true });
    fs.writeFileSync(path.join(volRuleDir, 'r.md'), '# Volatile rule\n', 'utf8');
    const volRuleEnv = makeNonVolEnv({ TRUTH_LINES_HOME: tlHome, HOME: base, XDG_CONFIG_HOME: base, TMPDIR: volRuleDir });
    const volRuleRes = resolveState({ repoDir: repo, external: true, ruleDocs: ['volatile-rules/r.md'], env: volRuleEnv, homeDir: base });
    assert.equal(volRuleRes.state, 'broken');
    assert.ok(volRuleRes.reasons.some(r => r.includes('volatile temporary directory')));
    fs.rmSync(volRuleDir, { recursive: true, force: true });

    // 4d. Unsafe external discovery under symlinked HOME fails closed on auto-detect; rejected symlinked root never leaks draft filenames (B06)
    if (process.platform !== 'win32') {
      const realHomeForSym = path.join(base, 'real-home-for-sym');
      const symHome = path.join(base, 'sym-home');
      const repoKey = deriveRepoKey('github.com/example-org/sample-app');
      const hiddenExtDir = path.join(realHomeForSym, '.config', 'truth-lines', 'projects', repoKey);
      fs.mkdirSync(path.join(hiddenExtDir, 'prep'), { recursive: true });
      fs.writeFileSync(path.join(hiddenExtDir, 'rules.md'), '# Hidden rules\n', 'utf8');
      fs.writeFileSync(path.join(hiddenExtDir, 'prep', 'private-name.md'), '# Secret draft\n', 'utf8');
      fs.symlinkSync(realHomeForSym, symHome);
      const symHomeEnv = makeNonVolEnv({ HOME: symHome, XDG_CONFIG_HOME: path.join(symHome, '.config') });
      const autoSymHome = resolveState({ repoDir: repo, env: symHomeEnv, homeDir: symHome });
      assert.equal(autoSymHome.activeMode, 'external');
      assert.equal(autoSymHome.state, 'broken');
      assert.deepEqual(autoSymHome.external.unretiredPrepDrafts.files, []);

      // Direct symlinked externalDir must NOT enumerate prep/private-name.md
      const symExtRoot = path.join(base, 'sym-ext-root');
      fs.symlinkSync(hiddenExtDir, symExtRoot);
      const directSymExt = resolveState({ repoDir: repo, externalDir: symExtRoot, env, homeDir: base });
      assert.equal(directSymExt.state, 'broken');
      assert.deepEqual(directSymExt.external.unretiredPrepDrafts.files, []);
    }

    // 5. Dynamic precedence & dormancy: adding tracked in-repo .truth-lines/ wins and marks external dormant with unretired prep drafts
    fs.mkdirSync(path.join(extDir, 'runtime'), { recursive: true });
    fs.writeFileSync(path.join(extDir, 'runtime/disposable.log'), 'ignore me\n', 'utf8');
    fs.mkdirSync(path.join(repo, '.truth-lines'), { recursive: true });
    fs.copyFileSync(
      path.join(REPO_ROOT, 'skills/truth-lines/assets/templates/truth-lines.gitignore'),
      path.join(repo, '.truth-lines/.gitignore')
    );
    runGit(repo, ['add', '.truth-lines/.gitignore']);
    const dormantCheck = resolveState({ repoDir: repo, env, homeDir: base });
    assert.equal(dormantCheck.state, 'ready', dormantCheck.reasons.join('; '));
    assert.equal(dormantCheck.activeMode, 'in-repo');
    assert.equal(dormantCheck.external.dormant, true);
    assert.equal(dormantCheck.external.unretiredPrepDrafts.status, 'present');
    assert.deepEqual(dormantCheck.external.unretiredPrepDrafts.files, ['prep/spec.md']);
    // Forcing --external while .truth-lines/ exists in target repo flags footprint leak & never loads in-repo rules
    const leakCheck = resolveState({ repoDir: repo, external: true, env, homeDir: base });
    assert.equal(leakCheck.state, 'broken');
    assert.deepEqual(leakCheck.footprintLeaks, ['.truth-lines']);

    // Remove in-repo .truth-lines/ -> external wakes up again cleanly
    runGit(repo, ['rm', '-rf', '-q', '.truth-lines']);
    fs.rmSync(path.join(repo, '.truth-lines'), { recursive: true, force: true });
    assert.equal(resolveState({ repoDir: repo, env, homeDir: base }).activeMode, 'external');

    // 6. Containment & volatile rejections (inside target repo, inside sibling worktree, enclosing repo, volatile /tmp)
    for (const badExt of [
      path.join(repo, 'ext-inside'),
      path.join(wtLinked, 'ext-in-sibling-wt'),
      base,
      '/tmp/tl-volatile-ext',
    ]) {
      const r = resolveState({ repoDir: repo, externalDir: badExt, env, homeDir: base });
      assert.equal(r.state, 'broken', `Expected broken for unsafe externalDir: ${badExt}`);
    }

    // 7. Multi-remote disambiguation: single existing binding auto-disambiguates; 2+ bindings fail closed even on auto-detect & explicit --external-dir unless --remote
    runGit(repo, ['remote', 'add', 'upstream', 'https://github.com/upstream-org/sample-app.git']);
    runGit(repo, ['remote', 'add', 'backup', 'https://github.com/backup-org/sample-app.git']);
    const disambig = resolveState({ repoDir: repo, external: true, env, homeDir: base });
    assert.equal(disambig.state, 'ready', disambig.reasons.join('; '));
    assert.equal(disambig.repo.selectedRemote, 'origin');
    // Bind backup (leaving preferred `upstream` unbound): 2 bindings among 3 remotes MUST fail closed on auto-detect (NOT fall back to in-repo ready!)
    const backupDir = path.join(tlHome, 'projects', deriveRepoKey('github.com/backup-org/sample-app'));
    fs.mkdirSync(backupDir, { recursive: true });
    fs.writeFileSync(path.join(backupDir, 'rules.md'), '# Backup rules\n', 'utf8');
    const autoAmbig = resolveState({ repoDir: repo, env, homeDir: base });
    assert.equal(autoAmbig.activeMode, 'external');
    assert.equal(autoAmbig.state, 'broken');
    assert.ok(autoAmbig.reasons.some(r => r.includes('Multiple distinct Git remotes')));
    // Explicit --external-dir without --remote must also fail closed when remotes are ambiguous
    const explicitDirAmbig = resolveState({ repoDir: repo, externalDir: extDirClone, env, homeDir: base });
    assert.equal(explicitDirAmbig.state, 'broken');
    assert.ok(explicitDirAmbig.reasons.some(r => r.includes('Multiple distinct Git remotes')));
    const explicitRemote = resolveState({ repoDir: repo, external: true, remote: 'backup', env, homeDir: base });
    assert.equal(explicitRemote.state, 'ready', explicitRemote.reasons.join('; '));
    assert.equal(explicitRemote.repo.repoId, 'github.com/backup-org/sample-app');

    // Dormant multi-remote bindings must still surface unretired external prep/ drafts when preferred remote is unbound (R9-5)
    fs.mkdirSync(path.join(repo, '.truth-lines'), { recursive: true });
    fs.copyFileSync(
      path.join(REPO_ROOT, 'skills/truth-lines/assets/templates/truth-lines.gitignore'),
      path.join(repo, '.truth-lines/.gitignore')
    );
    runGit(repo, ['add', '.truth-lines/.gitignore']);
    const dormantMulti = resolveState({ repoDir: repo, env, homeDir: base });
    assert.equal(dormantMulti.activeMode, 'in-repo');
    assert.equal(dormantMulti.state, 'ready', dormantMulti.reasons.join('; '));
    assert.equal(dormantMulti.external.dormant, true);
    assert.equal(dormantMulti.external.unretiredPrepDrafts.status, 'present');
    assert.ok(
      dormantMulti.external.unretiredPrepDrafts.files.some(f => f.endsWith('/prep/spec.md')),
      `Expected dormant multi-remote draft, got: ${JSON.stringify(dormantMulti.external.unretiredPrepDrafts)}`
    );
    runGit(repo, ['rm', '-rf', '-q', '--cached', '.truth-lines']);
    fs.rmSync(path.join(repo, '.truth-lines'), { recursive: true, force: true });

    // Special remote name '__proto__' must NOT be lost in remote map (B05)
    const protoRepo = path.join(base, 'proto-remote-repo');
    fs.mkdirSync(protoRepo, { recursive: true });
    initGitRepo(protoRepo);
    runGit(protoRepo, ['remote', 'add', 'origin', 'https://github.com/example-org/proto-a.git']);
    runGit(protoRepo, ['remote', 'add', '__proto__', 'https://github.com/example-org/proto-b.git']);
    const protoRes = resolveState({ repoDir: protoRepo, external: true, env, homeDir: base });
    assert.equal(protoRes.state, 'broken');
    assert.equal(protoRes.repo.remoteAmbiguous, true);
    assert.equal(protoRes.repo.candidateRepoIds.length, 2);
    const protoSelected = resolveState({ repoDir: protoRepo, external: true, remote: '__proto__', env, homeDir: base });
    assert.equal(protoSelected.state, 'ready', protoSelected.reasons.join('; '));
    assert.equal(protoSelected.repo.repoId, 'github.com/example-org/proto-b');

    // 7b. Non-Git --remote and conflicting mode flags fail closed; CLI rejects duplicate options
    const nonGitDir = path.join(base, 'non-git-dir');
    fs.mkdirSync(nonGitDir, { recursive: true });
    assert.throws(
      () => resolveState({ repoDir: nonGitDir, remote: 'origin', env, homeDir: base }),
      /cannot be used outside a Git repository/
    );
    for (const conflictOpts of [
      { inRepo: true, external: true },
      { inRepo: true, externalDir: extDir },
      { inRepo: true, workspaceDir: extDir },
    ]) {
      assert.throws(
        () => resolveState({ repoDir: repo, ...conflictOpts, env, homeDir: base }),
        /--in-repo cannot be combined/
      );
    }
    const conflictCli = spawnSync(process.execPath, [RESOLVE_STATE_CLI, '--repo', repo, '--in-repo', '--external'], {
      encoding: 'utf8',
      env,
    });
    assert.equal(conflictCli.status, 1);
    assert.match(conflictCli.stderr, /--in-repo cannot be combined/);
    for (const dupArgs of [
      ['--repo', repo, '--repo', repo],
      ['--repo', repo, '--external-dir', extDir, '--external-dir', extDirClone],
      ['--repo', repo, '--verify-inputs-hash', '0000000000000000', '--verify-inputs-hash', '1111111111111111'],
    ]) {
      const dupRun = spawnSync(process.execPath, [RESOLVE_STATE_CLI, ...dupArgs], { encoding: 'utf8', env });
      assert.equal(dupRun.status, 1, `Expected exit 1 for duplicate args: ${dupArgs.join(' ')}`);
      assert.match(dupRun.stderr, /Duplicate option/);
    }

    // 8. Sandbox read denial (chmod 0o000 on POSIX non-root) -> state: 'blocked' even on default XDG auto-detect, and dormant blocked prep inventory
    if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
      const lockedParent = path.join(base, 'locked-ext-home');
      fs.mkdirSync(lockedParent, { recursive: true });
      fs.chmodSync(lockedParent, 0o000);
      try {
        // Explicit TRUTH_LINES_HOME + --external
        const blockedRes = resolveState({
          repoDir: repo,
          external: true,
          remote: 'origin',
          env: makeNonVolEnv({ TRUTH_LINES_HOME: lockedParent, HOME: base, XDG_CONFIG_HOME: base }),
          homeDir: base,
        });
        assert.equal(blockedRes.state, 'blocked');
        assert.equal(blockedRes.external.safety.sandboxBlocked, true);

        // Auto-detect with default XDG_CONFIG_HOME blocked (no TRUTH_LINES_HOME, no --external) MUST fail closed as blocked (never ready)
        const autoBlocked = resolveState({
          repoDir: repo,
          remote: 'origin',
          env: makeNonVolEnv({ HOME: lockedParent, XDG_CONFIG_HOME: lockedParent }),
          homeDir: lockedParent,
        });
        assert.equal(autoBlocked.activeMode, 'external');
        assert.equal(autoBlocked.state, 'blocked');

        // In-repo mode wins when tracked .truth-lines/ exists, while still surfacing external.unretiredPrepDrafts.status === 'blocked'
        fs.mkdirSync(path.join(repo, '.truth-lines'), { recursive: true });
        fs.copyFileSync(
          path.join(REPO_ROOT, 'skills/truth-lines/assets/templates/truth-lines.gitignore'),
          path.join(repo, '.truth-lines/.gitignore')
        );
        runGit(repo, ['add', '.truth-lines/.gitignore']);
        const dormantBlocked = resolveState({
          repoDir: repo,
          remote: 'origin',
          env: makeNonVolEnv({ HOME: lockedParent, XDG_CONFIG_HOME: lockedParent }),
          homeDir: lockedParent,
        });
        assert.equal(dormantBlocked.activeMode, 'in-repo');
        assert.equal(dormantBlocked.state, 'ready', dormantBlocked.reasons.join('; '));
        assert.equal(dormantBlocked.external.unretiredPrepDrafts.status, 'blocked');

        // Explicit --in-repo skips out-of-repo external probes (including multi-remote binding probes) even under 0o000 HOME/XDG_CONFIG_HOME
        for (const opts of [
          {
            label: 'tracked .truth-lines with explicit remote',
            remote: 'origin',
            env: makeNonVolEnv({ HOME: lockedParent, XDG_CONFIG_HOME: lockedParent }),
            homeDir: lockedParent,
          },
          {
            label: 'tracked .truth-lines with multi-remote auto-selection',
            remote: undefined,
            env: makeNonVolEnv({ HOME: lockedParent, XDG_CONFIG_HOME: lockedParent, TRUTH_LINES_HOME: lockedParent }),
            homeDir: lockedParent,
          },
        ]) {
          const explicitInRepo = resolveState({
            repoDir: repo,
            inRepo: true,
            remote: opts.remote,
            env: opts.env,
            homeDir: opts.homeDir,
          });
          assert.equal(explicitInRepo.activeMode, 'in-repo', opts.label);
          assert.equal(explicitInRepo.state, 'ready', `${opts.label}: ${explicitInRepo.reasons.join('; ')}`);
          assert.equal(explicitInRepo.external.safety.sandboxBlocked, false, opts.label);
          assert.equal(explicitInRepo.external.unretiredPrepDrafts.status, 'none', opts.label);
          assert.equal(explicitInRepo.external.dormant, false, opts.label);
          assert.equal(explicitInRepo.external.bindingPresent, false, opts.label);
        }

        runGit(repo, ['rm', '-rf', '-q', '--cached', '.truth-lines']);
        fs.rmSync(path.join(repo, '.truth-lines'), { recursive: true, force: true });

        // Zero-config repo (no .truth-lines/) with explicit --in-repo also stays ready without probing locked external paths
        const explicitInRepoZeroCfg = resolveState({
          repoDir: repo,
          inRepo: true,
          env: makeNonVolEnv({ HOME: lockedParent, XDG_CONFIG_HOME: lockedParent }),
          homeDir: lockedParent,
        });
        assert.equal(explicitInRepoZeroCfg.activeMode, 'in-repo');
        assert.equal(explicitInRepoZeroCfg.state, 'ready', explicitInRepoZeroCfg.reasons.join('; '));
        assert.equal(explicitInRepoZeroCfg.external.safety.sandboxBlocked, false);
        assert.equal(explicitInRepoZeroCfg.external.unretiredPrepDrafts.status, 'none');
        assert.equal(explicitInRepoZeroCfg.external.dormant, false);
        assert.equal(explicitInRepoZeroCfg.external.bindingPresent, false);
      } finally {
        fs.chmodSync(lockedParent, 0o700);
      }
    }
  });

  it('drains large JSON CLI stdout completely over a delayed pipe without truncation', async () => {
    const base = makePersistDir('.tl-pipe-');
    const repo = path.join(base, 'repo');
    const largePrep = path.join(base, 'large-prep');
    const tlHome = path.join(base, 'tl-home');
    fs.mkdirSync(repo, { recursive: true });
    fs.mkdirSync(largePrep, { recursive: true });
    fs.mkdirSync(tlHome, { recursive: true });
    initGitRepo(repo);
    for (let i = 0; i < 900; i += 1) {
      fs.writeFileSync(path.join(largePrep, `spec-${String(i).padStart(4, '0')}.md`), `# Spec ${i}\n`, 'utf8');
    }
    const env = makeNonVolEnv({ TRUTH_LINES_HOME: tlHome, HOME: base, XDG_CONFIG_HOME: base });

    const runDelayedPipe = args =>
      new Promise((resolve, reject) => {
        const child = spawn(process.execPath, [RESOLVE_STATE_CLI, ...args], {
          env,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        const chunks = [];
        let stderr = '';
        child.stderr.on('data', d => {
          stderr += d.toString('utf8');
        });
        // Pause stdout briefly to simulate backpressure on a >64KB piped payload
        child.stdout.pause();
        setTimeout(() => {
          child.stdout.on('data', d => chunks.push(d));
          child.stdout.resume();
        }, 40);
        child.on('error', reject);
        child.on('close', code => {
          resolve({ code, stdout: Buffer.concat(chunks).toString('utf8'), stderr });
        });
      });

    const normal = await runDelayedPipe(['--repo', repo, '--external', '--prep-dir', largePrep]);
    assert.equal(normal.code, 0, normal.stderr);
    assert.ok(normal.stdout.length > 70000, `Expected >70KB payload, got ${normal.stdout.length}`);
    const parsedNormal = JSON.parse(normal.stdout);
    assert.equal(parsedNormal.prepInputs.files.length, 900);

    const verified = await runDelayedPipe([
      '--repo',
      repo,
      '--external',
      '--prep-dir',
      largePrep,
      '--verify-inputs-hash',
      parsedNormal.inputs_hash,
    ]);
    assert.equal(verified.code, 0, verified.stderr);
    const parsedVerified = JSON.parse(verified.stdout);
    assert.equal(parsedVerified.matched, true);
    assert.equal(parsedVerified.prepInputs.files.length, 900);
  });

  it('fails closed on stale/malformed .git gitfiles and corrupt .git directories without breaking genuine non-Git directories', () => {
    const base = makePersistDir('.tl-broken-git-');
    const tlHome = path.join(base, 'tl-home');
    fs.mkdirSync(tlHome, { recursive: true });
    const env = makeNonVolEnv({ TRUTH_LINES_HOME: tlHome, HOME: base, XDG_CONFIG_HOME: base });

    // 1. Genuine non-Git directory remains ready in both in-repo and external modes
    const plainDir = path.join(base, 'plain-non-git');
    fs.mkdirSync(plainDir, { recursive: true });
    const plainInRepo = resolveState({ repoDir: plainDir, env, homeDir: base });
    assert.equal(plainInRepo.state, 'ready', plainInRepo.reasons.join('; '));
    assert.equal(plainInRepo.repo.isGitRepo, false);
    const plainExt = resolveState({ repoDir: plainDir, external: true, env, homeDir: base });
    assert.equal(plainExt.state, 'ready', plainExt.reasons.join('; '));
    assert.equal(plainExt.repo.isGitRepo, false);

    // 2. Stale/dangling .git gitfile (moved/deleted parent worktree) + nested subdirectory fail closed in both modes
    const staleWt = path.join(base, 'stale-wt');
    const staleSub = path.join(staleWt, 'src/nested');
    fs.mkdirSync(staleSub, { recursive: true });
    fs.writeFileSync(path.join(staleWt, '.git'), `gitdir: ${path.join(base, 'deleted-main/.git/worktrees/stale-wt')}\n`, 'utf8');
    for (const target of [staleWt, staleSub]) {
      for (const external of [false, true]) {
        const res = resolveState({ repoDir: target, external, env, homeDir: base });
        assert.equal(res.state, 'broken', `Expected broken for stale gitfile (${target}, external=${external})`);
        assert.ok(res.reasons.some(r => /git rev-parse|not a git repository/i.test(r)), res.reasons.join('; '));
      }
    }

    // 3. Malformed .git gitfile fails closed
    const badGitfile = path.join(base, 'malformed-gitfile');
    fs.mkdirSync(badGitfile, { recursive: true });
    fs.writeFileSync(path.join(badGitfile, '.git'), 'not-a-valid-gitfile\n', 'utf8');
    const badRes = resolveState({ repoDir: badGitfile, external: true, env, homeDir: base });
    assert.equal(badRes.state, 'broken');
    assert.ok(badRes.reasons.some(r => /git rev-parse|gitfile/i.test(r)), badRes.reasons.join('; '));

    // 4. Corrupt/empty .git/ directory (missing HEAD) + nested subdirectory fail closed in both modes
    const emptyGitDir = path.join(base, 'empty-git-dir');
    const emptyGitSub = path.join(emptyGitDir, 'pkg');
    fs.mkdirSync(path.join(emptyGitDir, '.git'), { recursive: true });
    fs.mkdirSync(emptyGitSub, { recursive: true });
    for (const target of [emptyGitDir, emptyGitSub]) {
      for (const external of [false, true]) {
        const res = resolveState({ repoDir: target, external, env, homeDir: base });
        assert.equal(res.state, 'broken', `Expected broken for empty .git/ (${target}, external=${external})`);
        assert.ok(res.reasons.some(r => /Corrupt or unreadable Git metadata/i.test(r)), res.reasons.join('; '));
      }
    }

    // 5. Corrupt .git/ with invalid HEAD fails closed
    const corruptHeadDir = path.join(base, 'corrupt-head-dir');
    fs.mkdirSync(path.join(corruptHeadDir, '.git/objects'), { recursive: true });
    fs.mkdirSync(path.join(corruptHeadDir, '.git/refs'), { recursive: true });
    fs.writeFileSync(path.join(corruptHeadDir, '.git/HEAD'), 'garbage\n', 'utf8');
    const corruptHeadRes = resolveState({ repoDir: corruptHeadDir, env, homeDir: base });
    assert.equal(corruptHeadRes.state, 'broken');
    assert.ok(corruptHeadRes.reasons.some(r => /Corrupt or unreadable Git metadata/i.test(r)), corruptHeadRes.reasons.join('; '));

    // 6. Dangling symlink .git fails closed on POSIX
    if (process.platform !== 'win32') {
      const symGitDir = path.join(base, 'dangling-sym-git');
      fs.mkdirSync(symGitDir, { recursive: true });
      fs.symlinkSync(path.join(base, 'missing-git-target'), path.join(symGitDir, '.git'));
      const symRes = resolveState({ repoDir: symGitDir, external: true, env, homeDir: base });
      assert.equal(symRes.state, 'broken');
      assert.ok(symRes.reasons.some(r => /Corrupt or unreadable Git metadata/i.test(r)), symRes.reasons.join('; '));
    }

    // 7. External workspace directory placed under a broken .git directory fails closed on enclosing-repo containment check
    const validRepo = path.join(base, 'valid-repo');
    fs.mkdirSync(validRepo, { recursive: true });
    initGitRepo(validRepo);
    const brokenExtHolder = path.join(base, 'broken-ext-holder');
    fs.mkdirSync(path.join(brokenExtHolder, '.git'), { recursive: true });
    const extUnderBroken = path.join(brokenExtHolder, 'ext-ws');
    fs.mkdirSync(extUnderBroken, { recursive: true });
    const unsafeExtRes = resolveState({ repoDir: validRepo, externalDir: extUnderBroken, env, homeDir: base });
    assert.equal(unsafeExtRes.state, 'broken');
    assert.equal(unsafeExtRes.external.safety.safe, false);
    assert.equal(unsafeExtRes.external.safety.reason, 'unsafe_external_dir');

    // 8. Broken .git/ or dangling .git symlink nested inside a VALID enclosing Git repository must fail closed (never inherit parent repo)
    const outerRepo = path.join(base, 'outer-valid-repo');
    fs.mkdirSync(outerRepo, { recursive: true });
    initGitRepo(outerRepo);
    const validSub = path.join(outerRepo, 'packages/app');
    fs.mkdirSync(validSub, { recursive: true });
    const validSubRes = resolveState({ repoDir: validSub, env, homeDir: base });
    assert.equal(validSubRes.state, 'ready', validSubRes.reasons.join('; '));
    assert.equal(validSubRes.repo.isGitRepo, true);
    assert.equal(validSubRes.repo.gitTop, fs.realpathSync.native(outerRepo));

    const validNestedRepo = path.join(outerRepo, 'nested-valid');
    fs.mkdirSync(validNestedRepo, { recursive: true });
    initGitRepo(validNestedRepo);
    const validNestedRes = resolveState({ repoDir: validNestedRepo, env, homeDir: base });
    assert.equal(validNestedRes.state, 'ready', validNestedRes.reasons.join('; '));
    assert.equal(validNestedRes.repo.isGitRepo, true);
    assert.equal(validNestedRes.repo.gitTop, fs.realpathSync.native(validNestedRepo));

    const nestedEmptyGit = path.join(outerRepo, 'nested-empty-git');
    const nestedEmptySrc = path.join(nestedEmptyGit, 'src');
    fs.mkdirSync(path.join(nestedEmptyGit, '.git'), { recursive: true });
    fs.mkdirSync(nestedEmptySrc, { recursive: true });
    for (const target of [nestedEmptyGit, nestedEmptySrc]) {
      for (const external of [false, true]) {
        const res = resolveState({ repoDir: target, external, env, homeDir: base });
        assert.equal(res.state, 'broken', `Expected broken for nested empty .git/ inside valid parent (${target}, external=${external})`);
        assert.ok(res.reasons.some(r => /Corrupt or unreadable Git metadata/i.test(r)), res.reasons.join('; '));
      }
    }

    const nestedCorruptHead = path.join(outerRepo, 'nested-corrupt-head');
    fs.mkdirSync(path.join(nestedCorruptHead, '.git/objects'), { recursive: true });
    fs.mkdirSync(path.join(nestedCorruptHead, '.git/refs'), { recursive: true });
    fs.writeFileSync(path.join(nestedCorruptHead, '.git/HEAD'), 'garbage\n', 'utf8');
    const nestedCorruptRes = resolveState({ repoDir: nestedCorruptHead, external: true, env, homeDir: base });
    assert.equal(nestedCorruptRes.state, 'broken');
    assert.ok(nestedCorruptRes.reasons.some(r => /Corrupt or unreadable Git metadata/i.test(r)), nestedCorruptRes.reasons.join('; '));

    if (process.platform !== 'win32') {
      const nestedSymGit = path.join(outerRepo, 'nested-dangling-sym');
      const nestedSymSrc = path.join(nestedSymGit, 'src');
      fs.mkdirSync(nestedSymSrc, { recursive: true });
      fs.symlinkSync(path.join(base, 'missing-nested-git'), path.join(nestedSymGit, '.git'));
      const nestedSymRes = resolveState({ repoDir: nestedSymSrc, env, homeDir: base });
      assert.equal(nestedSymRes.state, 'broken');
      assert.ok(nestedSymRes.reasons.some(r => /Corrupt or unreadable Git metadata/i.test(r)), nestedSymRes.reasons.join('; '));
    }

    // External workspace placed under broken nested .git inside an unrelated enclosing Git repo must fail closed
    const extUnderNestedBroken = path.join(nestedEmptyGit, 'ext-ws');
    fs.mkdirSync(extUnderNestedBroken, { recursive: true });
    const unsafeNestedExt = resolveState({ repoDir: validRepo, externalDir: extUnderNestedBroken, env, homeDir: base });
    assert.equal(unsafeNestedExt.state, 'broken');
    assert.equal(unsafeNestedExt.external.safety.safe, false);
    assert.equal(unsafeNestedExt.external.safety.reason, 'unsafe_external_dir');

    if (process.platform !== 'win32') {
      const outerTrailingSpace = path.join(base, 'outer-space ');
      const spaceNestedBroken = path.join(outerTrailingSpace, 'nested-empty');
      const spaceExtWs = path.join(spaceNestedBroken, 'ext-ws');
      fs.mkdirSync(outerTrailingSpace, { recursive: true });
      initGitRepo(outerTrailingSpace);
      fs.mkdirSync(path.join(spaceNestedBroken, '.git'), { recursive: true });
      fs.mkdirSync(spaceExtWs, { recursive: true });
      const spaceUnsafeExt = resolveState({ repoDir: validRepo, externalDir: spaceExtWs, env, homeDir: base });
      assert.equal(spaceUnsafeExt.state, 'broken');
      assert.equal(spaceUnsafeExt.external.safety.safe, false);
      assert.equal(spaceUnsafeExt.external.safety.reason, 'unsafe_external_dir');
    }
  });
});
