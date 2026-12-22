# Runbook: the farm-work budget report (P10.10, #1201)

**This report runs once, 30 days after launch.** It is not a guard and not an
alert, and it rolls nothing back (owner ruling 2026-12-22). It answers one
question for the owner: did farm work drop after the national launch?

**The budget.** Journal entries or farm tasks created may fall by **at most
5%** among the farms that already existed. The verdict is advisory. Anything
done about a breach is the owner's call. Nothing in the application reads this
report.

## When

Run it **between launch + 30 days and launch + 60 days**. Earlier, the AFTER
window is short and reads as a drop. Later, the BEFORE window's `UsageEvent`
rows have passed their 90-day retention and section 3 loses its baseline. The launch moment is the
`LAUNCH_OPENED` entry in the `launch` chain of `PlatformAuditLog` (see
[`launch.md`](launch.md)). Use the newest one, as long as no
`LAUNCH_ROLLED_BACK` follows it.

```sql
SELECT action, "occurredAt" FROM "PlatformAuditLog"
WHERE scope = 'launch' ORDER BY "occurredAt" DESC LIMIT 5;
```

If the launch was rolled back and later re-opened, measure from the opening
that stuck, and say so in the report to the owner.

## How

On the VM, as the database owner role. This has to be the owner role, not the
application role: under RLS with no tenant bound, every count would read zero.

```bash
gcloud compute ssh agrent --zone europe-west1-b --command \
  "cd /opt/agrent && sudo docker exec -i agrent-db sh -c 'psql -v ON_ERROR_STOP=1 \
     -U \"\$POSTGRES_USER\" -d \"\$POSTGRES_DB\" -v launch=\"<UTC timestamp>\"'" \
  < docs/runbooks/farm-work-budget.sql
```

The script runs inside a `READ ONLY` transaction, which it rolls back at the
end. It selects counts only: no titles, bodies, names or user ids.

## Reading it

1. **Check the controls first.** If either of them is `false`, stop.
   - `0.1 rls_bypassed` must be `true`. If it is `false`, the role is the wrong one.
   - `0.2 after_window_complete` must be `true`. If it is `false`, it is too early, and a short AFTER window looks like a drop.
   - `0.2b usage_events_before_window_retained` should be `true`. If it is `false`, the run is late: use sections 2 and 4 only, and say so.
2. **Check the denominators.**
   - `0.3` gives the size of each whole table.
   - `1 cohort_farms` gives the number of farms being compared. A farm deleted after launch stays in it, because dropping it would hide the work it lost. `cohort_farms_deleted_since_launch` counts those farms; report it beside the verdict.
   - A cohort of zero or one farm is not a finding. Report it as "too few farms to say".
3. **Section 2 is the budget.** It counts rows created by the cohort farms before and after launch:
   - `journal_entries_*` counts diary entries a person wrote. Sample data and task lines the diary does not record are excluded.
   - `farm_tasks_*` counts `FARM_TASK` and `FIELD_OPERATION` tasks.
4. **Section 3 is a cross-check from telemetry.** These are the `UsageEvent` counts for `treatment_saved`, `activity_saved`, `task_created` and `task_closed`.
   - If they move in the opposite direction from section 2, say so. Do not pick the more flattering of the two.
5. **Section 4 gives the verdicts.**

   | value | meaning |
   |---|---|
   | `true` | AFTER ≥ 95% of BEFORE: within budget |
   | `false` | AFTER < 95% of BEFORE: a drop beyond the budget |
   | `no_baseline` | BEFORE was zero, so there is nothing to compare against |

Send the owner (through the coordinator) the four counts, both verdicts, the
cohort size and the launch timestamp you used. Do not send a percentage
without the counts behind it.

## What it does not tell you

- **Why work moved.** A drop over the Christmas and New Year weeks can be
  seasonal. The windows are 30 days either side of launch, not the same
  calendar weeks a year apart.
- **Anything about new farms.** They are left out on purpose. Including them
  would hide a drop among the farms that were already working.

The SQL is executed against a database by
`tests/integration/farm-work-budget-sql.test.ts` on every CI run. Edit the
script and that test together.
