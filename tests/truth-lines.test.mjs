import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it, mock } from 'node:test';
import { fileURLToPath } from 'node:url';

import checkRollback from '../.ofidd/scripts/rollback-check.mjs';
import { computeSnapshotHash } from '../skills/truth-lines/scripts/snapshot-hash.mjs';
import { canonicalFileId, verifyRepo } from '../scripts/verify-hygiene.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SNAPSHOT_CLI = path.join(REPO_ROOT, 'skills/truth-lines/scripts/snapshot-hash.mjs');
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
  fs.copyFileSync(path.join(REPO_ROOT, 'trust-gates.json'), path.join(dst, 'trust-gates.json'));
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
      fs.writeFileSync(refFile, `${origRef}\nLegacy ref: iplex\n`, 'utf8');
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
      fs.writeFileSync(harnessFile, `${origHarness}\nCompare against HEAD directly.\n`, 'utf8');
      assert.ok(verifyRepo(dir).errors.some(e => e.includes('tool/host neutrality')));
      fs.writeFileSync(harnessFile, origHarness, 'utf8');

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
          ["const cfg = require('./#/../../../../trust-gates.json');\nconsole.log(cfg);\n", 'relative import escapes'],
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

    const manifestHit = checkRollback({ files: ['.claude-plugin/plugin.json'] });
    assert.equal(manifestHit.required, true);
    assert.ok(manifestHit.reasons.length >= 1);
  });
});
