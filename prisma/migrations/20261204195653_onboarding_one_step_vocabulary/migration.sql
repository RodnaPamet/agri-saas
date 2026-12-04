-- #3332 — one onboarding step vocabulary, so `currentStep` holds a step the
-- wizard has.
--
-- Three lists disagreed: the client's two, the schema's six (what the route
-- validated), and the usecase's seven (whose answer was PERSISTED). The
-- usecase's `getNextStep` returned the CURRENT step on a lookup miss, so
-- `currentStep` was wrong for five of the six steps a client could send, and
-- for one of them the server stored `ASSETS` — a name its own API rejects.
--
-- Measured on production before writing this (2026-12-04): 4 rows, three
-- NOT_STARTED at `COMPANY_PROFILE` with nothing completed, and ONE row
-- IN_PROGRESS at `FRAMEWORK_SELECTION` with `{COMPANY_PROFILE}` completed —
-- a farm that finished the company profile and, because the two-step client
-- cannot find `FRAMEWORK_SELECTION` in its own list, reopened on the company
-- profile every time. That row is the defect, live, and it is the only row
-- this statement moves.
--
-- `completedSteps` is deliberately NOT pruned. It is the record of what was
-- completed, including under the old vocabulary, and a COMPLETED farm whose
-- list held `REVIEW_AND_FINISH` would otherwise read as unfinished. The
-- metrics count the INTERSECTION with the canonical list instead, which is
-- correct for an old row and a new one.
--
-- No `.down.sql`: nothing is dropped or renamed, and the previous image reads
-- this column as a bare string, so it queries a migrated row fine.
UPDATE "TenantOnboarding"
SET "currentStep" = CASE
        WHEN 'COMPANY_PROFILE' = ANY ("completedSteps") THEN 'TEAM_SETUP'
        ELSE 'COMPANY_PROFILE'
    END
WHERE "currentStep" NOT IN ('COMPANY_PROFILE', 'TEAM_SETUP');
