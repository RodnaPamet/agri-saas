-- #3473: a model-scored importance per news item, for the «Начало» top ten.
ALTER TABLE "MarketNewsItem" ADD COLUMN "importance" INTEGER;
ALTER TABLE "MarketNewsItem" ADD COLUMN "importanceAt" TIMESTAMP(3);
ALTER TABLE "MarketNewsItem" ADD CONSTRAINT "MarketNewsItem_importance_range"
    CHECK ("importance" IS NULL OR ("importance" BETWEEN 0 AND 100));
