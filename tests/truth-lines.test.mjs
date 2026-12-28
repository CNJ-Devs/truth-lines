import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import checkRollback from '../.ofidd/scripts/rollback-check.mjs';
import { computeSnapshotHash } from '../skills/truth-lines/scripts/snapshot-hash.mjs';
import { verifyRepo } from '../scripts/verify-hygiene.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SNAPSHOT_CLI = path.join(REPO_ROOT, 'skills/truth-lines/scripts/snapshot-hash.mjs');
const HYGIENE_CLI = path.join(REPO_ROOT, 'scripts/verify-hygiene.mjs');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initGitRepo(dir) {
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir });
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
      execFileSync('git', ['add', '.'], { cwd: dir });
      execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });
      const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();

      const clean1 = computeSnapshotHash({ repo: dir });
      const clean2 = computeSnapshotHash({ repo: dir });
      assert.equal(clean1.snapshot_hash, clean2.snapshot_hash);
      assert.equal(clean1.unborn_head, false);
      assert.equal(clean1.dirty, false);
      assert.equal(clean1.base_commit, baseSha);

      // Raw CRLF byte change must invalidate snapshot even when core.autocrlf=input leaves git status clean
      execFileSync('git', ['config', 'core.autocrlf', 'input'], { cwd: dir });
      fs.writeFileSync(path.join(dir, 'app.js'), 'export const x = 1;\r\n', 'utf8');
      const crlfHash = computeSnapshotHash({ repo: dir });
      assert.notEqual(crlfHash.snapshot_hash, clean1.snapshot_hash);
      fs.writeFileSync(path.join(dir, 'app.js'), 'export const x = 1;\n', 'utf8');
      assert.equal(computeSnapshotHash({ repo: dir }).snapshot_hash, clean1.snapshot_hash);

      // Presentation-only diff.context change must NOT invalidate snapshot hash
      execFileSync('git', ['config', 'diff.context', '0'], { cwd: dir });
      assert.equal(computeSnapshotHash({ repo: dir, base: baseSha }).snapshot_hash, clean1.snapshot_hash);

      // Replacing a tracked directory with a regular file (ENOTDIR on deleted descendant) must hash cleanly
      fs.rmSync(path.join(dir, 'nested'), { recursive: true, force: true });
      fs.writeFileSync(path.join(dir, 'nested'), 'now-a-file\n', 'utf8');
      const dirToFile = computeSnapshotHash({ repo: dir });
      assert.notEqual(dirToFile.snapshot_hash, clean1.snapshot_hash);
      fs.unlinkSync(path.join(dir, 'nested'));
      execFileSync('git', ['checkout', '--', 'nested'], { cwd: dir });

      // Unstaged edit -> staged edit -> commit against fixed --base all produce distinct hashes
      fs.writeFileSync(path.join(dir, 'app.js'), 'export const x = 2;\n', 'utf8');
      const unstaged = computeSnapshotHash({ repo: dir });
      assert.notEqual(unstaged.snapshot_hash, clean1.snapshot_hash);
      assert.equal(unstaged.dirty, true);

      execFileSync('git', ['add', 'app.js'], { cwd: dir });
      const staged = computeSnapshotHash({ repo: dir });
      assert.notEqual(staged.snapshot_hash, unstaged.snapshot_hash);

      const stagedAgainstBase = computeSnapshotHash({ repo: dir, base: baseSha });
      execFileSync('git', ['commit', '-q', '-m', 'update'], { cwd: dir });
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
      execFileSync('git', ['add', 'a.txt'], { cwd: dir });
      execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });

      const first = spawnSync(process.execPath, [SNAPSHOT_CLI, '--repo', dir], { encoding: 'utf8' });
      assert.equal(first.status, 0);
      const parsed = JSON.parse(first.stdout);
      assert.match(parsed.snapshot_hash, /^[0-9a-f]{16}$/);

      if (process.platform !== 'win32') {
        const cliLink = path.join(linkDir, 'snapshot-link.mjs');
        fs.symlinkSync(SNAPSHOT_CLI, cliLink);
        const viaLink = spawnSync(
          process.execPath,
          [cliLink, '--repo', dir, '--verify-hash', parsed.snapshot_hash],
          { encoding: 'utf8' }
        );
        assert.equal(viaLink.status, 0);
        assert.equal(JSON.parse(viaLink.stdout).matched, true);
      }

      fs.writeFileSync(path.join(dir, 'a.txt'), 'mutated\n', 'utf8');
      const changed = spawnSync(
        process.execPath,
        [SNAPSHOT_CLI, '--repo', dir, '--verify-hash', parsed.snapshot_hash],
        { encoding: 'utf8' }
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
        const res = spawnSync(process.execPath, [SNAPSHOT_CLI, ...badArgs], { encoding: 'utf8' });
        assert.equal(res.status, 1, `Expected exit 1 for args: ${badArgs.join(' ')}`);
      }

      const nonGit = makeTempDir('tl-nongit-');
      try {
        const ng = spawnSync(process.execPath, [SNAPSHOT_CLI, '--repo', nonGit], { encoding: 'utf8' });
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
      execFileSync('git', ['add', '.'], { cwd: dir });
      execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: dir });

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
      execFileSync('git', ['config', 'diff.external', '/nonexistent/ext-diff-tool'], { cwd: dir });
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
      execFileSync('git', ['add', 'lib.txt'], { cwd: subSrc });
      execFileSync('git', ['commit', '-q', '-m', 'sub init'], { cwd: subSrc });

      initGitRepo(parent);
      execFileSync('git', ['-c', 'protocol.file.allow=always', 'submodule', 'add', '-q', subSrc, 'vendor/sub'], {
        cwd: parent,
      });
      execFileSync('git', ['commit', '-q', '-m', 'add submodule'], { cwd: parent });

      const clean = computeSnapshotHash({ repo: parent });
      assert.equal(clean.submodule_count, 1);

      // Tracked raw CRLF edit inside submodule with core.autocrlf=input invalidates hash
      execFileSync('git', ['config', 'core.autocrlf', 'input'], { cwd: path.join(parent, 'vendor/sub') });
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
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: subDir });
      execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: subDir });
      fs.writeFileSync(path.join(subDir, 'lib.txt'), 'v3\n', 'utf8');
      execFileSync('git', ['add', 'lib.txt'], { cwd: subDir });
      execFileSync('git', ['commit', '-q', '-m', 'sub v3'], { cwd: subDir });
      execFileSync('git', ['add', 'vendor/sub'], { cwd: parent });
      const stagedGitlink = computeSnapshotHash({ repo: parent });
      assert.equal(stagedGitlink.dirty, true);
      assert.notEqual(stagedGitlink.snapshot_hash, clean.snapshot_hash);
      execFileSync('git', ['reset', '--hard', '-q', 'HEAD'], { cwd: parent });
      execFileSync('git', ['checkout', '-q', 'HEAD~1'], { cwd: subDir });

      // Replacing a tracked submodule with a dangling symlink must distinguish distinct link targets
      if (process.platform !== 'win32') {
        fs.rmSync(subDir, { recursive: true, force: true });
        fs.symlinkSync('dangling-target-a', subDir);
        const symA = computeSnapshotHash({ repo: parent });
        assert.notEqual(symA.snapshot_hash, clean.snapshot_hash);
        fs.unlinkSync(subDir);
        fs.symlinkSync('dangling-target-b', subDir);
        const symB = computeSnapshotHash({ repo: parent });
        assert.notEqual(symB.snapshot_hash, symA.snapshot_hash);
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
        const run = spawnSync(process.execPath, [cliLink, REPO_ROOT], { encoding: 'utf8' });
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

      // 1. Privacy leaks & case-sensitive false-positive guards
      const refFile = path.join(dir, 'skills/truth-lines/references/basis-practice.md');
      const origRef = fs.readFileSync(refFile, 'utf8');
      fs.writeFileSync(refFile, `${origRef}\nRoute \`/users/123\` avoids head-of-line blocking.\n`, 'utf8');
      assert.equal(verifyRepo(dir).ok, true);
      for (const homePath of ['/Users/alice/dev', '/Users/李/dev', '/home/alice/dev', 'C:\\users\\alice\\dev']) {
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

      // 5. Tool/host/VCS neutrality in references/, harness/, and assets/templates/
      fs.writeFileSync(refFile, `${origRef}\nUse git status here.\n`, 'utf8');
      assert.ok(verifyRepo(dir).errors.some(e => e.includes('tool/host neutrality')));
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
        const cliRes = spawnSync(process.execPath, ['--stack-size=256', HYGIENE_CLI, dir], { encoding: 'utf8' });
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
          ["const x = globalThis?.require('lodash');\nconsole.log(x);\n", 'third-party import'],
          ["import { createRequire } from 'node:module';\nconst load = createRequire(import.meta.url);\nexport const y = load('yaml');\n", 'node:module loader import forbidden'],
          ["await import('node:module');\n", 'node:module loader import forbidden'],
          ["const m = process.getBuiltinModule('node:module');\nconsole.log(m);\n", 'dynamic module loader API (getBuiltinModule)'],
          ["const g = process['getBuiltinModule'];\nconsole.log(g('module'));\n", 'dynamic module loader API (getBuiltinModule)'],
          ["const { getBuiltinModule: g } = process;\nconsole.log(g('module'));\n", 'dynamic module loader API (getBuiltinModule)'],
          ["const { ['getBuiltinModule']: g } = process;\nconsole.log(g('module'));\n", 'dynamic module loader API (getBuiltinModule)'],
          ["import { getBuiltinModule as builtin } from 'node:process';\nexport const y = builtin('module');\n", 'dynamic module loader API (getBuiltinModule)'],
          ["const g = process['getBuiltin' + 'Module'];\nconsole.log(g('module'));\n", 'dynamic module loader API (getBuiltinModule)'],
          ["const g = process[`${'getBuiltin'}Module`];\nconsole.log(g('module'));\n", 'dynamic module loader API (getBuiltinModule)'],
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

      // 10. SKILL.md YAML 1.2 frontmatter validation (aliases, tags, NUL, decoded privacy) + skill containment
      const skillFile = path.join(dir, 'skills/truth-lines/SKILL.md');
      const origSkill = fs.readFileSync(skillFile, 'utf8');
      const aliasBombFm =
        'a: &a [x,x,x,x,x,x,x,x,x,x]\nb: &b [*a,*a,*a,*a,*a,*a,*a,*a,*a,*a]\nc: &c [*b,*b,*b,*b,*b,*b,*b,*b,*b,*b]\nname: truth-lines\ndescription: Valid long enough description text here';
      for (const badSkill of [
        origSkill.replace(/^description:[\s\S]*?(?=\n---)/m, 'description: ""\ndescription: Valid description text that is long enough'),
        origSkill.replace(/^name: truth-lines$/m, '&n name: wrong\n*n : truth-lines'),
        origSkill.replace(/^name: truth-lines$/m, 'name: truth-lines\n  staging'),
        origSkill.replace(/^name: truth-lines$/m, 'name: truth-lines\u00a0#staging'),
        origSkill.replace(/^name: truth-lines$/m, 'name: "truth-\\U00110000lines"'),
        origSkill.replace(/^description:[\s\S]*?(?=\n---)/m, 'description:release-notes-v1: some extra notes'),
        origSkill.replace(/^description:[\s\S]*?(?=\n---)/m, 'description: >- # comment only, not a real description'),
        origSkill.replace(/^description:[\s\S]*?(?=\n---)/m, 'description: >-\u00a0# malformed block header comment'),
        origSkill.replace(/^description:[\s\S]*?(?=\n---)/m, 'description: |3-\n  Only two spaces of indentation here.'),
        origSkill.replace(/^description:[\s\S]*?(?=\n---)/m, `description: ${'\u0085'.repeat(20)}`),
        origSkill.replace(/^description:[\s\S]*?(?=\n---)/m, 'description: "Sufficiently long quoted description with \\uD800 surrogate"'),
        origSkill.replace(/^description:[\s\S]*?(?=\n---)/m, 'description: Valid description containing \u0000 nul byte'),
        origSkill.replace(/^description:[\s\S]*?(?=\n---)/m, 'description: Valid description containing \u0081 c1 control'),
        origSkill.replace(/^description:[\s\S]*?(?=\n---)/m, 'description: *missing'),
        origSkill.replace(/^name: truth-lines[\s\S]*?(?=\n---)/m, aliasBombFm),
        origSkill.replace(/^description:[\s\S]*?(?=\n---)/m, 'description: !custom Valid description text that is long enough'),
        origSkill.replace(/^description:[\s\S]*?(?=\n---)/m, 'description: "Review code from C:\\\\Users\\\\alice\\\\Documents safely"'),
        origSkill.replace(/^name: truth-lines[\s\S]*?(?=\n---)/m, ''),
        origSkill.replace(/^name: truth-lines[\s\S]*?(?=\n---)/m, '# comment only'),
        origSkill.replace(/^name: truth-lines[\s\S]*?(?=\n---)/m, 'null'),
        origSkill.replace(/^name: truth-lines[\s\S]*?(?=\n---)/m, '~'),
        `${origSkill.replace(/^---\n[\s\S]*?\n---/, '---\nname: truth-lines\ndescription: Valid long enough description text here\nextra: !!set {"C:\\\\Users\\\\alice\\\\dev": null}\n---')}`,
      ]) {
        fs.writeFileSync(skillFile, badSkill, 'utf8');
        const rSkill = verifyRepo(dir);
        assert.equal(rSkill.ok, false, 'Expected malformed or leaking SKILL.md YAML frontmatter to fail closed without throwing');
      }
      // YAML 1.2.2 §5.1 allows literal DEL (U+007F) inside double-quoted scalars
      fs.writeFileSync(
        skillFile,
        origSkill.replace(/^description:[\s\S]*?(?=\n---)/m, 'description: "Valid long enough description with \x7f DEL allowed in double quotes"'),
        'utf8'
      );
      assert.equal(verifyRepo(dir).ok, true);
      fs.writeFileSync(skillFile, `${origSkill}\nSee [root](../../README.md).\n`, 'utf8');
      assert.ok(verifyRepo(dir).errors.some(e => e.includes('escapes self-contained')));
      fs.writeFileSync(skillFile, origSkill, 'utf8');

      // 11. Manifests, plugin skills entries (regular/contained SKILL.md), duplicate JSON keys, decoded privacy, root lockfile parity, and effective .gitignore
      const pluginFile = path.join(dir, '.claude-plugin/plugin.json');
      const origPlugin = fs.readFileSync(pluginFile, 'utf8');
      for (const badSkillEntry of ['./skills/missing', 42]) {
        const badPlugin = JSON.parse(origPlugin);
        badPlugin.skills.push(badSkillEntry);
        fs.writeFileSync(pluginFile, JSON.stringify(badPlugin, null, 2), 'utf8');
        assert.equal(verifyRepo(dir).ok, false, `Expected plugin.json to reject invalid skill entry ${JSON.stringify(badSkillEntry)}`);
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
        fs.writeFileSync(marketFile, origMarket.replace('"0.1.0"', JSON.stringify(badVer)), 'utf8');
        assert.ok(verifyRepo(dir).errors.some(e => e.includes('valid semver version')), `Expected semver failure for ${badVer}`);
      }
      fs.writeFileSync(marketFile, origMarket.replace('"0.1.0"', '"9.9.9"'), 'utf8');
      assert.ok(verifyRepo(dir).errors.some(e => e.includes('Plugin version mismatch')));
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
      // Root-anchored /.ofidd/ must still be caught when invoked from a subdirectory with polluted GIT_DIR / GIT_WORK_TREE
      fs.writeFileSync(giFile, '/node_modules/\n/.ofidd/\n', 'utf8');
      const subRun = spawnSync(process.execPath, [HYGIENE_CLI, '..'], {
        cwd: path.join(dir, 'skills'),
        encoding: 'utf8',
        env: { ...process.env, GIT_DIR: '/nonexistent-git-dir', GIT_WORK_TREE: path.join(dir, 'skills') },
      });
      assert.notEqual(subRun.status, 0);
      assert.ok(subRun.stderr.includes('must not ignore tracked .ofidd/'));
      fs.writeFileSync(giFile, origGi, 'utf8');
      const cleanEnvRun = spawnSync(process.execPath, [HYGIENE_CLI, REPO_ROOT], {
        encoding: 'utf8',
        env: { ...process.env, GIT_WORK_TREE: path.join(REPO_ROOT, 'tests') },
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
