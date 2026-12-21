-- #3666 — the местност of each КАИС parcel, from the archive's own `place`
-- column, for the имот search by местност (owner, 2026-12-21). The address
-- column is still never stored.
--
-- Additive: a nullable column and an index. Existing rows fill on their
-- settlement's next rebuild (the 14-day freshness window); until then a
-- search by местност there finds nothing, which is what an unbuilt index says.

ALTER TABLE "CadastreLookupParcel" ADD COLUMN "locality" TEXT;

CREATE INDEX "CadastreLookupParcel_ekatte_locality_idx" ON "CadastreLookupParcel"("ekatte", "locality");
