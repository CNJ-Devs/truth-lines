Owns: Post-code white-box review scope discipline, convergence and stall escalation rules, all-artifact semantic logic lenses (code + configs/schemas + docs/rules), bidirectional plan-vs-diff conformance, and repair-drift auditing.
Excludes: Pre-code basis preparation (see basis-practice.md), pre-code logic-closure auditing (see logic-closure-audit.md), finding evaluation mechanics (see finding-evaluation.md), and runtime execution plumbing.
Recheck when: Changing review scoping rules, convergence/stall triggers, semantic review lenses, or plan-conformance classifications.

# White-Box Logic & Consistency Review

Deterministic tests and black-box evaluation verify that exercised cases pass; independent white-box review complements them by catching deep logic defects, factual contradictions, and unauthorized architectural drift across **code, schemas/configs, and normative docs/comments** that exercised cases alone cannot see.

## 1. Goal & Threat-Model Scoping (No Arbitrary Round Caps)

Judge every finding strictly by the change's **original confirmed goal/basis, stated contract and threat model, and explicit non-goals** — never by which files happen to be touched and never by an arbitrary fixed round cap:

- **Full in-scope convergence**: Every genuine in-scope defect (broken contract, logic bug, factual doc lie, internal rule contradiction, security/boundary hole, or unconfirmed architectural deviation) must be resolved regardless of round count.
- **Strict out-of-scope isolation**: Never absorb unrelated legacy debt, speculative hardening outside the stated threat model, or adjacent refactors on touched files into the active change. Separate findings clearly into **In-Scope** vs. **Out-of-Scope** (routing worthwhile out-of-scope discoveries to separate follow-up work or obtaining explicit owner approval before expanding scope).
- **Read wide, change narrow**: Cross-file reading (callers, schemas, referenced docs, unmodified docs whose update conditions fired) is mandatory to verify facts; expanding modification scope to fix unrelated history is forbidden.
- **Stall / plateau escalation**: Do not spin indefinitely. If identical unresolved findings repeat with zero substantive progress, repeated repairs keep introducing regressions, or the same module or subsystem keeps spawning new same-class defect variants across consecutive rounds ("whack-a-mole" even when each prior bug is fixed), stop stacking ad-hoc local patches, step back to re-examine the underlying implementation choice or abstraction boundary, and escalate a concise structural or constraint decision to the human owner (to fix the architecture — never to ship unresolved blocking defects under a round cap).

## 2. Multi-Round Convergence Discipline

- **Round 1 (Full White-Box Pass)**: Review the complete change snapshot against the confirmed basis, applicable repository rules, and all semantic lenses below to establish a valid full baseline (a completed full pass that reports findings establishes this baseline). If Round 1 is interrupted or invalidated before completion (e.g., reviewer crash, incomplete coverage, or mid-review snapshot/input mutation), re-run full-scope review rather than switching to focused scope.
- **Round 2+ (Focused Re-Review)**: Once a valid full baseline exists, verify that prior blocking fixes landed cleanly, check direct regression risk and **repair-induced drift**, inspect every artifact changed between the prior reviewed snapshot and the new snapshot, and still report any newly spotted concrete, reproducible hard defect — while refusing open-ended nitpicks or re-litigating settled/declined items whose reasoning stands.
- **Optional Final Pure Blind Pass**: For high-stakes changes after scoped convergence, run one bounded read-only pass given only the repository, exact diff, and canonical repository rules (no prior round history or hint prose) to catch unknown unknowns — filtered strictly by the same objective blocking bar.
- **Objective blocking bar**: Require both (1) a concrete failure condition, factual contradiction, or contract violation grounded in actual source/contracts (never speculative *"theoretically possible"* prose) and (2) reachability under the stated threat model and realistic operating envelope. Synthetic fault injection, self-tampered internal state, or premise-violating constructs outside the declared trust boundary do not satisfy reachability merely because an in-memory probe can mechanically reproduce them — though if such a probe incidentally exposes an underlying structural defect reachable from realistic inputs, report that realistic path instead.

## 3. All-Artifact Semantic Logic Lenses

Apply every applicable lens across **all changed deliverables** — executable code, schemas/configs, and normative docs/comments/rules:

### A. Code & Executable Logic
1. **Same-Class Bug Scan**: Whenever a defect pattern appears (or is fixed) in one place, scan the entire diff for sibling occurrences of the same flaw before closing the round.
2. **Boundary Runtime Validation**: Verify untrusted inputs, external responses, decoded tokens/cursors, and dynamic payloads are validated at runtime rather than relying solely on compile-time types or casts.
3. **A Failed Call Is Not an Answer**: Never silently convert transport/API/IO/query errors into empty lists, `null`, `false`, or *"not found"* unless the contract explicitly specifies fail-open degradation with safe recovery.
4. **Concurrency, Atomicity & Scale**: Inspect locks, transactions, retry/idempotency behavior, pagination/filtering under deleted or filtered rows, and superlinear loops or per-item I/O inside hot paths or locks.
5. **Cross-Version & Migration Safety**: Check whether schema, wire, or consumer/producer changes break rolling coexistence or leave persisted state unrecoverable on revert.
6. **Build-vs-Reuse Sanity Check**: When a change hand-rolls a complex general-purpose specification (such as a language parser, cryptography, or an intricate protocol/format state machine), check it against the project's explicit constraints to verify whether the custom implementation is truly required by runtime boundaries or stems from an over-extrapolated constraint where a mature dependency or native capability would be simpler and safer.

### B. Non-Code Artifacts (Docs, Rules, Schemas & Configs)
1. **Factual Truth Against Code**: Verify every claim in changed docs, comments, or config notes matches live implementation, signatures, schemas, and call paths — flag factual lies, obsolete assertions, and unverified exemption comments (`"intentional"` never waives verification).
2. **Internal Rule & Config Soundness**: Check normative docs, playbooks, schemas, and IaC/config files for self-contradictions, scope-swallowing skip clauses, loosened guards, or unintended bypasses across interacting clauses.
3. **Unmodified Impacted Contracts**: Check whether changed behavior invalidates closely coupled unmodified contracts, schemas, or documentation whose update conditions fired.

## 4. Bidirectional Plan-vs-Diff & Repair-Drift Consistency

Whenever a confirmed pre-code basis exists (Functional Spec, Tech Plan, UI/UX Anchor, or explicit task agreement):

1. **Reread raw primary sources directly**: Always read the complete confirmed original basis and explicit subsequent revisions before reading any summary or PR prose. Summaries, changelogs, and PR descriptions are author proposals, never proof of owner confirmation.
2. **Compare in both directions**:
   - **Basis → Deliverable**: Check for omissions, silently swapped technical paths (even when observable output looks equivalent), missing logical-closure invariants, or broken future-extensibility hooks.
   - **Deliverable → Basis**: Check for unauthorized added capabilities, extra entrypoints, or silent behavioral expansions.
3. **Audit review repairs themselves**: Verify that fixes made during review rounds did not silently bend a locked contract or expand scope merely to satisfy a reviewer.
4. **Classify without moving the goalposts**:
   - **`Conforms`**: Behavior, technical path, and non-code artifacts satisfy the confirmed basis.
   - **`Staged`**: Part of a larger plan deliberately deferred to a later slice; verify the current slice remains independently safe.
   - **`Discretion`**: Permitted internal engineering choice within agreed constraints; briefly surface consequential choices for visibility without inventing extra approval gates.
   - **`Deviation`**: Locked contract, technical path, scope, or logical-closure invariant changed without owner confirmation (including unapproved added features). Never silently accept or auto-approve — present concrete evidence, impact, and options for an explicit human decision.
   - **`Uncertain`**: A conclusion-changing premise or primary source is missing; name the exact gap rather than guessing.
