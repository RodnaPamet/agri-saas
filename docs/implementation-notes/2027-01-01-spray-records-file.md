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

## 2 January 2027: the start time, and the name

Issue #4146. The owner asked for a second, EU entry form; the one field it would add
is the start time, so they chose to have it in the current form.

- **«Начален час»** is optional and asked of a spraying only. `OperationParcel.startTime`
  is text, «07:30» as the person said it: a time of day on the farm's clock, which an
  instant would move with the zone. It can be corrected, and a revert clears it.
- **It is never «missing»** in the yearly file: the regulation asks for it only where
  the time matters, and Agrent does not read labels for that.
- **The БАБХ diary does not print it**: its table has no such column.
- **«Пръскания (Excel)» is now «Дневник (Excel)».**
- **One spraying's own file** is beside its PDF («Изтегли Excel», owner): the rows it has
  in the year's, gathered the same way, so the two cannot differ.
- **A dose that is no rate over an area** («2 %», or 0) left the columns per hectare empty
  in silence. It is named as missing now, the dose stays as written, and no rate is
  worked out of a percentage: of volume or of weight is not recorded. The forms offer
  eight units and all convert, so only another client could write one.
- **Not done:** the annex's other two uses, closed spaces and seed.
