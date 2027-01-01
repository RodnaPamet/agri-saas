# 2027-01-01: the sprayings as a file a computer reads

Issue #4141, built on the owner's word. Read on EUR-Lex: Implementing Regulation
(EU) 2023/564 and its amendment 2025/2203.

- **What it asks:** the record of each use, electronic and machine-readable, within
  30 days of it; until 2030 a member state may allow longer, as long as the year is
  complete before 31 January of the next. A member state could leave the electronic
  form out for uses before 1 January 2027.
- **Not known:** whether Bulgaria used either option, and whether БАБХ has a template.
  Its site asks for a captcha. The owner was given the question to send.
- **The file** is the house CSV (`writeCsv`), one table with no lines before or after
  it. A row is a product on a field, from the same lines as the БАБХ diary.
- **The crop** is what was noted for that time; else the field's own, for work of the
  current farming year only (from August the work is for the next harvest).
- **EPPO codes** are the species', each read at gd.eppo.int. Whether wheat is a winter
  one is not recorded, so TRZAX. A mixture or an unknown name has none.
- **The place** is the cadastral number, and a point on the field. The parcel of the aid
  application (ИСАК), which the annex prefers, is not in Agrent.
- **Missing is said, and nothing is refused** for it.
- **Not done:** the start time. Agrent records the day, so the column is empty.
