# The production database backup mechanism

These three files are what creates `agrent`'s only backup. They are tracked
here because **they were not**, and that is a defect with a name: #2319 found
that a clean clone could not deploy, because `docker-compose.vm.yml` mounted a
script the repo did not have — satisfied in production by an untracked copy
somebody had placed on the VM. The same shape was reproduced here within hours
of standing the backup up: the script, the unit and the timer existed **only**
at `/usr/local/sbin` and `/etc/systemd/system` on one machine.

If that machine is lost, the backups in GCS survive and the thing that creates
them does not.

| file | installed to | mode |
| --- | --- | --- |
| `agrent-db-backup` | `/usr/local/sbin/agrent-db-backup` | `0755 root:root` |
| `agrent-db-backup.service` | `/etc/systemd/system/agrent-db-backup.service` | `0644 root:root` |
| `agrent-db-backup.timer` | `/etc/systemd/system/agrent-db-backup.timer` | `0644 root:root` |
| `agrent-pgbackrest-backup` | `/usr/local/sbin/agrent-pgbackrest-backup` | `0755 root:root` |
| `agrent-pgbackrest-backup.service` | `/etc/systemd/system/agrent-pgbackrest-backup.service` | `0644 root:root` |
| `agrent-pgbackrest-backup.timer` | `/etc/systemd/system/agrent-pgbackrest-backup.timer` | `0644 root:root` |

The first three are the nightly `pg_dump`. Since P11.3, the dump also copies
the live `/opt/agrent/Caddyfile` to `agrent/config/` in the same bucket,
because that file is untracked and shared with playerz. `.env` is deliberately
NOT copied (#2357). The last three take pgBackRest's base backup into the WAL
bucket (`gs://agrent-wal-hazel`): full on Sunday, differential otherwise. WAL
itself is pushed continuously by Postgres's `archive_command`. See
`docs/backup-restore.md` → "WAL archiving (PITR)".

`deploy/check-drift.sh` hashes all six against the live copies, so the
tracked version and the running version cannot diverge silently — the failure
the Dockerfile pair in that script was added for, where the VM sat three months
behind the repo with the check green.

## What is NOT here, deliberately

The WAL key at `/etc/agrent-wal/gcs-key.json` (0400, owner 999 = the
container's `postgres`), for the `agrent-wal-archive` service account. That
account holds `objectAdmin` on the WAL bucket only, because pgBackRest has to
expire old backups. The bucket's 30-day soft-delete is what protects history
from that key.

The dump's service-account key at `/etc/agrent-db-backup/sa-key.json` (0600 root:root).
This repository is **public**. The key is created with
`gcloud iam service-accounts keys create` and installed file-to-file; its
contents are never printed. It grants `objectCreator` + `objectViewer` on one
bucket and nothing at project level, so it can add and read but **cannot delete
or overwrite**.

That is a claim about this key, not about the machine. An earlier version of
this paragraph said a compromised VM cannot destroy the backup history, and
that does not follow — the VM does not act as this key for anything else it
does. Measured 2026-10-25:

| | |
| --- | --- |
| VM's own identity | `880736019978-compute@developer.gserviceaccount.com` |
| its project role | `roles/editor` |
| bucket bindings | `legacyObjectOwner` + `legacyBucketOwner` → `projectEditor` |
| what caps it today | the VM's OAuth scope, `devstorage.read_only` |

So the delete protection is a **VM attribute**, not a consequence of the role
separation above: widening that scope for an unrelated reason removes it with
nothing here changing. A scope also caps a metadata token regardless of IAM,
which is the same reason a dedicated key was needed at all. #2361 tracks
replacing it with a retention policy — a control that does not depend on who
is asking.

**The same table answers for READING, and there the scope does not help.**
`devstorage.read_only` permits exactly that, so the machine's identity can read
every bucket that grants `projectEditor`, this one included. Two controls
narrow it, and neither is in place yet: the metadata guard stops containers
asking for the identity at all (`docs/runbooks/production-vm.md`, §1d), and
giving the VM a service account with no project role, or removing the
`projectEditor` bindings from the backup buckets, stops the identity itself
from reading.

## Installing or reinstalling

```bash
sudo install -m 0755 -o root -g root deploy/backup/agrent-db-backup /usr/local/sbin/
sudo install -m 0644 -o root -g root \
  deploy/backup/agrent-db-backup.service \
  deploy/backup/agrent-db-backup.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now agrent-db-backup.timer
# P11.3 — only after the stanza exists (docs/backup-restore.md):
sudo install -m 0755 -o root -g root deploy/backup/agrent-pgbackrest-backup /usr/local/sbin/
sudo install -m 0644 -o root -g root \
  deploy/backup/agrent-pgbackrest-backup.service \
  deploy/backup/agrent-pgbackrest-backup.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now agrent-pgbackrest-backup.timer
```

Then prove it rather than assume it — the run is idempotent and writes a new
timestamped object:

```bash
sudo /usr/local/sbin/agrent-db-backup
```

See `docs/backup-restore.md` for the restore procedure and the drill.
