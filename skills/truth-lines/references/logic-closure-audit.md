Owns: Two-stage no-invention logic-closure audit engine, dimension rubrics (Functional Spec, Tech Plan, UI/UX Anchor), cross-dimension consistency checks, and rule-ID tracking.
Excludes: Alignment sizing & decision provenance (see basis-practice.md), post-code code/doc review (see whitebox-review.md), and finding evaluation mechanics (see finding-evaluation.md).
Recheck when: Updating the two-stage audit protocol, dimension rubrics, or no-invention escalation rules.

# Two-Stage No-Invention Logic-Closure Audit

Black-box testing catches failures on exercised paths; pre-code logic-closure auditing catches contradictions, deadlocks, permission holes, and extensibility traps *before* a line of code is written — especially combinatorial states that ordinary walkthroughs never hit.

## 1. Core Mandate: Never Invent Rules

When a specification or plan omits a required behavioral rule, permission check, conflict policy, or architectural contract:

- **Stop and ask the responsible owner** with the concrete gap, observed consequence, and 2–3 crisp options (plus a recommendation if useful).
- **Never** silently invent default business rules, pick an arbitrary side on an unresolved contradiction, or rewrite the author's source proposal without explicit confirmation.
- Ground every claim about existing system behavior in actual live code, schemas, or configs rather than stale documentation.

## 2. Unified Two-Stage Audit Engine

Apply the same two-stage discipline across every active dimension (Functional Spec, Tech Plan, UI/UX Anchor):

### Stage 1 — Structural Completeness & Ambiguity Check
1. Read the complete primary material (never a summary) alongside directly referenced live code/contracts.
2. Check every applicable item in the dimension rubric below for missing definitions, vague terms (e.g., *"handle appropriately"*, *"fast"*, *"secure"*), undefined failure states, or unstated scope boundaries.
3. Extract an explicit, source-anchored inventory of concrete atomic rules (`R-01`, `R-02`, ...) and locked design decisions (`D-01`, `D-02`, ...), preserving stable IDs across audit rounds.

### Stage 2 — Combinatorial Logic-Closure Reasoning
1. Combine extracted rules across axes that authors typically write in separate paragraphs:
   - **Lifecycle × Reference**: What happens when a referenced entity is soft-deleted, archived, revoked, or unavailable while still held by an active parent, draft, or queue item?
   - **Permission × Mutation Scope**: Does every write/read path check the right ownership/authorization boundary without leaking privileges across related objects?
   - **Concurrency × Idempotency**: What happens on concurrent edits, retries, duplicate events, partial failures, or out-of-order delivery?
   - **Current Slice × Future Extensibility**: Do today's shortcuts (schema shapes, coupling to one UI surface, hardcoded single-tenant assumptions) block or corrupt explicitly planned future stages?
2. For each candidate contradiction or deadlock (`J-01`, `J-02`, ...), **attempt to falsify your own finding first** by re-checking the full material and live code. Report only concrete, traceable counterexamples (exact triggering state/sequence + why the rules conflict or leave an undefined gap).
3. **Cross-round invalidation**: When the owner revises any rule, re-check every previously passing rule or combination affected by that change; never assume prior passes remain valid across changed premises.

## 3. Dimension Rubrics

Load only the rubric(s) matching the dimensions active for the change:

### A. Functional Specification Rubric (Behavioral Closure)
- **Problem, Stage & Exclusions**: Clear problem solved, current slice boundary, and deferred scope.
- **Domain Objects & Relations**: Ownership, cardinality, identity scope, and lifecycle states (create, edit, archive/soft-delete, hard-delete).
- **Access & Permissions**: Who can view, create, mutate, or administer each object and entrypoint; explicit denial behavior.
- **Core Flows & Alternate Paths**: Entrypoints, preconditions, state transitions, observable outcomes, and user-visible feedback.
- **Boundary, Error & Recovery Rules**: Empty/limit inputs, invalid transitions, partial failure, cancellation, and retry behavior.
- **Logical-Closure & Future Hooks**: Invariants that may not surface in today's happy path yet are required for coherent state or planned extensions.

### B. Tech Plan Rubric (Architectural & Contract Closure)
- **Responsibilities & Boundaries**: Module/service ownership, clear data flow, and avoidance of leaky cross-layer coupling.
- **Interfaces & Data Contracts**: Schemas, nullability vs. omission semantics, versioning, validation boundaries, and wire/event payloads.
- **State, Transactions & Concurrency**: Atomicity boundaries, locking/ordering, idempotency keys, cache invalidation, and failure recovery.
- **Data Migration & Rollout Compatibility**: Old-code/new-schema and new-code/old-schema coexistence during rolling deploys, backfill strategy, and safe rollback preconditions.
- **Quantitative & Operational Bounds**: Pagination/batch limits, complexity bounds under realistic scale, timeouts, and bounded retries.
- **Agreed Contract Changes**: Any change to an existing established contract must state what changes, why, caller impact, and explicit owner confirmation (*"needed for implementation"* is never authorization).

### C. UI/UX Anchor Rubric (Interaction & State Closure)
- **Entrypoints & Discoverability**: Clear primary path, intentional secondary entrypoints, and no conflicting click/drag/scroll side effects.
- **Critical Visual & Interactive States**: Default, empty, loading, validation error, submission error, disabled, and irreversible-action confirmation/cancel paths.
- **Container & Layout Boundaries**: Short vs. long content, narrow viewports, keyboard focus/hover clipping, and nested scroll/sticky-control behavior.
- **Component Reuse vs. Decoupling**: Reuse of existing shared primitives where appropriate and decoupling of reusable UI components from single-page business state.

### D. Cross-Dimension Consistency Check *(when 2+ dimensions exist)*
- **Functional Spec ↔ Tech Plan** *(when both are active)*: Every behavioral rule, permission, and error condition in the Functional Spec maps cleanly to an enforceable contract/path in the Tech Plan.
- **UI/UX Anchor ↔ Behavioral / Technical Contracts** *(when UI/UX Anchor is active)*: Every UI state, action, and confirmation path maps cleanly to confirmed behavioral rules and backing contracts (in any active Functional Spec and/or Tech Plan, or in verified live system behavior and contracts for intentionally omitted dimensions), never assuming unconfirmed capabilities.
- **Shared Vocabulary & Scope** *(across all active dimensions)*: Terminology, object names, lifecycle states, and scope boundaries match identically across all active dimensions.
