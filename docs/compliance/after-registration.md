# To fill once «Агрент ООД» is registered

> **DRAFT for the owner and their lawyer (OD10). Not legal advice.**
> Owner ruling 2026-12-21 (OD35): the operator and data controller is a NEW
> company, «Агрент ООД», whose registration is in progress. Until it is
> entered in the Търговски регистър, every document in this folder names it
> with placeholders. This is the ONE list of what to fill in afterwards.

## The placeholders

Each appears verbatim in the files listed, so `grep -rn "регистрацията е в
процес\|registration in progress" docs/compliance` finds every one.

| Field | Bulgarian placeholder | English placeholder | Where |
|---|---|---|---|
| ЕИК | «[ЕИК — регистрацията е в процес]» | "[ЕИК — registration in progress]" | `records-of-processing.md`, `dpia-social-features.md`, `dsa-size-determination.md`, `dsa-transparency-report-template.md` |
| Registered address (седалище и адрес на управление) | «[Адрес — регистрацията е в процес]» | "[Registered address — registration in progress]" | `records-of-processing.md`, `dsa-size-determination.md` |
| ДДС number | «[ДДС № — регистрацията е в процес]» | "[VAT no. — registration in progress]" | `records-of-processing.md`, `dsa-size-determination.md` |
| Date of registration | — | "[date of registration]" | `dsa-size-determination.md` (start of the first financial year) |

## Production settings that switch with it — NOT before

The live `/privacy` page names the controller from three VM env vars:
`PRIVACY_CONTROLLER_NAME`, `PRIVACY_CONTROLLER_ADDRESS`,
`PRIVACY_CONTROLLER_PHONE`. **Today they name the previous entity
(«Инфлект» ЕООД), and they are deliberately left alone** until Агрент ООД
exists — a privacy notice naming a company that is not yet registered would
name no legal person. The switch is an operator action on the VM, after
registration:

1. Set the three vars in `/opt/agrent/.env` to Агрент ООД's registered name,
   address and phone (back the file up first, per `CLAUDE.md`).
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
6. Replace the placeholders above in this folder in one PR.

## Why this blocks the launch

`docs/runbooks/launch.md` carries a hard precondition (step 0): the national
launch (OD29) waits until Агрент ООД is registered AND `/privacy` and the
Terms name it. Opening registration to all of Bulgaria under a notice that
names a different controller would give every new user the wrong answer to
"who holds my data".
