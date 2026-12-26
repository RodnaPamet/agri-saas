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
does. Measured 2026-10-25, with the role as it stands since 2026-12-23:

| | |
| --- | --- |
| VM's own identity | `880736019978-compute@developer.gserviceaccount.com` |
| its project roles | `roles/logging.logWriter` + `roles/monitoring.metricWriter` (it was `roles/editor` until 2026-12-23) |
| bucket bindings | `legacyObjectOwner` + `legacyBucketOwner` → `projectEditor` |
| what the scope adds | `devstorage.read_only`, whatever IAM says |

Until that change the delete protection was a **VM attribute**: the identity was
a project editor, the buckets grant project editors the legacy owner roles, and
only the scope stood in between. The identity is no longer a project editor, so
those bindings no longer reach it, for deleting or for **reading**. The scope is
now the second control rather than the only one.

Two things to keep true. Do not give the default compute account a broad role
again: the comments in `agrent-db-backup` and `inflect-db-backup` still describe
the old one, because `check-drift.sh` compares those files byte for byte with
the installed copies, so correct them with the next reinstall. And #2361 still
tracks a retention policy, the one control that does not depend on who asks.
The metadata guard, which stops containers asking for the identity at all, is
in `docs/runbooks/production-vm.md`, §1e.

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
