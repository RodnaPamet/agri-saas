# 2026-12-22 — the restore drill runs in the EU (Cloud Build, europe-west1)

## Design

Owner ruling 2026-12-22: the monthly restore drill must not take the backups
out of the EU. It used to download the newest `pg_dump` and the pgBackRest base
backup plus WAL onto a GitHub-hosted runner, whose location GitHub chooses.

```
restore-test.yml (GitHub runner, no backup data)
  └─ infra/restore-drill/submit-and-wait.sh
       gcloud builds submit --region=europe-west1 --async
         --service-account=agrent-restore-drill  --gcs-source-staging-dir=<EU bucket>
       poll status until terminal ── read results/<BUILD_ID>.json ── verdict
  └─ infra/restore-drill/cancel-if-running.sh   (if: cancelled() || failure())

infra/restore-drill/cloudbuild.yaml (Cloud Build worker, europe-west1)
  runner            docker build runner.Dockerfile  (cloud-sdk + static docker, both by digest)
  pg-image          docker build deploy/postgres
  runner-ready      docker version && python3 --version  (fails by name, before the legs)
  dump              run-leg.sh dump  → infra/scripts/restore-test-dump.sh   (records exit, exits 0)
  pitr              run-leg.sh pitr  → infra/scripts/restore-test-pitr.sh   (records exit, exits 0)
  result            write-result.sh  → results/<BUILD_ID>.json, then FAILS unless both legs 0
```

## Files

| file | role |
|---|---|
| `.github/workflows/restore-test.yml` | submits and waits; same schedule, matrix, preflight, summary arms |
| `infra/restore-drill/cloudbuild.yaml` | the build: six steps, `CLOUD_LOGGING_ONLY`, `timeout: 5400s` |
| `infra/restore-drill/runner.Dockerfile` | gcloud + docker client, nothing installed at run time |
| `infra/restore-drill/run-leg.sh` | one leg; records its exit code so the other leg still runs |
| `infra/restore-drill/write-result.sh` | the result object and the build's verdict |
| `infra/restore-drill/submit-and-wait.sh` | the GitHub half's verdict |
| `infra/restore-drill/cancel-if-running.sh` | nothing outlives a cancelled run |
| `infra/scripts/restore-test-pitr.sh` | config through a docker volume, not a host bind mount; `record` facts |
| `infra/scripts/restore-test-dump.sh`, `restore-battery-social.sh` | `record` facts |
| `tests/unit/restore-drill-cloud-build.test.ts` | executes the three GitHub-side scripts against a stub gcloud, and pins the chain |

## Decisions

- **Cloud Build, not Cloud Run or a VM.** Both legs need a docker daemon (the
  production Postgres image, `docker run`, `docker exec`); Cloud Run jobs have
  none. A throwaway VM needs create/delete code and leaks on a lost cancel.
  Regional default pool, not a private pool: no VPC need, nothing to manage.
- **Legs exit 0; the last step decides.** A failed Cloud Build step stops the
  build, and the two backups are independent, so one red leg must not hide the
  other's answer. `write-result.sh` fails the build unless both recorded 0, and
  a leg that recorded nothing counts as failed.
- **Green is proved.** The workflow requires `SUCCESS` AND a result object that
  names the build it submitted. An empty status is retried, then fails; an
  unrecognised one fails at once. The object is read even on failure, because
  it is what says which leg failed.
- **The cloud-sdk image ships no docker client** (measured on 595.0.0's build
  history) **and no `python3` on PATH** (its build asserts
  `! command -v python3`). Hence the two-stage runner image, and
  `write-result.sh` naming gcloud's bundled interpreter.
- **The PITR config travels in a volume.** A bind mount names a path on the
  docker HOST; inside a build step that is the worker, not `/workspace`. The
  same change works unchanged on a laptop, which is why it is unconditional
  rather than a Cloud Build branch.
- **The residual is stated, not argued away.** The trigger identity can submit
  any build, and a build can read the backups. It is narrowed (one workflow,
  one workflow file on `refs/heads/main`, the `production` environment, no bucket role), and
  `docs/compliance/gaps.md` G-18 carries the rest.
- **Not executed end to end before merge.** This container has no docker
  daemon and this session makes no GCP calls, so the first dispatch after the
  GCP setup is the first real run of `cloudbuild.yaml`, the runner image and
  the PITR volume change.
- **Failure output is redacted.** A drill log is not private (Cloud Build's
  log bucket here is `global`; before the move it was a public GitHub log),
  and pg_restore's DETAIL/CONTEXT lines can quote rows. Every psql,
  pg_restore and pgBackRest stderr goes to a file in `$WORK`; on failure only
  its ERROR/FATAL/PANIC lines are printed, with quoted and parenthesised
  values masked (`infra/scripts/restore-log-redact.sh`), and `docker logs`
  goes through the same filter.
- **Constants, not repository variables.** The project, both service
  accounts and the staging bucket are written into the workflow: none is a
  secret, and a variable is one more thing to set before the drill can run.
- **The test runs a step as Cloud Build would**: its args and env from
  `cloudbuild.yaml` with the substitutions applied and nothing else in the
  environment, on a PATH of the image's tools. That is how a missing
  `BUILD_ID` (substitutions are not in a step's env unless declared) and a
  missing `python3` were found: a test that injected both could not see it.
