# Runbook: company names from the Търговски регистър

Agrent keeps its own small copy of the register's company names (OD21, #3862).
A person who types their ЕИК sees the registered name, and staff see it beside a
farm's claim. The copy is empty until somebody does the steps below, and the
product works without it: the name is simply not shown.

**The server fetches nothing.** Every source of these names also lists people,
whom Agrent must never hold. So a person takes the companies out on their own
computer and sends only that small file to the server.

There are two ways to make the file. Use the first one.

| | 1. The ready-made list | 2. The register's own files |
|---|---|---|
| What it is | One file, made from the register's daily files by the public project `github.com/StephenAbbott/opencheck` | About 1,800 XML files |
| Needs | any internet address | a Bulgarian address |
| Kept up to date by | **one person, by hand, when they choose.** Nobody promises the next one | the Registry Agency, daily |
| Tried on real data | yes, 28 December 2026 | no |

Both hold what the register published since January 2021, under the CC0 licence.
A company with no entry since then has no name here.

You need a checkout of this repository after `npm ci`, and Node 22.13 or newer.

## 1. Make the file from the ready-made list

1. **Download it** into a new folder outside the repository. It is 152 MB, and
   the next step needs 1 GB more for a moment:

   ```bash
   mkdir ~/company-list
   curl -fL -o ~/company-list/bg_tr.sqlite.gz https://github.com/StephenAbbott/opencheck/releases/download/bg-tr-index/bg_tr.sqlite.gz
   ```

   **This file names managers, partners and owners. It never goes to the server,
   into the repository or to anybody else.**
2. **Take the companies out**, in the repository:

   ```bash
   npx tsx scripts/company-register-extract.ts ~/company-list/bg_tr.sqlite.gz ~/companies.ndjson.gz
   ```

   Node says that SQLite is experimental. That is expected.
3. **Check the age.** The first line of the answer says up to which day the list
   goes. Go by that day, not by the date GitHub shows: on 28 December 2026 GitHub
   showed that same day, and the list ended on 30 November. A list a few months
   old still helps, because the name is only a help, but it lacks the newest
   companies and the newest closures. If the day has not moved for half a year,
   the project has probably stopped: use way 2.
4. **Compare the numbers** with the real run of 28 December 2026: 993,182
   companies written and 42,630 left out, of them ET 31,356, FOUND 5,192,
   SD 4,657, KCHT 842, KD 281, EOOD 127, OOD 49, BFLE 47, KDA 37, EUIE 34, and
   8 others. The few under EOOD, OOD and the last 8 are names with «ЕТ», «ЕГН» or
   nine digits in a row, 184 in all; 44 of them are ordinary names with «ЕГН»
   inside a longer word. A new code with a large number means the list has
   changed: stop and report it.
5. **Delete the downloaded list:**

   ```bash
   rm -r ~/company-list
   ```

Then go to «Send it to the server».

It stops and writes nothing when the list has another layout, does not say up to
which day it goes, names a day still to come, or holds fewer than 900,000
companies. Another layout means the project changed its table: whoever maintains
the code reads their `backend/scripts/build_bg_tr_index.py` again first. Never run
anything from that project.

The list is another person's copy, and nothing checks it against the register.
That is acceptable because the name verifies no farm.

## 2. Make the file from the register's own files

Only if the list is gone or too old. The source is data.egov.bg, «Търговски
регистър», Агенция по вписванията:
<https://data.egov.bg/data/view/2df0c2af-e769-4397-be33-fcbe269806f3>. It
publishes one XML file for each day the register published. Their size has not
been measured, and this way has not been tried on a real file: the format comes
from the register's published export tool (`github.com/governmentbg/brra-opendata`).
**Try one real file first.**

1. **Download**, from a Bulgarian address, every XML file into one folder outside
   the repository, and keep it to yourself: these files list people too. Use a
   script, not your hands. The project named above has one
   (`backend/scripts/fetch_bg_tr.py`), which is not ours: read it before you run
   it. Files must end in `.xml` or `.xml.gz`; unpack a `.zip` first. The rest of
   the name does not matter.
2. **Take the companies out**, with the same command and the folder in place of
   the list:

   ```bash
   npx tsx scripts/company-register-extract.ts <folder> ~/companies.ndjson.gz
   ```

   It also prints which files it did not read, and the gaps of more than a week.
   A gap means files are missing from the folder, or a long holiday.
3. **Read the legal forms left out**, as in step 4 above. A large number under a
   code that looks like ООД, `(none)` or `(not a code)` means a code is spelt
   differently from the published one: stop and report it. Zero companies, or an
   error, means the real format differs: stop and send the message to whoever
   maintains the code, not the file.

To refresh this way, add the new days to the same folder and run it again. The
whole folder is needed each time: a file made from the new days alone holds far
fewer companies, and the import refuses it.

## Send it to the server

1. **Look at it** before it leaves your computer. It must hold companies only:

   ```bash
   gzip -dc ~/companies.ndjson.gz | head -5
   ```
2. **Send it and import it:**

   ```bash
   gcloud compute scp ~/companies.ndjson.gz agrent:/tmp/ --zone europe-west1-b
   gcloud compute ssh agrent --zone europe-west1-b
   cd /opt/agrent
   sudo docker compose -f docker-compose.vm.yml exec -T app sh -c 'cat > /tmp/companies.ndjson.gz' < /tmp/companies.ndjson.gz
   sudo docker compose -f docker-compose.vm.yml exec -T app node --max-old-space-size=200 dist/company-register.mjs import /tmp/companies.ndjson.gz
   ```
3. **Remove both copies:**

   ```bash
   sudo docker compose -f docker-compose.vm.yml exec -T app rm /tmp/companies.ndjson.gz
   rm /tmp/companies.ndjson.gz
   ```

`node dist/company-register.mjs status` says how many companies are held, from
when, and how large the table is.

Once a month is enough, and only when the list has moved.

## Room and time

Measured on the real list of 30 November 2026, on a test machine and a test
database. The figures with «about» are from one million made-up companies.

| | |
|---|---|
| The ready-made list | 152 MB, 974 MB unpacked |
| Making the file from it | 55 seconds, 132 MB of memory |
| The file | 14.9 MB, 993,182 companies, of them 19,571 closed |
| The table | 110 MB; up to about 310 MB after several imports that change most names |
| Extra disk while importing | about 450 MB, the table included |
| Time of an import | 14 seconds |
| Memory of an import | 329 MB at most, with the limit in the command (about 555 MB without it). It runs inside the `app` container, which may use 2 GB |

Each import that changes many names also adds to the backups.

## If it says no

The names held before are unchanged, unless it says «The import itself was done».

| Message | Meaning |
|---|---|
| `CUT_SHORT` | The file did not arrive whole. Send it again |
| `NOT_A_COMPANY_FILE`, `NOT_READABLE` | Not a file made by our command, or damaged |
| `COMPANY_NOT_ALLOWED` | The file holds something that may not be stored. Make it again with the current code |
| `OLDER_FILE` | The copy we hold is newer |
| `FAR_FEWER` | More than a tenth of the companies are gone: usually daily files missing from the folder of way 2 |
| `ALREADY_RUNNING` | Another import is still going |

`--force` at the end accepts `OLDER_FILE` and `FAR_FEWER`. Use it only when you know why.

## To undo

To stop showing names at once, empty the two tables, as the database owner:

```sql
TRUNCATE "FarmClaimRegisterEntry", "RegisteredCompany";
```

No farm's verification depends on them.
