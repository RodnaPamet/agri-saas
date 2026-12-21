# Launch compliance pack (P11.4)

> **DRAFT for the owner and their lawyer (OD10). This is not legal advice.**
> Every document in this folder was written from what the code in this
> repository does, on 2026-12-21. It describes the system; it does not decide
> any legal question. Where a fact could not be verified from the repository it
> is marked **TO CONFIRM**, and where only the owner can supply a figure it is
> left as a blank (`____`). Do not publish, file or sign any of it until the
> lawyer has reviewed it.

Part of P11 (#1202). Owner decisions are in
[`docs/adr/0002-social-network-owner-decisions.md`](../adr/0002-social-network-owner-decisions.md).

| File | What it is | Audience |
|---|---|---|
| [`dpia-social-features.md`](dpia-social-features.md) | GDPR Art 35 data protection impact assessment for DMs, channels, public profiles, the AI photo hint, referrals and leads, and moderation | internal, lawyer, CPDP on request |
| [`records-of-processing.md`](records-of-processing.md) | GDPR Art 30(1) records of processing, one entry per purpose | internal, CPDP on request |
| [`dsa-size-determination.md`](dsa-size-determination.md) | Written determination of micro/small-enterprise status under the DSA, and which obligations it exempts | internal, lawyer |
| [`dsa-transparency-report-template.md`](dsa-transparency-report-template.md) | Transparency-report template, Bulgarian and English | **public-facing** once filled |
| [`dsa-transparency-counts.sql`](dsa-transparency-counts.sql) | Read-only SQL that fills the template's counts from `ContentReport`, `ModerationAction` and `StatementOfReasons` | operator |
| [`after-registration.md`](after-registration.md) | The one list of fields to fill once «Агрент ООД» is registered, and the `/privacy` switch that waits for it | owner, operator |
| [`gaps.md`](gaps.md) | Gaps between these documents, the privacy notice and the code, with the issue filed for each | owner |

## Ground rules this pack follows

- **No real user data.** This repository is public. No names, email addresses,
  identifiers or row contents appear anywhere in this folder, and the SQL
  returns counts only.
- **The code is the source.** A control is cited by file path so a reviewer can
  check it. Where a control is described in `CLAUDE.md`, that is the
  contract; the file is the implementation.
- **A claim about production is a claim about configuration.** What runs on the
  VM is decided by `/opt/agrent/.env`, which this repository cannot read. Any
  statement of the form "X is configured in production" is therefore **TO
  CONFIRM** unless a dated measurement is cited.
- **The privacy notice is not changed here.** Proposed wording changes are in
  [`gaps.md`](gaps.md) for the owner and lawyer to accept or reject.

## Keeping it current

These documents go stale the same way `CLAUDE.md` does. A PR that adds a
processor, a new person-naming table, a new AI call that receives personal
data, or a new retention job should update the matching entry here in the same
diff. `src/lib/privacy/personal-data-registry.ts` is guard-enforced and is the
authority for *which tenantless columns name a person*; this pack restates it
for a legal reader and will drift if it is not revisited.
