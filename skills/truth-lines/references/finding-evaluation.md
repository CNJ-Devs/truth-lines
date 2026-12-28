Owns: Epistemic finding-evaluation rules (claims-not-orders), concern-vs-explanation separation, 4-axis pre-repair assessment, common false-positive traps, and anti-sycophancy handling.
Excludes: Pre-code alignment (see basis-practice.md), logic-closure auditing (see logic-closure-audit.md), review loop orchestration (see whitebox-review.md), and runtime plumbing.
Recheck when: Updating epistemic rules, finding-evaluation axes, common assessment traps, or traceability record rules.

# Four-Axis Finding Evaluation (Anti-Sycophancy Protocol)

**A review comment is a claim to investigate, not an instruction to implement.** Apply this protocol to every finding — whether produced by an independent local reviewer, a human peer, or an external review tool, and whether running interactively or autonomously — *before* editing a single line of code or docs.

## 1. Core Epistemic Rules

- **Verify against primary sources first**: Read the real implementation, types, runtime validators, schemas, callers, tests, and relevant version-control history across files. Never rely on a snippet, a reviewer's paraphrase, an old design note, or an outdated phase label.
- **Separate the concern from its explanation**: Disproving the reviewer's stated root cause does **not** automatically disprove an underlying real bug — verify whether a real failure still exists via another path. Conversely, mechanical reproduction via synthetic fault injection, out-of-boundary internal state tampering, or premise-violating constructs does not establish a blocking defect on its own — check whether the same underlying flaw is reachable through realistic inputs within the declared trust boundary (see [White-Box Review §2](whitebox-review.md#2-multi-round-convergence-discipline)) before accepting or declining.
- **Anti-sycophancy**: Never change working code, add speculative defensive guards, or bend an agreed design merely to turn a reviewer green. A passing test or a reviewer's assertion never authorizes scope expansion.

## 2. Four-Axis Pre-Repair Assessment

Evaluate every finding along four independent axes before deciding action:

1. **Technical Validity (`valid | partially valid | invalid | uncertain`)**:
   - Reproduce or trace the exact trigger, reachable path, and observable failure against live code and contracts.
   - Distinguish a reproducible behavior that matches confirmed rules from an actual defect.
2. **Origin & Changed Impact**:
   - Compare against the change base and callers to classify as:
     - **`introduced`**: Created directly by this change.
     - **`inherited-amplified`**: Pre-existing code whose reachability, exposure, or blast radius increased because of this change.
     - **`inherited-unchanged`**: Pre-existing issue unrelated to this change's impact.
     - **`undetermined`**: Missing evidence; investigate or disclose honestly.
3. **Independent Scope Judgment (`in-scope | out-of-scope | uncertain`)**:
   - Judge strictly against the original owner-confirmed goal, basis, explicit revisions, and stated non-goals — never against the author's PR summary or the reviewer's preference.
   - Do not defer a newly introduced regression or newly amplified failure merely because an underlying helper predates the change; conversely, do not absorb unrelated `inherited-unchanged` debt into the active change.
4. **Disposition (`fix | decline | defer | await decision`)**:
   - **`fix`**: Substantiated `valid` / `partially valid` defect that is `in-scope` (`introduced`, `inherited-amplified`, or a pre-existing defect explicitly targeted by the confirmed task/goal) and preserves locked design.
   - **`decline`**: Contradicted by actual contracts, callers, schemas, or recovery paths (`invalid`). Record the concrete source evidence and pass it forward to subsequent rounds so the same false positive is not re-litigated.
   - **`defer`**: Real `inherited-unchanged` defect outside the confirmed task scope or out-of-scope improvement. Capture concrete evidence for a separate follow-up task rather than expanding the active diff.
   - **`await decision`**: Fixing the issue requires changing a locked requirement, core architecture, or scope boundary, or a conclusion-changing premise remains `uncertain`. Pause dependent edits and present options to the owner.

## 3. Common Assessment Traps

Check these recurring failure modes before accepting or dismissing a finding:

- **Best-effort / asynchronous paths**: A non-awaited or fire-and-forget call may be deliberately best-effort with an independent reconciliation or recovery path — check the failure contract before making it blocking.
- **Missing defensive fallback**: A guard may be omitted intentionally because silently falling back masks corruption or causes a worse failure.
- **State lifetime & scope**: Verify whether in-memory state is request-, process-, or fleet-scoped before assuming a race or cross-instance inconsistency.
- **Earlier lifecycle coverage**: An apparent missing branch may already be enforced by an upstream gate, invariant, or producer state machine — trace all producers.
- **False-green type safety**: Static type assertions and generic return types do not validate runtime inputs; check actual boundary parsing.
- **Schema vs. producer mismatch**: Verify actual parse/strip/reject behavior against the real producer payload rather than assuming validation passes.
- **Recurring similar findings (whack-a-mole)**: When the recurring-defect escalation condition in [White-Box Review §1](whitebox-review.md#1-goal--threat-model-scoping-no-arbitrary-round-caps) fires, classify the evaluation disposition as **`await decision`** (keeping the underlying defect open) and route the structural or constraint choice to the owner rather than auto-patching symptoms or waiving blocking bugs.

## 4. Compact Traceability Record

Before applying repairs, record a concise per-finding assessment (finding ID/anchor, technical verdict + source evidence, origin, scope judgment, disposition + reason). Update the record with the actual fix/verification or decline/defer rationale so later rounds and human reviewers can audit every decision in seconds without repeating archaeology.
