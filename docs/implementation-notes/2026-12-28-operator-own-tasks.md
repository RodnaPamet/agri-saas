# 2026-12-28 — A machine operator sees their own tasks

**Commit:** `fix(tasks): a machine operator lists and opens only their own tasks`

## Design

Owner decision 2026-12-28: a МЕХАНИЗАТОР sees the tasks assigned to them, and
every task on a parcel, which that parcel's screen lists. No others.

The role is confined by address (`isOperatorAllowedPath`), and the task
addresses are open to it because its work is there. What it reads behind them
is decided in the usecases:

- `mayList` adds `onlyAssignedTo` to every list and to the counts. It is ANDed
  with what was asked, so asking for a colleague's tasks finds nothing.
- `assertOperatorMayOpenTask` lets a task be opened when it is theirs or touches a
  parcel (`taskParcelIds`, the same definition the parcel's screen uses).
  Anything else answers `TASK_NOT_FOUND`, as a task that does not exist, and
  the status and weed writes answer the same.

`seesOwnTasksOnly` reads the role, or `confinedOperator`, which `getTenantCtx`
sets from the membership: a custom role may call an operator something else.

## Decisions

- **A colleague's task on a parcel can be commented on.** Decided by the owner
  the same day: somebody on the same field can leave a word.
- **Narrowed, not refused.** `?scope=all` answers with their own tasks rather
  than 403, so a client that always sends it keeps working.
- **A custom role that may change tasks is not narrowed.** A farm that let its
  operator edit and assign every task meant them to see them, and hiding what
  they can still change by id would only look like a limit.
- **The assistant for this role (its own change) is narrower still**: own
  tasks only, even on a parcel.

## Undo

Revert the commit. There is no migration and no stored data changes.
