-- МЗХ's yearly counts of farmers (registered farmers, applications for direct
-- payments), kept current by the weekly `farm-sector-figures` job. Global
-- reference data like "CampaignProgressSnapshot": no tenant. Additive.
CREATE TABLE "FarmSectorFigure" (
    "id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "period" TEXT NOT NULL,
    "value" INTEGER NOT NULL,
    "areaHa" INTEGER,
    "provisional" BOOLEAN NOT NULL,
    "asOf" TEXT,
    "sourceTitle" TEXT NOT NULL,
    "sourceUrl" TEXT NOT NULL,
    "sourcePublished" DATE NOT NULL,
    "checkedAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FarmSectorFigure_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "FarmSectorFigure_kind_known" CHECK ("kind" IN ('registered-farmers', 'direct-payment-applications')),
    CONSTRAINT "FarmSectorFigure_value_positive" CHECK ("value" > 0)
);

CREATE UNIQUE INDEX "FarmSectorFigure_kind_period_key" ON "FarmSectorFigure"("kind", "period");
