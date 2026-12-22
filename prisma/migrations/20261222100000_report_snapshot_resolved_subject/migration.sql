-- A PROFILE notice names a farm page by its HANDLE, which the owner can
-- change and another farm can then claim. The snapshot records the FarmBrand
-- id the handle resolved to at capture, so a decision taken later acts on the
-- farm the notifier saw rather than on whoever holds the address by then.
-- Additive and nullable; the previous image ignores it.
ALTER TABLE "ReportSnapshot" ADD COLUMN "resolvedSubjectId" TEXT;
