# 2026-12-28: audit entries name contracts and files by id

**Commit:** see the pull request (#3812).

## Design

An audit row is hash-chained and outlives an erasure. #3833 took people's addresses out of it; text an operator types
could still name somebody. Two kinds usually do: a contract's **counterparty**, who can be trading in their own name,
and an uploaded **file's name**. New rows hold neither.

- **Writers** put a reference in `details`: `contract <id>`, `file <id>`, `evidence <id>` (`lib/audit/subject-refs.ts`).
  `detailsJson` says what changed by field name, without the value.
- **Reading** (`resolveAuditSubjects`) puts the record's CURRENT name back, from this farm's rows only, with at most
  one read per kind for the page. A deleted record is still named until it is purged; after that the id stays.
- **Older rows** hold the text itself. It contains no reference, so it is shown as it was written.
- **Change diffs** from the Prisma extension go through `FREE_TEXT_NAMES` in `audit-redact.ts`: `Contract.counterparty`,
  `CostEntry.supplier`, `Asset.owner`, `FileRecord.originalName`, and an evidence's `title`, `fileName`, `content` and
  `owner`. `changedFields` still lists them.
- **A link added as evidence** to a task or a machine is a reference too. The address can hold a file's name, and a
  shared link opens for whoever reads it.
- **Guard:** `audit-calls-carry-no-protected-values` reads the same list, so a call site that puts a counterparty, a
  supplier or a file name into an entry fails. `title`, `content` and `owner` are common words, so those are refused only
  on an entry about the model that lists them.

## Decisions

- **An evidence title counts as a file name.** An upload without a title takes the file's name as its title, so
  leaving titles in would have left the file names in.
- **Kept, on purpose: the names of machines, blocks, parcels, lots, bins, products, seasons, crop plans, tasks and
  journal entries, and of API keys, custom roles and integrations.** They name a thing. Without them an entry does not
  say what it is about, and a person's name in one is an accident rather than what the field is for. The record of
  processing (P14) says so.
- **Kept: the reason typed for a stock adjustment or a withdrawn harvest lot.** The entry is where that reason is kept.
- **Known remainder: an evidence title inside a task's title.** The expiry reminder (`retention-notifications`) puts it
  there, so deleting that task writes it into the task's entry.
- **Kept: company and promotion names.** They are businesses in the platform's supplier catalogue, entered by staff.
- **Kept: a delivery's `reference`,** the number on the weighbridge ticket.
- **A renamed contract or evidence shows its new name on every entry**, including the ones from before the rename.
  The entry still says when it changed and who changed it, but no longer what the old name was.
- **After a purge the entry has only an id.** That is the point for a person's name, and the cost is that a purged
  evidence row can no longer be told from another by reading the log.
- **`dist/redact-audit-log.mjs`** reads the same field list. Run again, it would also clean these fields from the
  `diffJson` of older rows. It leaves their sentences alone, and nothing runs it on its own.
