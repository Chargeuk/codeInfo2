# Repository-Owned Test Stack Lifecycle

Use this contract whenever an agent starts, reuses, stops, repairs, or classifies a Docker or Compose stack required by the current repository checkout's configured implementation or testing workflow, or during late cleanup of current-repository test stacks.

The stack lifecycle belongs to the repository testing workflow, not to the individual agent or flow step that happened to start the containers. Do not require per-agent ownership files, launch tokens, leases, or handoff records.

## Repository And Checkout Scope

A stack may be started, stopped, or restarted when current checkout configuration and repository evidence establish both of these conclusions:

1. the stack belongs to the selected target repository checkout; and
2. it is required by that checkout's configured implementation or testing workflow, or it is a current-repository test stack within normal late-flow cleanup scope.

Use the calling prompt's repository scope. Automated proof normally uses the persisted plan repositories. Manual proof may also use a supporting repository when its prompt permits that repository for honest proof.

Do not stop unrelated services merely because they use a desired port.

## Ownership Evidence

Determine ownership from the best current evidence available rather than requiring one exact metadata shape. Useful evidence includes:

- the repository's documented startup and shutdown wrappers;
- the Compose file or project resolved by those wrappers;
- `docker compose ps` run through the repository-supported Compose path;
- Docker Compose project, config-file, working-directory, and service labels or metadata;
- and current repository runtime guidance.

Container names, project names, or occupied ports may support the decision, but none of them alone proves repository ownership. An occupied port by itself is never authority to stop a container.

If the available evidence does not establish repository ownership and one of those checkout-configuration lifecycle purposes, do not stop the stack. Report the remaining conflict honestly.

## Reclaim Rules

When a stack is proven to be required by the selected checkout's configured implementation or testing workflow, it may be stopped and restarted as configured regardless of whether it is healthy, stale, freshness-unknown, conflicting, or which agent started it:

1. record that the stack is being reclaimed;
2. stop the exact verified project and configuration with the repository's shutdown path, preserving volumes and other persistent data; if the standard wrapper removes volumes, use a verified volume-preserving Compose stop path rather than that destructive teardown;
3. restart it with the documented startup workflow when the current proof requires a running stack;
4. retry the affected proof step; and
5. record the resulting lifecycle and proof outcome.

Do not classify it as external or human-owned solely because the current agent did not start it. Preserve mounted uploads, named or external volumes, persistent or human data, and configured offsets. Stopping containers does not authorize volume removal or deletion of persistent data. No disposable classification or active-use check is required for an otherwise verified in-scope stack.

Agents may stop or restart a healthy required stack between proof steps when the configured workflow requires it; health, freshness, current activity, or prior-agent identity are not gates.

Reconcile a stale manifest or receipt only when its identity and staleness are verified, and only after safe shutdown; do not guess the target or change a human-selected offset. This lets a later preparation proceed without treating stale bookkeeping as live ownership.

## Normal Late-Flow Cleanup

Only the parent-designated late flow step after native review owns normal all-stack cleanup. A per-task, whole-story, or parallel PR proof subflow must not independently initiate global late cleanup. The parent-designated cleanup owner stops **all** verified test stacks belonging to the selected target repository, including stacks not needed by another test, without gates based on active use, idle state, prior agent, freshness, health, or disposable classification. This is ordinary lifecycle cleanup, not cancellation handling. Identify each stack from the current checkout configuration and applicable available metadata, including repository root/worktree and, for Compose-managed stacks, Compose project, config-file, and working-directory metadata; verify the configured port offset where applicable. Preserve the selected offset; do not switch ports or infer ownership from a port or container name.

Use the selected target repository's verified shutdown path for the exact stack and applicable configuration. Preserve persistent data: do not pass volume-removal options, remove named or external volumes, or delete uploads or bind-mounted data. A standard teardown that removes volumes is not suitable; use a verified exact-stack/configuration volume-preserving stop path. Preserve persistent data without requiring disposable classification. Do not guess the target, substitute another repository's commands, or change the human-selected offset.

Protect the explicitly designated live CodeInfo2 service hosting the current session. A stack is not protected merely because its Compose project, container, or configuration name ends in `-local`: verify target repository identity and whether it is the live session service. Other verified stacks required by the target checkout remain manageable under this contract. Preserve unrelated repositories' stacks and all human-selected offsets. Cancellation follows the caller's existing cancellation and ownership rules; this section adds no cancellation or cancellation-leak behavior. On cancellation, do not perform this normal late-flow all-stack cleanup unless the cancellation flow independently authorizes it.

## Protected And Uncertain Stacks

Never stop or restart:

- the explicitly designated live CodeInfo2 service hosting the current session;
- a stack owned by another repository or worktree;
- a stack outside the selected target repository's configured implementation or testing workflow, except during the parent-designated normal late cleanup when both its ownership by the selected checkout and its test or proof purpose have been verified;
- or a stack whose ownership remains uncertain.

An explicit user instruction may override a protected local-stack rule. A normal testing requirement does not.

If a port conflict is caused by an unidentified or protected stack, preserve it and report the exact evidence needed to continue. Do not guess, change the tested port contract, or substitute a narrower runtime solely to avoid the conflict.

## Blocker Classification

A proven repository-owned stack required by the checkout's configured implementation or testing workflow, and a current-repository test stack in late cleanup, is recoverable workflow state, not an external dependency, human-owned runtime blocker, or reason to stop the flow.

Attempt the supported reclaim-and-retry path before writing or preserving a live blocker. A blocker is appropriate only when ownership cannot be established, the stack is protected, supported cleanup fails after credible bounded attempts, or another genuine stopping condition from the calling prompt remains.
