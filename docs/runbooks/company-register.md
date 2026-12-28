# Runbook: company names from the Търговски регистър

Agrent keeps its own small copy of the register's company names (OD21, #3862).
A person who types their ЕИК sees the registered name, and staff see it beside a
farm's claim. The copy is empty until somebody does the steps below, and the
product works without it: the name is simply not shown.

**The files are not fetched by the server.** The source answers Bulgarian
addresses only, and its files list people, whom Agrent must never hold. So a
person downloads them, takes the companies out on their own computer, and sends
only that small file to the server.

## What is needed

| | |
|---|---|
| Source | data.egov.bg, «Търговски регистър», Агенция по вписванията: <https://data.egov.bg/data/view/2df0c2af-e769-4397-be33-fcbe269806f3> |
| Licence | CC0 |
| Format | XML, one file for each day the register published |
| How often | daily |
| Goes back to | January 2021 as downloadable files. A company with no entry since then has no name here |
| Size of the daily files | **not published, not measured.** Check it on the first download |

Not confirmed, because the site could not be reached while this was built: the
format above comes from the register's published export tool
(`github.com/governmentbg/brra-opendata`), and the dates and the address rule
from the notes of another project that reads the same files
(`github.com/StephenAbbott/opencheck`). **Try one real file first** (step 2).

## Steps

1. **Download**, from a Bulgarian address, every XML file into one folder outside
   the repository. Keep the folder. There were about 1,800 files by November
   2026, so do it with a script, not by hand; the second project named above has
   one (`backend/scripts/fetch_bg_tr.py`), which is not ours: read it before you
   run it. Files must end in `.xml` or `.xml.gz`; unpack a `.zip` first. The rest
   of the name does not matter.
2. **Take the companies out**, on your own computer, in a checkout of this
   repository after `npm ci`:

   ```bash
   npx tsx scripts/company-register-extract.ts <folder> companies.ndjson.gz
   ```

   It prints how many companies were written and left out, the number left out for
   each legal form (the register's codes, no names), which files it did not
   read, and the gaps of more than a week. A gap means files are missing from the
   folder, or a long holiday.

   On the first real file, read the legal forms. `ET`, `SD`, `KD`, `KDA`, `KCHT`,
   `BFLE` and `FOUND` belong there. Any other large number, such as a code that
   looks like ООД, `(none)` or `(not a code)`, means a code is spelt differently
   from the published one: stop and report it. A few under `EOOD` or `OOD` are
   names with «ЕТ» or a personal number in them, or records with a wrong number.

   Zero companies, or an error, means the real format differs from the published
   one: stop and send the message to whoever maintains the code, not the file.
3. **Look at it** before it leaves your computer. It must hold companies only:

   ```bash
   gzip -dc companies.ndjson.gz | head -5
   ```
4. **Send it to the server and import it:**

   ```bash
   gcloud compute scp companies.ndjson.gz agrent:/tmp/ --zone europe-west1-b
   gcloud compute ssh agrent --zone europe-west1-b
   cd /opt/agrent
   sudo docker compose -f docker-compose.vm.yml exec -T app sh -c 'cat > /tmp/companies.ndjson.gz' < /tmp/companies.ndjson.gz
   sudo docker compose -f docker-compose.vm.yml exec -T app node --max-old-space-size=200 dist/company-register.mjs import /tmp/companies.ndjson.gz
   ```
5. **Remove both copies:**

   ```bash
   sudo docker compose -f docker-compose.vm.yml exec -T app rm /tmp/companies.ndjson.gz
   rm /tmp/companies.ndjson.gz
   ```

`node dist/company-register.mjs status` says how many companies are held, from
when, and how large the table is.

**To refresh**, add the new days to the same folder and repeat from step 2. The
whole folder is needed each time: a file made from the new days alone holds far
fewer companies, and the import refuses it. Once a month is enough for a name
that is only a help.

## Room on the server

Measured on one million made-up companies. The real number is not known.

| | |
|---|---|
| The file | 15 MB |
| The table | 115 MB; up to about 310 MB after several imports that change most names |
| Extra disk while importing | about 450 MB, the table included |
| Time | 10 seconds |
| Memory | 330 MB at most, with the limit in step 4 (555 MB without it). It runs inside the `app` container, which may use 2 GB |

Each import that changes many names also adds to the backups.

## If it says no

The names held before are unchanged, unless it says «The import itself was done».

| Message | Meaning |
|---|---|
| `CUT_SHORT` | The file did not arrive whole. Send it again |
| `NOT_A_COMPANY_FILE`, `NOT_READABLE` | Not a file made in step 2, or damaged |
| `COMPANY_NOT_ALLOWED` | The file holds something that may not be stored. Make it again with the current code |
| `OLDER_FILE` | The copy we hold is newer |
| `FAR_FEWER` | More than a tenth of the companies are gone: usually daily files missing from the folder |
| `ALREADY_RUNNING` | Another import is still going |

`--force` at the end accepts `OLDER_FILE` and `FAR_FEWER`. Use it only when you know why.

## To undo

To stop showing names at once, empty the two tables, as the database owner:

```sql
TRUNCATE "FarmClaimRegisterEntry", "RegisteredCompany";
```

No farm's verification depends on them.
