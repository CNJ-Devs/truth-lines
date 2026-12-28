# White-Box Review Handoff

- **Status**: `PASS (Completed) | BLOCKED (Escalation — see Open Decisions)`
- **Snapshot**: `<snapshot_hash>` (base: `<base_commit_or_unborn>`, deterministic gates: `PASSED | BLOCKED` on this exact snapshot)
- **Confirmed Basis & Out-of-Snapshot Inputs**: `<primary basis paths + revision/content digest or task/issue ref; plus ignored/external rule file paths & digests or checked absent optional rule paths>`
- **Basis Conformance**: `Conforms | Staged | Deviation (blocked — pending owner decision) | Uncertain (blocked)` *(note consequential `Discretion` choices below)*
- **Review Rounds**: `<N>` *(including any focused re-review or final blind pass)*

## Resolved In-Scope Findings
- `<ID>` (`<anchor>`): `<root defect>` → `<fix applied & verified>`

## Declined / Deferred Findings
- `<ID>` (`<anchor>`): **`decline`** — `<primary-source counterevidence>`
- `<ID>` (`<anchor>`): **`defer`** (out-of-scope) — `<evidence & follow-up issue/task>`

## Consequential Discretion & Open Decisions
- `<notable implementation choice within discretion, or explicit owner decision needed; or None>`

## Deterministic Gate Hardening Candidates
- `<real logic/edge-case bug caught by review that deterministic tests missed — recommended for permanent regression test or gate hardening; or None>`
