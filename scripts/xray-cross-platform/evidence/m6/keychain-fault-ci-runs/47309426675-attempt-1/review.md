# Both KF02 targets failed before injection

Candidate 18a40a70170865096c4d5735cd8fc709a0aae033634449fc99e17f2dd823dbdd, run 47309426675, attempt 1. Both original cases remain FAIL_INJECTION_NOT_CONFIRMED; neither published its fault checkpoint or confirmed a worker SIGKILL. The final browser observation records workflow Failure in 23m 43s.

| Target | Original artifact | Node worker PID / PGID | Application PID / PPID / PGID |
| --- | --- | --- | --- |
| ARM | 15828992781 | 83268 / 83268 | 83278 / 83268 / 83278 |
| Intel | 15830185470 | 92984 / 92984 | 93074 / 92984 / 93074 |

Both original fixtures record FAULT_WORKER_TREE_UNKNOWN. Successful native process observations and registered identities show the same cause: the direct, real application child uses its own process group. The checkpoint implementation requires every descendant's group to equal the Node worker's group and rejects the application before writing the checkpoint. The same group assumption exists in the corresponding Node validator. This comparison failure is explicit in the originals and is unrelated to the earlier mutable-journal wait race.

Both A applications reached native readiness and completed one real safeStorage roundtrip with 83 ciphertext bytes. All four application actors were registered. However, each application group was absent from journal.ownedGroups; future group handling must prove ownership and exclude foreign processes. Removing the comparison alone would not establish that safety property.

The original production decoder rejects both archives because reduction.json is missing. Case and collection reducers were independently recomputed for each target; all four calls reject missing packages-at-checkpoint.json. Those missing originals follow from the unpublished checkpoint. The first case failures, original fixture failures and collection failures are preserved; no later recovery upgrades them.

Both independent recovery reports pass and match their cases' retained recovery. They verify exact configuration restoration, private-Keychain deletion, stopping 27 individually registered actors per target and no remaining members of groups already listed in each journal. The unregistered application groups are outside that group-list check. These reports cover cleanup of preparation failures, not recovery from an injected KF02 worker failure.

All 180 archive entries, two original ZIPs, artifact metadata and job UI bytes are retained exactly. All 411 source hashes per target match the candidate, giving 822 bindings with identical maps. Stored API metadata and both nested prerequisite K2a archives match normal run 47296148974; current-job normal K2a is separately validated. ARM review used the unchanged candidate modules. After concurrent development altered shared files, Intel review used isolated copies of the exact canonical candidate modules. No new code was used to reinterpret the old failure.

See pair-review.json and each target's failure review and original inventory for hashes and scope. No product code, original report or acceptance status was modified by this review, and no native binary or network action was executed. KF02, whole-fault-run K3 admission, business and publication acceptance remain false.
