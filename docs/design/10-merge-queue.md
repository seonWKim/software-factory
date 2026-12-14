# 10. Event-driven factory: the merge queue

- **Hand-built branches land through the merge queue with `factory land <branch> [--title <t>]`** (decision changed
  2026-12-10, wi_7f6caf83; see History), never a direct push. Capability `land.branch` stores one local item per
  branch head (hash of branch and head sha; a rerun adds none), `land_requested` names the owner as approver, a
  conflicting branch is refused with its files; after one review the unit calls `mergeLocal`; it lands on a green check.
- **The merge queue** (decision changed 2026-12-12, wi_d779407a; earlier changes: see History). **One bad entry
  cannot block it.** (1) Before any check, a queue step compares each waiting entry's new migration files
  (`merge-queue.clash.ts`; file names from git) with the base and the entries ahead. An entry whose timestamp another
  file uses leaves to merge_pending; the reason names both files and the next free minute. The earlier entry stays; a
  failed read lets an entry stay (the naming test is the final check). (2) A red batch that splits marks each member a
  suspect at its branch head (`suspect_head`). A batch ends before the first suspect, which is checked alone once it is
  the head; a green check or a new commit clears it. So a moved base never repeats a red batch.
  A red check for failing checks names what broke and sends the item back: the `merge-check` run's red result (`why: checks`) holds the failing command,
  its exit text, the failing tests by name (`failing_tests`, at most 10, as the implement run's `checks_failed`; parsing
  and the one rerun: see History) and the output tail (`output_tail`, at most 2000 characters, through the egress scan first; a
  flagged tail is withheld whole as null, the names are kept). The queue removes the entry with a reason naming the
  failing tests (with none, the command and its exit text) and sends the item back to an implement run as a loop
  (`merge_check_failed`: stage RUNNING, loop_count + 1, one implement run keyed by the new loop), whose prompt lists
  the names in a fenced, untrusted section; at `max_loops` it blocks on a human (`max_loops`) and the message says
  so. The item moves first, conditionally on it still waiting for the merge, then the entry leaves, so a repeat
  changes nothing. No base rerun first: a test that also fails on the base still sends the item back. A conflict, a
  check run that could not run and a check that timed out keep the item at merge_pending, with no loop counted.
  **Batch check (2026-12-11, wi_90fde541):** with two or more entries waiting and none being checked, the queue takes
  the first 5 (`BATCH_CAP`, no setting) in queue order, gives them one `batch_id` and one run key
  (`<batch_id>:batch:`). One `merge-check` run merges their branches in order on a scratch copy of the base and runs
  the checks once. A conflicting branch is dropped at once (`dropped`; `included` lists the rest): its entry leaves and
  its own resolve run starts (05-merge-conflict); the others carry on. Green: each included entry becomes `passed` with
  its own head and lands as its own merge commit, in queue order. Red (`checks`): one branch left is blamed (`checksRed`,
  its own fix run); more, the first half is a new batch (bisect), the second waits `queued`, suspects. Fixes
  never happen inside a batch; `base_red` blames no one. `merge_queue.depth` applies only while one entry waits (checked
  alone). The batch is on the entries and every move is conditional, so a restart or replica continues it.
  A local change merges only through
  the `merge-queue` unit, one `MergeQueue` actor per project and base branch (state table
  `src/controller/actors/merge-queue/`, snapshots `controller_merge_queues` and `controller_merge_queue_entries`; each entry is
  a `MergeQueueEntry` actor; the queue id is a hash of project and base, so any length fits a key). Entry: only
  a ready change (merge_pending: reviewed, its own checks green) approved by `factory merge` / the Merge button (the
  approver role) or by auto mode where its tier allows, so a change waiting on a person is never in the queue. A
  branch that conflicts with the base is refused at once. Check: each of the first `merge_queue.depth`
  entries gets a `merge-check` run (`src/worker/runs/merge-check/`, no agent, no push), all out at once, which merges
  the branches of the entries ahead of it and then its own onto the base in a fresh run folder, records each
  branch's head, and runs the install command and the checks there. `merge_queue.depth`
  (`src/controller/settings/merge-queue-depth.setting.ts`, PR only, 1 to 10): solo default 1 (RFC 0009),
  enterprise speculative depth N, 2 typical (RFC 0015 §7). A green check passes the entry (`passed`, with its
  `heads`); the head lands once it passed. Landing: for an automatic entry, auto mode and the controller's service
  passport are checked again (a person may have switched to manual, a stop condition fired); then the
  `before_merge` hooks (a veto removes the entry with the hook's reason); then the merge leaves through outbound
  (below), which moves the base only while it is at the commit the check expects (the checked base for an entry nothing was ahead of, else
  the commit the last entry ahead landed as) and the
  branch is still at the head its check merged. **A passed check survives a base move that cannot affect it (decision
  changed 2026-12-11, wi_af4124eb; see History).** At the landing `keptBase` (`base-move.ts`) decides by git and the
  test graph, no test run, no agent. It keeps the result only when (1) no file changed from the checked base to the
  new tip is a hub, on the full list (`matchesFull`) or under an always-run entry; (2) the tests those files reach
  (`reachedTests`, the walk of `selectTests`) are none its run recorded (`test_selection`; full or missing re-checks);
  (3) its branch merges onto the new tip cleanly; (4) none of its files changed on the base. Any doubt (a failed read,
  no graph, a batch entry, an entry checked with it behind) re-checks. Kept, its base moves to the new tip and it lands
  unchecked again. Trade-off (owner): the landed tree can differ from the checked tree in files the entry's tests
  don't reach; the batched full suite on main catches what this misses (03-risk). Otherwise a moved base, or a commit
  on the branch, sends the entry and every entry checked with it ahead back to be checked. Restart: a check stores the base tip it starts on (`base_sha`); a queue step that reads
  another tip (a hand push) cancels the entry's runs, moves it back to queued at its place (conditional on its run),
  rebuilds the entries behind it, and checks it again on the new tip in the same step. Not while the head has passed
  or lands; the landing's moved-base refusal stays the last guard. The landed merge is noted for the batched full suite on main (03-risk; a poll step, not the landing).
  - The landing as an outbound delivery (decision changed 2026-11-09, RFC 0015 M7/M8). `LocalMergeUnit.requestMerge`
    writes one `merge` action in the unit's commit (the kernel's `intent` write), keyed `merge:<entry>:<check run
    key>` (one per check, so an entry checked again after a moved base lands anew), to the destination
    `git:<host id>:<base>`, with the branch, the expected base and head, the commit message, the entry id and its check.
    Outbound's `local` target makes it through `LocalGit` (`src/outbound/targets/local-git.ts`, the target's
    dependency in `TargetDeps.git`, built from the sandbox the role holds; the sandbox's `mergeLocal` is the only git
    write) and records the outcome as the action's `delivered_ref`: merged (sha, already, checkouts not updated),
    moved (the base or the branch moved, also a base that moves while the merge runs, or they conflict now: the
    entry is checked again and the check names the conflicts) or refused. The queue stays `merging` until `DeliveryCompleted`: the outbox unit hands the delivered
    `merge` to `merge-queue.mergeDelivered`, which closes the item (`LocalMergeUnit.merged`), marks the entry merged and tells the entries behind it the commit it landed as, or sends it
    back, or removes it with the refusal; then gives the queue back and moves on. Only an entry still `merging` under
    that check changes, so a redelivered or late result changes nothing. A delivery that throws (a git lock, a full
    disk) is retried by outbound with its batch's backoff, holding the destination; the entry stays `merging`
    meanwhile and lands when the retry does. A merge written but not recorded delivered (a crash in the target) is
    delivered again and finds the branch in the base (`already`), so it lands once. The lease: not extended for
    outbound's delay; a takeover after `lease_ms` is safe instead because the request is keyed and the landing is a
    reconcile step: it finds the keyed action, requests nothing again, re-runs neither the auto-mode check nor the
    hooks, and applies the result itself when the action is delivered (a lost or failed DeliveryCompleted). A close
    that did not apply throws, so the delivery result is retried (the bus's nack) or the takeover applies it.
  - The base push (its own destination `git:<host id>:<base>:push`, after the merge; 05-sources.md "Base push";
    decision changed 2026-11-09, outbound review finding 3, see History). Not in one order with the merges: a
    remote that is down, a token that expired or a protected branch that refuses the push holds no later local
    landing; the key keeps the push at most once and each push syncs the remote base first, so pushes need no order
    with the merges. With a remote to push to (a
    forge with `pushBase` and a sandbox with `syncBase`), the delivered merge stores one `push_base` action keyed
    `push_base:<item>:<merge sha>` before the item's close, so a crash between them pushes once. The `local` target
    fetches the remote base, merges it into the local base when it moved, and has the forge push conditionally on
    the remote sha it read; a failure is a retried delivery; a remote base that conflicts is delivered as a conflict
    and posts nothing: Needs you shows it as one row per base (`FactoryStore.listBasePushBacklogs`, design
    05-sources, Local items). The status page reads it through `FactoryStore.getBasePush` (the newest
    `push_base` action, its batch's failed tries).
  - Git destinations (decision changed 2026-11-09, outbound review findings 2 and 5; see History). A git write
    (a run's push and PR, a landing, a base push) names the machine whose factory repo holds it by a stable host
    id, not `os.hostname()`: the state dir's `host-id` file (`src/runtime/host-id.ts`), written once (the short
    hostname then plus a random suffix, linked in place so two processes starting at once keep one) and read by the
    controller, the worker pool and `factory session` on that machine. A renamed laptop or a new network name
    orphans nothing. Tests and a process built without one use the host `local`. Solo default (one controller, the
    SQLite store, `gitHost(stateDir, "sqlite")`): the controller flushes every `git` destination whatever its host,
    so the merge and the push run where the factory repo is, with no setup, and a destination recorded under an
    older id is still sent; with no forge there is no push. Enterprise setting (several replicas on a shared store):
    each replica flushes its own host id's destinations (`git:<host id>`) and the `local` host's (the carried base
    pushes, which any replica pushed before), so a landing is made in the factory repo of the replica that took the
    queue, and its push follows from there; the merge queue's row serializes landings across replicas, the keyed
    actions and outbound's batch claim make each merge and push once. The branches of local items must be in that
    replica's factory repo (a shared factory repo, or one controller host). A landing taken over by
    another replica whose merge targets the first replica's host waits for that host, which has the item's branch. Red, a failed check run, or a
  check that did not come back in time: the entry leaves with the reason posted on the item (which stays in
  merge_pending, except after failing checks: sent back to implement, above), every entry checked with it ahead is rebuilt (queued again), and the queue moves on. A result or
  timer moves an entry only while it is still on that run (`run_key` in the conditional update), so the result of
  a replaced check never passes the rebuilt entry. The time limit: starting a check emits a delayed
  `MergeCheckTimedOut{entry_id, run_key}` on `controller.events`, due after max_attempts × (run_timeout_ms +
  lease_ms + retry_max_ms), every attempt the reaper may give the run with its longest backoff. Crash safety: the
  timer is emitted before the entry moves to checking, and the run is queued after it; a checking entry whose run
  is missing gets it again on the next step. The queue is taken for a landing conditionally on its version and given
  back in a `finally`; a landing whose process died is taken over after `lease_ms`, and a head left `merging` (a
  throw) is landed again. `land` is safe to repeat: an item already closed by its merge is landed, a branch already
  in the base closes the item on that base, and a close that did not apply after the base moved throws so it is
  landed again. A result whose decision threw is not acked, so the next runs step decides it again. The leave step never removes a `merging` entry. Queue states: `checking` while a check is out,
  `merging` while the head lands (nothing starts meanwhile). Every move is conditional on the state it leaves;
  entries of one queue are made one at a time (the queue row is locked). Auto mode tries once per passed review run. Not built yet: a `paused` state, the `github-change` delivery (full list in History).

- Replaced decisions are in [history/10-event-driven.md](history/10-event-driven.md), the history of the event-driven factory these decisions were split from on 2026-12-13.
