# Shared review and delivery pilot

The final run returned all 144 current reviews and delivered all 144 expected observations once. The two earlier runs missed results. All three used synthetic fixtures and a 15-second budget. Only one cold read in the final run finished within the ordinary 400 ms dispatch budget.

Run these commands from the fork root after building the workspace packages.

```sh
pnpm exec vitest run tests/fork-memory-pilot.test.ts
pnpm exec tsx scripts/fork-memory-pilot.ts
```

The script prints one JSON record per burst with expected and delivered observation IDs, section IDs, callback counts, timings and rendered UTF-8 bytes. A mismatch sets a failing exit status. Each process count uses a new temporary home, project and SQLite store. Random paths and identities change the IDs between runs.

## Synthetic workload

The sender records two revisions of `a.ts#foo` before the readers subscribe. The first is stale. All Node readers signal readiness before the controller starts a burst. They reuse processes across phases with fresh session IDs. Each should receive only the current observation once and resolve exactly one current section. The same recipient on a second hook, a session interested in `other.ts` and a Codex session with the same ID as the Claude recipient should each receive nothing.

In the recorded runs, the callback counted builds immediately before `loadImpactIndex`, and the controller killed the recovery owner before indexing. The current script counts builds and interrupts the owner in the same callback after `loadImpactIndex` returns and before publication.

Cold readers expect one shared callback. Warm readers expect none. During the edit phase the controller changes a linked heading inside the callback, checks that lookup returns no result, then releases readers against the new heading. For recovery it kills a separate owner with SIGKILL inside its callback. Both phases count this extra callback separately and expect one fresh build among the readers.

## Measurements

Each latency covers one reader from receipt of the start message through review lookup, delivery and acknowledgement. Nearest-rank percentiles exclude process startup, the controller's fixture changes, owner termination and the negative controls. Recovery includes waiting for the dead owner's lease. A 15-second deadline allows that wait. The renderer has 1,024 bytes per delivery. Bytes count the first hook’s injected observation including its notice. Review section IDs are checked separately.

### Initial run under load

Node 26.15.1 on macOS arm64 shared the machine with the end of the test suite. The controller called the real scoped review lookup, then sent normalized synthetic events through the delivery pipeline. Each delivered observation occupied 177 bytes.

| Readers | Phase | Builds + interrupted | Reviews | First deliveries | p50 ms | p95 ms | Bytes |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | cold | 1 + 0 | 1 | 1 | 759.7 | 759.7 | 177 |
| 1 | warm | 0 + 0 | 1 | 1 | 19.5 | 19.5 | 177 |
| 1 | edit | 1 + 1 | 1 | 1 | 197.7 | 197.7 | 177 |
| 1 | recovery | 1 + 1 | 1 | 1 | 4947.6 | 4947.6 | 177 |
| 5 | cold | 1 + 0 | 5 | 5 | 924.6 | 935.0 | 885 |
| 5 | warm | 0 + 0 | 5 | 5 | 40.4 | 50.5 | 885 |
| 5 | edit | 1 + 1 | 5 | 5 | 508.2 | 534.0 | 885 |
| 5 | recovery | 1 + 1 | 3 | 5 | 5370.3 | 5381.0 | 885 |
| 10 | cold | 1 + 0 | 8 | 10 | 942.3 | 1077.0 | 1770 |
| 10 | warm | 0 + 0 | 10 | 10 | 48.3 | 84.1 | 1770 |
| 10 | edit | 1 + 1 | 10 | 10 | 641.1 | 704.5 | 1770 |
| 10 | recovery | 1 + 1 | 7 | 10 | 5118.2 | 5172.0 | 1770 |
| 20 | cold | 1 + 0 | 19 | 18 | 1029.6 | 1146.1 | 3186 |
| 20 | warm | 0 + 0 | 20 | 20 | 79.3 | 170.4 | 3540 |
| 20 | edit | 1 + 1 | 19 | 20 | 651.3 | 719.9 | 3540 |
| 20 | recovery | 1 + 1 | 13 | 20 | 5255.9 | 5304.2 | 3540 |

The driver exited 1. Ten of 16 bursts passed every check. Across 144 reads, all builds matched the expected counts. Sixteen reviews returned no section, including twelve during recovery. No reader received an outdated section. During the 20-reader cold burst recipients 4 and 5 received nothing on the first event and got the current ID on the second. The remaining 142 got it exactly once on the first event. No stale, unrelated or cross-provider observation appeared. The run does not isolate the cause of the missing results.

### Read-only lease checks under load

The second run used `9cb4eb0` during the test suite. It exited 1. Eight bursts passed. All callback counts matched, but 19 reviews returned no section. Five observations arrived only on the repeat hook. The run had no stale or unauthorized results. The two runs had different background activity and cannot establish the effect of the change.

| Readers | Phase | Builds + interrupted | Reviews | First deliveries | p50 ms | p95 ms | Bytes |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | cold | 1 + 0 | 1 | 1 | 667.9 | 667.9 | 177 |
| 1 | warm | 0 + 0 | 1 | 1 | 56.3 | 56.3 | 177 |
| 1 | edit | 1 + 1 | 1 | 1 | 309.9 | 309.9 | 177 |
| 1 | recovery | 1 + 1 | 1 | 1 | 5175.8 | 5175.8 | 177 |
| 5 | cold | 1 + 0 | 5 | 5 | 621.2 | 632.4 | 885 |
| 5 | warm | 0 + 0 | 5 | 5 | 38.4 | 53.6 | 885 |
| 5 | edit | 1 + 1 | 4 | 5 | 612.3 | 617.6 | 885 |
| 5 | recovery | 1 + 1 | 4 | 5 | 5217.7 | 5231.2 | 885 |
| 10 | cold | 1 + 0 | 10 | 9 | 557.8 | 599.4 | 1593 |
| 10 | warm | 0 + 0 | 10 | 10 | 46.9 | 94.1 | 1770 |
| 10 | edit | 1 + 1 | 9 | 10 | 571.0 | 630.7 | 1770 |
| 10 | recovery | 1 + 1 | 7 | 10 | 5087.2 | 5111.0 | 1770 |
| 20 | cold | 1 + 0 | 17 | 17 | 787.8 | 872.4 | 3009 |
| 20 | warm | 0 + 0 | 20 | 20 | 64.6 | 143.9 | 3540 |
| 20 | edit | 1 + 1 | 20 | 19 | 519.3 | 582.0 | 3363 |
| 20 | recovery | 1 + 1 | 10 | 20 | 5078.1 | 5302.9 | 3540 |

### Rechecking SQLite sidecars and budgeting lock waits

The third run used `5f0ccb3` while the suite continued. It exited 0. All 16 bursts passed, including each killed owner and each edit during a build. Every recipient saw exactly the current ID on the first hook and nothing on repetition. No stale, unrelated or cross-provider evidence appeared.

| Readers | Phase | Builds + interrupted | Reviews | First deliveries | p50 ms | p95 ms | Bytes |
| ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 1 | cold | 1 + 0 | 1 | 1 | 447.8 | 447.8 | 177 |
| 1 | warm | 0 + 0 | 1 | 1 | 9.5 | 9.5 | 177 |
| 1 | edit | 1 + 1 | 1 | 1 | 142.5 | 142.5 | 177 |
| 1 | recovery | 1 + 1 | 1 | 1 | 4907.0 | 4907.0 | 177 |
| 5 | cold | 1 + 0 | 5 | 5 | 413.2 | 420.5 | 885 |
| 5 | warm | 0 + 0 | 5 | 5 | 20.0 | 42.2 | 885 |
| 5 | edit | 1 + 1 | 5 | 5 | 238.0 | 252.9 | 885 |
| 5 | recovery | 1 + 1 | 5 | 5 | 5010.3 | 5028.6 | 885 |
| 10 | cold | 1 + 0 | 10 | 10 | 550.2 | 581.8 | 1770 |
| 10 | warm | 0 + 0 | 10 | 10 | 41.1 | 108.8 | 1770 |
| 10 | edit | 1 + 1 | 10 | 10 | 460.3 | 474.4 | 1770 |
| 10 | recovery | 1 + 1 | 10 | 10 | 5339.4 | 5387.6 | 1770 |
| 20 | cold | 1 + 0 | 20 | 20 | 427.5 | 548.5 | 3540 |
| 20 | warm | 0 + 0 | 20 | 20 | 51.2 | 120.1 | 3540 |
| 20 | edit | 1 + 1 | 20 | 20 | 517.8 | 588.4 | 3540 |
| 20 | recovery | 1 + 1 | 20 | 20 | 5268.7 | 5424.8 | 3540 |

The default dispatch budget in `src/fork/memory/dispatch.ts` is 400 ms. Of 36 readers per phase, 35 cold, zero warm, 30 after edits and all 36 during recovery exceeded that duration. These counts describe elapsed time in the pilot. Running with an actual 400 ms deadline changes lock waits and can omit evidence. The counts cannot predict how many real hooks would succeed.

## Limits

The replay simulates hooks with synthetic data and local processes. [Host observations](../lat.md/explanation/memory-hosts.md) separately cover real Codex and Claude Code binaries with loopback model responses. Their marker tests establish the next context boundary. This pilot does not measure host latency, installed matcher coverage, private history recall, paid inference or end-to-end developer time. An ordinary short hook can time out before a reader in this pilot, especially during recovery.

[Patch choice trials](fork-memory-outcomes.md) measure a separate task. One burst per condition per revision cannot support a throughput guarantee or a recommendation to change defaults.
