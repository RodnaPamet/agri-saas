-- #3758, part 2: the photo or voice note of a reported post or direct message
-- is copied when the notice is filed, because the author's deletion and the
-- account erasure delete the original. The copy lives in file storage under its
-- own key; these columns say where and what it is.
-- Additive and nullable; the previous image ignores them.
ALTER TABLE "ReportSnapshot"
    ADD COLUMN "mediaKey" TEXT,
    ADD COLUMN "mediaMime" TEXT,
    ADD COLUMN "mediaBytes" INTEGER,
    ADD COLUMN "mediaSha256" TEXT,
    ADD COLUMN "mediaDurationMs" INTEGER,
    ADD COLUMN "mediaCaptureError" TEXT;

-- `dsa-record-retention` asks whether another notice still names the same copy.
CREATE INDEX "ReportSnapshot_mediaKey_idx" ON "ReportSnapshot"("mediaKey");
