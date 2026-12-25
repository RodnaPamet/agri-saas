# The A5 release drill

What `docs/reasoning/ROADMAP.md` (A5) calls the scratch drill on the VM, run on 2026-12-22. Kept here so its
figures can be checked and the drill repeated.

- `vm-drill.sh` runs on the VM. It makes its own network, Postgres, Redis and TEI beside production, uses
  production's running image, and removes everything it made when it ends. It writes nothing to a production
  container. It reads the production env file for the answer model's settings and never prints it.
- `drill.ts.txt` is the step runner, one step a process. It was bundled with esbuild into `drill.mjs` and packed with
  the holdout questions (`retrieval-recall-holdout.json`, as `holdout.json`) into the `/tmp/a5.tgz` the script unpacks.
  It is kept as text because it only runs inside that container; nothing builds or typechecks it.

The drill switches advice routing with `ai.advisor-routing`. That flag was retired on 2026-12-24
(`docs/implementation-notes/2026-12-24-advice-safety.md`), so a repeat drops step 5b and the flag lines (and the
branch on the flag in `drill.ts.txt`): every question goes through the advisor.

**What it shows:** the switches for vectors in retrieval and for advisor routing, and an outage of each model. **What it
does not show:** the trace. The trace has no switch of its own, so there is nothing to drill; its reads, the module
gate and its behaviour under load are held by `tests/integration/a5-recovery.test.ts` and
`tests/integration/inventory-trace-access.test.ts`.

## Output of the final run

Two earlier runs are not kept: in the first, every question step failed with a TypeError in the step runner; the
second served steps from the answer cache, which is why the script now flushes its Redis between steps. The lines before the first switch (image,
readiness, migration, seed) are left out. The script prints names, counts, booleans and seconds only, so nothing was
masked. `s` is seconds a question.

```
-- advisor routing on (production state)
{"step":"flag","key":"ai.advisor-routing","enabled":true}
   logs: keyword-only-note=0 embed-fallback=0 unconfigured-note=0 audit-lost=0
tei before baseline: "teiRequests":44
-- 1 baseline, hybrid: retrieve
{"step":"retrieve","rows":[{"results":6,"s":1.2},{"results":6,"s":0.2},{"results":6,"s":0.2},{"results":6,"s":0.2},{"results":6,"s":0.1},{"results":6,"s":0.1}]}
   logs: keyword-only-note=0 embed-fallback=0 unconfigured-note=0 audit-lost=0
tei after baseline: "teiRequests":50
-- keyword-only flag ON
{"step":"flag","key":"ai.keyword-only-retrieval","enabled":true}
   logs: keyword-only-note=0 embed-fallback=0 unconfigured-note=0 audit-lost=0
-- 2 keyword-only flag: retrieve
{"step":"retrieve","rows":[{"results":6,"s":1},{"results":6,"s":0},{"results":6,"s":0.1},{"results":6,"s":0},{"results":6,"s":0},{"results":6,"s":0}]}
   logs: keyword-only-note=1 embed-fallback=0 unconfigured-note=0 audit-lost=0
tei after flag on: "teiRequests":50
-- keyword-only flag OFF
{"step":"flag","key":"ai.keyword-only-retrieval","enabled":false}
   logs: keyword-only-note=0 embed-fallback=0 unconfigured-note=0 audit-lost=0
scratch redis flushed
-- 3 flag off again: retrieve
{"step":"retrieve","rows":[{"results":6,"s":1.3},{"results":6,"s":0.2},{"results":6,"s":0.2},{"results":6,"s":0.2},{"results":6,"s":0.1},{"results":6,"s":0.1}]}
   logs: keyword-only-note=0 embed-fallback=0 unconfigured-note=0 audit-lost=0
tei after flag off: "teiRequests":56
scratch redis flushed
tei paused
scratch redis flushed
-- 4 tei paused: retrieve
{"step":"retrieve","rows":[{"results":6,"s":4},{"results":6,"s":3},{"results":6,"s":3},{"results":6,"s":3},{"results":6,"s":3},{"results":6,"s":3}]}
   logs: keyword-only-note=0 embed-fallback=6 unconfigured-note=0 audit-lost=0
tei unpaused
-- 5a advisor routing on: answer
{"step":"answer","rows":[{"path":"advisor","refused":false,"sources":6,"answered":true,"disclaimer":true,"s":47.5},{"path":"advisor","refused":false,"sources":6,"answered":true,"disclaimer":true,"s":3.8},{"path":"advisor","refused":false,"sources":6,"answered":true,"disclaimer":true,"s":12.8},{"path":"advisor","refused":false,"sources":6,"answered":true,"disclaimer":true,"s":4.8},{"path":"advisor","refused":false,"sources":6,"answered":true,"disclaimer":true,"s":6.4},{"path":"advisor","refused":false,"sources":6,"answered":true,"disclaimer":true,"s":1.3}]}
   logs: keyword-only-note=0 embed-fallback=1 unconfigured-note=0 audit-lost=0
-- advisor routing OFF
{"step":"flag","key":"ai.advisor-routing","enabled":false}
   logs: keyword-only-note=0 embed-fallback=0 unconfigured-note=0 audit-lost=0
scratch redis flushed
-- 5b advisor routing off: answer
{"step":"answer","rows":[{"path":"knowledge-base","sources":6,"answered":true,"s":5.5},{"path":"knowledge-base","sources":6,"answered":true,"s":4.1},{"path":"knowledge-base","sources":6,"answered":true,"s":12.9},{"path":"knowledge-base","sources":6,"answered":true,"s":4.5},{"path":"knowledge-base","sources":6,"answered":true,"s":6.5},{"path":"knowledge-base","sources":6,"answered":true,"s":1.9}]}
   logs: keyword-only-note=0 embed-fallback=0 unconfigured-note=0 audit-lost=0
-- advisor routing ON again
{"step":"flag","key":"ai.advisor-routing","enabled":true}
   logs: keyword-only-note=0 embed-fallback=0 unconfigured-note=0 audit-lost=0
scratch redis flushed
-- 6 answer model unreachable: answer
{"step":"answer","rows":[{"path":"advisor","error":"Error","s":6},{"path":"advisor","error":"Error","s":4.1},{"path":"advisor","error":"Error","s":4},{"path":"advisor","error":"Error","s":4.1},{"path":"advisor","error":"Error","s":4},{"path":"advisor","error":"Error","s":4.3}]}
   logs: keyword-only-note=0 embed-fallback=0 unconfigured-note=0 audit-lost=0
advisory audit rows in scratch db: 
tei container mem: 1.585GiB / 2GiB
production tei: running health=healthy restarts=0 oom=false
readyz: 200
cleanup: containers=0 networks=0 dir=gone
```

How to read it: `teiRequests` counts embedding requests, so it stands still (50) while the keyword-only flag is on
and rises by six when the flag is off again. In step 4, with TEI paused, each question waits the 3-second limit and is
then answered by keyword, six fallbacks logged. In step 5a one question still fell back, right after TEI was resumed.
In step 6 no question got an answer. No advisory audit row was written, because every question found sources; the
refusal path is held by the integration test alone.
