-- #3474: how many private owners each cadastral parcel has. A count, never a person.
CREATE TABLE "CadastreParcelPrivateOwners" (
    "cadastralId" TEXT NOT NULL,
    "ekatte" TEXT NOT NULL,
    "count" INTEGER NOT NULL,
    "fetchedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "CadastreParcelPrivateOwners_pkey" PRIMARY KEY ("cadastralId"),
    CONSTRAINT "CadastreParcelPrivateOwners_count_positive" CHECK ("count" > 0)
);
CREATE INDEX "CadastreParcelPrivateOwners_ekatte_idx" ON "CadastreParcelPrivateOwners"("ekatte");
