Owns: Unified active state-root model (`.truth-lines/` in-repo vs. external `<external-dir>/`), dynamic mode precedence and automatic dormancy/wake-up, external zero-footprint directory resolution and worktree isolation, 4-tier sandbox fail-closed fallback, deterministic `rules.md` discovery/integrity/precedence/safety-floor rules, and ephemeral `prep/`/`runtime/` retention boundaries.
Excludes: Writer-vs-reviewer isolation, snapshot/input hash invalidation mechanics, and mandatory re-green gate ordering (see review-runtime.md), pre-code sizing and provenance methodology (see ../references/basis-practice.md), audit rubrics (see ../references/logic-closure-audit.md), review lenses (see ../references/whitebox-review.md), and finding evaluation rules (see ../references/finding-evaluation.md).
Recheck when: Changing state-root paths, external directory precedence, repoId/worktreeKey normalization, dormancy/promotion semantics, sandbox fallbacks, rules.md integrity checks, or prep/runtime retention rules.

# Workspace, State-Root & External Mode Contracts

`truth-lines` works out-of-the-box with **zero required configuration files** while aligning its optional persistent state and ephemeral workspaces symmetrically across in-repo and zero-footprint external modes.

## 1. Unified Active State Root (`<state-root>`) & Mode Precedence

Both storage modes operate over one logical **active state root (`<state-root>`)** with identical methodology and zero copied scripts inside adopting repositories:

- **In-repo mode (default)**: `<state-root>` = `<repo>/.truth-lines/`
  - **Optional tracked persistent layer**: `.truth-lines/rules.md` (and any relative-linked Markdown rule docs) plus tracked `.truth-lines/.gitignore` (copied from [`truth-lines.gitignore`](../assets/templates/truth-lines.gitignore), ignoring `*.local.*`, `prep/`, and `runtime/` without editing the target repository's root `.gitignore`).
  - **Gitignored ephemeral directories** *(never tracked; never pre-created empty)*: `.truth-lines/prep/` (pre-code alignment drafts) and `.truth-lines/runtime/` (disposable reviewer scratch and logs). When `.truth-lines/` is absent, a zero-config repository runs cleanly without creating `.truth-lines/` unless persistent rules or local ephemeral storage are actually needed.
- **External zero-footprint mode**: `<state-root>` = `<external-dir>/`, enforcing **zero files** inside the target worktree and `.git/` (per §2).
- **Dynamic mode precedence & automatic dormancy**: Evaluate storage mode dynamically on every operation against the live target repository:
  1. Explicit mode flags (`--external` / `--external-dir` / `--workspace` vs. `--in-repo`) override auto-detection; combining conflicting flags fails closed.
  2. Otherwise, **in-repo `.truth-lines/` always wins** whenever `.truth-lines/` exists in the target repository (never silently bypassing a broken in-repo `.truth-lines/` setup with an external binding). Any matching external binding stays **dormant untouched** on disk — emitting at most a single non-blocking reminder if unretired drafts exist in external `prep/` directories (per §2) or their inventory is blocked/unreadable.
  3. When in-repo `.truth-lines/` is absent, an existing external binding (`<external-dir>/` holding `rules.md`, `prep/`, `runtime/`, or `worktrees/`) **wakes up automatically**.
  4. When neither in-repo `.truth-lines/` nor an external binding exists, default to in-repo mode with zero required setup files (or use external mode whenever requested or invoked under an external zero-footprint workflow).
- **External → in-repo promotion**: If an owner later adopts in-repo `.truth-lines/` while an external binding exists, surface transferable external `rules.md` and unretired external `prep/` drafts, defaulting to keeping the external binding dormant untouched unless the owner confirms non-destructive migration (never silently deleting external `prep/` drafts or unreadable directories).

## 2. External Zero-Footprint Mode & Sandbox Fallback

External mode enforces **zero target-repository footprint**: never create or modify `.truth-lines/`, root `.gitignore`, `.git/info/exclude`, alignment drafts, or disposable reviewer scratch inside the target worktree or `.git/`.

### External Directory Resolution & Symmetrical Layout

- **Directory precedence**: Explicit per-repo external directory override (`--external-dir` / `--workspace`, supporting `~/`) **>** `TRUTH_LINES_HOME` **>** `$XDG_CONFIG_HOME/truth-lines` **>** default `~/.config/truth-lines`, mapped to `<externalRoot>/projects/<repo-key>/`.
- **Canonical `repoId` & keys**:
  - Derive canonical `repoId` by normalizing Git remote URLs across SSH/HTTPS/SCP variants (stripping credentials and trailing `.git`, lowercasing host and path, preserving non-default ports, self-hosted hostnames, and full nested subgroups as `[host[:port]/]<full-repo-path>`), or `local:<primary-worktree-path>` for local-only or non-Git repositories (anchored on the primary checkout or bare Git common directory across linked Git worktrees).
  - Derive `<repo-key>` as `<flat-slug>-<sha256(repoId)[0..11]>` (collision-safe lowercase alphanumeric/hyphen slug up to 40 chars plus 12-hex SHA-256 prefix).
  - When multiple distinct normalized remotes exist and no `--remote` flag or unique existing external binding disambiguates them, fail closed in external mode and ask the owner to select the canonical remote rather than guessing.
- **Symmetrical layout under `<external-dir>/`**:
  - **Persistent layer** *(unique at `<external-dir>/`, shared across worktrees)*: optional `<external-dir>/rules.md` and relative-linked Markdown rule docs (§3).
  - **Worktree-isolated ephemeral layer** *(never pre-created empty)*: primary (and non-Git) checkouts use `<external-dir>/prep/` and `<external-dir>/runtime/`; linked Git worktrees isolate on demand under `<external-dir>/worktrees/<worktree-key>/prep/` and `<external-dir>/worktrees/<worktree-key>/runtime/`, where `<worktree-key>` is `<flat-slug>-<sha256(worktree-path)[0..11]>`. External draft inventory scans `<external-dir>/prep/` and `<external-dir>/worktrees/*/prep/` while ignoring `runtime/`.
- **Path, symlink & containment safety (fail closed)**: External directories (`<external-dir>/`, `prep/`, `runtime/`, `worktrees/`, and active `worktrees/<worktree-key>/{prep,runtime}/`), external rule files, and any explicit external alignment directory must be regular non-symlink paths (no leaf or ancestor symlinks) residing strictly outside the target worktree, its `.git` file/directory, its Git common directory, the primary checkout (for linked worktrees), any enclosing parent repository (for submodules or nested directories), and volatile temporary directories (e.g., `/tmp`, `$TMPDIR`). External paths must also never enclose the target repository.
- **Composition with external orchestrators**: When invoked alongside an external workflow harness that maintains its own external alignment workspace, read raw alignment bases from that validated external `prep/` directory, keep disposable scratch in external `runtime/`, enforce zero target-repository footprint, and never mix in-repo `.truth-lines/rules.md` while in external mode.

### Four-Tier Sandbox Ergonomics & Fail-Closed Fallback

When a runtime sandbox restricts out-of-repo access, avoid silent target-repo writes:

1. **Tier 0 (Configured external workspace)**: Use resolved `<external-dir>/` normally with zero target-repository writes.
2. **Tier 1 (Auto — host-writable persistent external dir)**: If the default external root is sandbox-blocked but the runtime exposes a writable, persistent, non-symlink, non-volatile directory strictly outside the target repository and `.git/`, use it automatically and disclose the path.
3. **Tier 2 (Auto — zero-file mode)**: When no persistent out-of-repo directory is writable and the operation needs no cross-session persistence (and no existing external workspace read was denied), proceed in session memory with zero disk writes and note concisely that state is session-only.
4. **Tier 3 (Fail closed & ask owner)**: Stop and ask whenever reading an existing external workspace is sandbox-denied (`blocked` — never misclassifying read denial as absent) or cross-session persistence is blocked. Offer: (a) granting access to a persistent out-of-repo directory *(recommended)*, (b) confirming zero-file session-memory mode, or (c) *(last resort, explicit owner approval only)* temporary in-repo scratch under strict guardrails: never edit `.gitignore` or `.git/info/exclude`, never stage them, and delete them with a verified clean working tree before commit or handoff.

## 3. Repository-Local Rule Extensions (`rules.md`) & Non-Overreach

- **Optional auto-discovery**: Before aligning, auditing, or reviewing, read the target repository's canonical agent instructions (e.g., `AGENTS.md`), active architecture/coding guidelines, and the active state root's optional `rules.md`: `.truth-lines/rules.md` in in-repo mode, or `<external-dir>/rules.md` strictly in external mode (**never** reading `<target>/.truth-lines/rules.md` in external mode). If absent on disk in the active mode, skip cleanly with zero configuration required.
- **In-repo deterministic integrity (fail closed)**:
  - Whenever `.truth-lines/` exists on disk in in-repo mode, `.truth-lines/.gitignore` must exist as a regular non-symlink file containing required `*.local.*`, `prep/`, and `runtime/` entries (with no negations), and neither `.truth-lines/.gitignore` nor root `.gitignore` may ignore tracked `.truth-lines/` files (`.truth-lines/.gitignore` or `.truth-lines/rules.md`).
  - Whenever `.truth-lines/rules.md` exists on disk, it — and every relative Markdown link followed transitively outside fenced code blocks and inline code spans — must resolve to an existing regular readable file strictly inside the target repository outside `.git/` metadata, with no leaf or ancestor symlinks, **Git-tracked** in Git repositories, **not matched by `.gitignore`** (even if force-tracked), and non-colliding with `.truth-lines/.gitignore`, `.truth-lines/prep/`, or `.truth-lines/runtime/`. Any violation (including present-but-untracked, gitignored, symlinked, escaping, colliding, or broken-link rule files) fails closed as `broken` — never silently skipped and never silently loaded.
- **External deterministic integrity (fail closed)**:
  - Whenever `<external-dir>/rules.md` exists on disk, it — and every relative Markdown link followed transitively outside fenced code blocks and inline code spans — must resolve to an existing regular readable file strictly inside `<external-dir>/`, strictly outside `prep/`, `runtime/`, and `worktrees/`, with no leaf or ancestor symlinks and zero overlap with the target repository or `.git/`. Sandbox read denials fail closed as `blocked`; all other integrity violations fail closed as `broken`.
- **Explicit-override precedence**: Project extension rules layer on top of universal methodology. Overriding a default preference or progressive alignment threshold requires an explicit override statement naming what is overridden and why; an undeclared contradiction is a rule conflict to resolve, not a silent override.
- **Non-overridable safety floors**: Repository-local extensions must never disable writer-vs-reviewer isolation, skip exact content-snapshot and governing-input binding/invalidation, bypass the mandatory deterministic re-green precondition before review, weaken fail-closed rule/workspace integrity or external zero-footprint guarantees, or permit shipping with unresolved blocking defects.
- **Non-overreach**: Treat team-level PR policies, cloud bot workflows, branch protection, and deployment approvals as strictly owned by the adopting repository and team — never hardcode or override them from universal review rules.

## 4. Ephemeral Workspace (`prep/` & `runtime/`) Retention & Retirement

- Keep pre-code alignment materials (Functional Spec, Tech Plan, UI/UX Anchor, and optional decision index) outside version-control tracking inside the active worktree's `prep/` directory (`.truth-lines/prep/` in-repo, `<external-dir>/prep/` or `<external-dir>/worktrees/<worktree-key>/prep/` externally, or the calling workflow's active `prep/` directory) unless the adopting repository explicitly tracks specs by policy. Keep disposable reviewer scratch and logs strictly inside the active worktree's `runtime/` directory.
- Retain active alignment inputs and per-round finding dispositions throughout review so every round rereads the raw primary baseline directly without relying on compacted summaries. Once the change lands, retire only the landed worktree's temporary `prep/` drafts and disposable `runtime/` artifacts, leaving persistent `<state-root>/rules.md`, `.truth-lines/.gitignore`, and concurrent linked worktrees untouched.
