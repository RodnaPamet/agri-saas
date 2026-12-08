-- agri-saas#3457 (owner, 2026-12-08): the МЗХ feed's AI summaries are
-- replaced by key points a farmer asks for with «Обобщи». The owner chose to
-- DROP the stored summaries rather than keep showing them, so they are
-- cleared here; `analysedAt` stays as the record that the email's analysis
-- read the document. The CHECK (`summary` IS NULL OR `analysedAt` IS NOT
-- NULL) holds trivially after this.
ALTER TABLE "SourceDocumentDiscovery" ADD COLUMN "keyPoints" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "SourceDocumentDiscovery" ADD COLUMN "keyPointsAt" TIMESTAMP(3);

UPDATE "SourceDocumentDiscovery" SET "summary" = NULL WHERE "summary" IS NOT NULL;

-- Key points always say when they were written, and only then exist.
ALTER TABLE "SourceDocumentDiscovery"
    ADD CONSTRAINT "source_document_discovery_key_points_are_dated"
    CHECK (cardinality("keyPoints") = 0 OR "keyPointsAt" IS NOT NULL);
