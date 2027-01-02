-- #4146: when a spraying began, «07:30» on the farm's clock. Regulation (EU) 2023/564
-- asks for it where the time matters. Null is «not recorded». Additive.
ALTER TABLE "OperationParcel" ADD COLUMN "startTime" TEXT;
ALTER TABLE "OperationParcel" ADD CONSTRAINT "OperationParcel_startTime_check"
    CHECK ("startTime" IS NULL OR "startTime" ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$');
