# Shared review and delivery pilot

Run these commands from the fork root after building the workspace packages.

```sh
pnpm exec vitest run tests/fork-memory-pilot.test.ts
pnpm exec tsx scripts/fork-memory-pilot.ts
```

The script prints one JSON record per burst with expected and delivered observation IDs, section IDs, callback counts, timings and rendered UTF-8 bytes. A mismatch sets a failing exit status. Each process count uses a new temporary home, project and SQLite store. Random paths and identities change the IDs between runs.

## Synthetic workload

The sender records two revisions of `a.ts#foo` before the readers subscribe. The first is stale. All Node readers signal readiness before the controller starts a burst. They reuse processes across phases with fresh session IDs. Each should receive only the current observation once and resolve exactly one current section. The same recipient on a second hook, a session interested in `other.ts` and a Codex session with the same ID as the Claude recipient should each receive nothing.

The counter runs immediately before `loadImpactIndex`. Cold readers expect one shared callback. Warm readers expect none. During the edit phase the controller changes a linked heading inside an in-flight build, checks that lookup returns no result, then releases readers against the new heading. For recovery it kills a separate owner with SIGKILL inside its callback before indexing. Both phases count this extra callback separately and expect one fresh build among the readers.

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

## Limits

The replay simulates hooks with synthetic data and local processes. [Host observations](../lat.md/explanation/memory-hosts.md) separately cover real Codex and Claude Code binaries with loopback model responses. Their marker tests establish the next context boundary. This pilot does not measure host latency, installed matcher coverage, private history recall, paid inference or end-to-end developer time. An ordinary short hook can time out before a reader in this pilot, especially during recovery.

[Patch choice trials](fork-memory-outcomes.md) measure a separate task. One burst per condition cannot support a throughput guarantee or a recommendation to change defaults.
