# 2026-12-28 — The registered name beside an ЕИК

**Commit:** `feat(farm-identity): show the registered company name for an ЕИК` (Refs #3862, OD21)

## Design

```
daily XML files ── a person's computer ──► companies.ndjson.gz ── the server ──► RegisteredCompany
 (list people)     company-register-extract  (companies only)     dist/company-register.mjs
                                                                          │
                       /api/public/eik-check ◄── findRegisteredCompany ◄──┤
                       staff console ◄── FarmClaimRegisterEntry ◄─────────┘
```

The import streams the file into a temporary table and swaps it in at the end of
one transaction, so a failure anywhere leaves the old names.

## Decisions

- **Two steps rather than one download on the server.** The source answers
  Bulgarian addresses only, and its files list managers and partners. This way no
  person's record reaches the server at all.
- **An allowlist of legal forms, not «everything but ЕТ».** Partnerships (СД, КД,
  КДА) are named after their partners, and a code nobody has seen could be
  anything. Foundations and branches are out as well. The rule runs in the
  extract, again at import, and a CHECK in the database refuses the four
  person-named forms. A name that itself begins with «ЕТ» or holds a personal
  number is dropped whatever its form.
- **A company's own name can still contain a surname** («Измислен ЕООД» may be
  somebody's). It is the name of a legal entity and is kept, because the rule
  decides by legal form. Whether to keep those is an open question to the owner.
- **The name is looked up when the number is submitted.** A claim keeps a hash of
  the number, so nobody can look it up later from the claim. An import also goes
  through the waiting claims, by hash, while each number passes.
- **The name is encrypted beside the claim**, under the farm's key: it leads back
  to the number the claim does not keep. It is tied to the claim's hash, so a
  corrected number never stands beside the old name.
- **The console shows «closed» and nothing finer.** Of the register's four status
  codes only C and L (closed) are explained in public.
- **Batches of 500.** Prisma keeps the arguments of its last hundred queries for
  its debug log. At 5,000 rows a batch, one million companies did not fit in a
  200 MB heap; at 500 they do.
- **A later record that states no legal form cannot rename a company.** Under the
  form of an older record the new name could be anybody's, so the company is left
  out until a record states both.
- **The extract copies each name.** A name cut out of a chunk of the file keeps
  the whole chunk in memory: 851 MB against 141 MB on the same kind of input.
