# After the registration of «Агрент ООД»

> **DRAFT for the owner and their lawyer (OD10). Not legal advice.**
> Owner ruling 2026-12-21 (OD35): the operator and data controller is
> «Агрент ООД». It was registered on 30 December 2026 (owner, 2026-12-31).

## The company

| Field | Value | Where |
|---|---|---|
| ЕИК | 209091722 | `records-of-processing.md`, `dpia-social-features.md`, `dsa-size-determination.md`, `dsa-transparency-report-template.md` |
| ДДС number | BG209091722 — not to be used yet: VIES answered "not valid" on 2026-12-31. The company number exists from registration; the ДДС registration is separate (НАП) | `records-of-processing.md`, `dsa-size-determination.md` |
| Registered address (седалище и адрес на управление) | not in this repository, which is public: a seat can be somebody's home (`deploy/env.prod.example`). It is on `/privacy`, from the server's settings | — |
| Date of registration | 30 December 2026 | `dsa-size-determination.md` (start of the first financial year) |

## Production settings that switch with it

The live `/privacy` page names the controller from three VM env vars:
`PRIVACY_CONTROLLER_NAME`, `PRIVACY_CONTROLLER_ADDRESS`,
`PRIVACY_CONTROLLER_PHONE`. They named the previous entity
(«Инфлект» ЕООД) until Агрент ООД existed, because a privacy notice naming a
company that is not yet registered would name no legal person. The switch is
an operator action on the VM:

1. Set the three vars in `/opt/agrent/.env` to Агрент ООД's registered name
   with its ЕИК, address and phone — no ДДС number until VIES shows it as valid (back the file up first, per `CLAUDE.md`).
2. **Recreate the container** — `docker compose up -d app`. Watchtower never
   re-reads `env_file`, so no deploy picks the change up (`CLAUDE.md`,
   "A NEW ENV VAR NEEDS A CONTAINER RECREATE").
3. Verify by name only: `exec -T app printenv | sed -n
   's/^\(PRIVACY_CONTROLLER_NAME\)=.*/\1 PRESENT/p'`, then read `/privacy` in
   a browser.
4. Read `/terms` in a browser: «С кого се договаряте» shows the same name,
   address and phone. The Terms read the same three variables (#3845), so
   there is nothing to set for them — only to check. If the section still
   shows the PREVIOUS company's name (the variables name it today), the
   container did not pick the new values up (step 2); the generic sentence
   «организацията, която стопанисва тази инсталация» appears only if the
   variables are unset altogether.
5. **Move the Terms version in the same deploy** (#3846): a build with a new
   `TERMS_VERSION` and every earlier version in `RETIRED_TERMS_VERSIONS`
   (`src/lib/legal/terms.ts`). The provider's name on `/terms` comes from the
   variables in step 1, so it changes with no new version unless this step
   is done; with it, every existing account is asked once to accept the
   Terms that name Агрент ООД. A hard precondition of the launch
   (`docs/runbooks/launch.md` step 0).
6. Fill the documents in this folder, in the PR that moves the version.

## Why this blocks the launch

`docs/runbooks/launch.md` carries a hard precondition (step 0): the national
launch (OD29) waits until Агрент ООД is registered AND `/privacy` and the
Terms name it. Opening registration to all of Bulgaria under a notice that
names a different controller would give every new user the wrong answer to
"who holds my data".
