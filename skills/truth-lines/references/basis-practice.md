Owns: Progressive pre-code alignment sizing (0/1/2/3 flexible dimensions), four-way epistemic separation, contract/freedom/non-goal taxonomy, and separate decision provenance.
Excludes: Combinatorial audit engine & rubrics (see logic-closure-audit.md), post-code review rules (see whitebox-review.md), and runtime workspace placement.
Recheck when: Changing pre-code alignment sizing rules, contract vs. discretion boundaries, or decision provenance conventions.

# Pre-Code Basis Practice & Authority Taxonomy

Post-code white-box consistency review is only as sharp as the baseline established before coding. Good pre-code alignment stays proportionate to the change: enough clarity to prevent silent rule invention and architectural drift, with zero bureaucracy on small, unambiguous edits.

## 1. Progressive Sizing: When to Prepare Which Dimension

Three complementary dimensions cover what a non-trivial change may need to disambiguate. Their file layout is never rigid — omit unaffected dimensions, combine dimensions into one concise document for medium changes, or separate them for complex features:

| Change Profile | Suggested Dimension(s) | What Must Be Clear Before Coding |
| :--- | :--- | :--- |
| **Small, unambiguous fix or local refactor** *(no new product rules, no architectural shift)* | **0 new docs** *(use the existing task/issue description directly)* | Problem statement, expected behavior, and explicit non-goals. |
| **Non-trivial behavioral or multi-rule change** *(permissions, state transitions, edge cases)* | **Functional Specification** | System behavior, domain objects and relations, permissions, state transitions, error/recovery boundaries, observable acceptance criteria, and staged vs. deferred scope. Excludes visual layout and implementation mechanics. |
| **Architectural, contract, schema, concurrency, or extensibility change** | **Tech Plan** | Module responsibilities, API/data/event contracts, state and concurrency mechanics, migration and backward-compatibility order, key trade-offs, and logical-closure or future-extensibility invariants that happy-path tests alone cannot prove. |
| **Visible UI or interaction change** | **UI/UX Anchor** | Primary layout/hierarchy, interactive entrypoints, critical states (empty, loading, error, disabled, overflow, focus), and side-effect boundaries. Visual mocks or prototypes may come from humans or design tools; a demo clarifies interaction but never replaces confirmed Functional Spec or Tech Plan rules. |
| **Cross-cutting feature spanning behavior, architecture, and UI** | **2–3 dimensions** *(merged for medium scope, split for large scope)* | All applicable dimensions above plus explicit cross-dimension consistency (no contradiction between behavioral rules, technical contracts, and UI states). |

## 2. Adversarial Convergence & Four-Way Separation

Challenge hidden assumptions, unstated failure modes, and leaky abstractions before coding instead of rubber-stamping a draft. Maintain strict four-way epistemic separation throughout every draft and revision:

1. **Author Proposal**: What the current draft proposes (not yet confirmed).
2. **Verified Current State**: Facts confirmed by reading live code, schemas, callers, or configs (never guessed from old docs or phase labels).
3. **Traceable Owner Decision**: Explicit requirements, trade-offs, or revisions actually confirmed by the responsible human owner.
4. **Inferred Analysis**: Risks, alternatives, or open questions surfaced for human judgment (never silently elevated into confirmed rules).

Words like *"confirmed"* or *"final"* inside a draft do not prove owner authorization without actual decision provenance.

## 3. Contract, Freedom, and Boundary Taxonomy

Every pre-code basis — whether a 10-line alignment note or a full multi-dimension plan — must make four buckets unmistakable so post-code review never confuses permitted engineering choices with unauthorized drift:

- **Locked Contracts & Technical Path**: Requirements, external/internal contracts, chosen architectural path, and explicit logical-closure or future-extensibility invariants that implementation must preserve even if not exercised by today's main user journey. Explicitly state the scope of each constraint (for example, deliverable runtime versus repository development, test, or CI tooling) so implementers do not over-extrapolate runtime restrictions onto local or CI verification tooling. Changing any locked item requires explicit owner approval and a recorded revision.
- **Implementation Discretion**: Internal structure, helper decomposition, naming, or local techniques left open to the implementer as long as all locked contracts and constraints hold. Record consequential choices within discretion briefly so owners know the trade-offs without inventing new approval gates.
- **Staged / Deferred Scope**: Capabilities intentionally postponed to later slices, naming any cross-slice compatibility boundary so the current slice remains independently safe.
- **Explicit Non-Goals & Non-Guarantees**: Related problems, adjacent legacy debt, or hypothetical threat models deliberately excluded from this change.

## 4. Separate Decision Provenance

Keep the active alignment document clean and directly executable for implementers and reviewers. When multiple rounds of trade-offs or revisions occur, store decision history in a separate lightweight provenance record (see [decision-index.md](../assets/templates/decision-index.md)):

- Record **what** changed, **why**, **confirmation source**, and which prior decision it `supersedes`.
- Never rewrite history to present a later revision as an original requirement.
- Never bury working rules solely inside chat history or an index without syncing the active basis document.
