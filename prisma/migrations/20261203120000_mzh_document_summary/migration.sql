-- agri-saas#3308: keep the one-line summary the discovery job's analysis
-- writes for each new МЗХ document, so the phone's «Начало» can show it
-- (GET /api/t/{slug}/mzh/documents). Additive and nullable: every existing row
-- reads as "not analysed", which is what it is, and nothing older than this
-- image selects either column.
--
-- ONLY the summary. The analysis also says what is new and suggests
-- integrations; that is advice to the Agrent owner about the product, it goes
-- to the owner's email, and it has no column here because this table is read
-- by farmers.
ALTER TABLE "SourceDocumentDiscovery" ADD COLUMN "summary" TEXT;
ALTER TABLE "SourceDocumentDiscovery" ADD COLUMN "analysedAt" TIMESTAMP(3);

-- A summary always says when it was written. One direction only: an
-- "analysed, nothing usable" stamp with no summary stays expressible.
-- Every existing row has both columns NULL, so validating it scans a table of
-- a few hundred rows and refuses none.
ALTER TABLE "SourceDocumentDiscovery"
    ADD CONSTRAINT "source_document_discovery_summary_is_dated"
    CHECK ("summary" IS NULL OR "analysedAt" IS NOT NULL);
