-- чл. 70 ППЗСПЗЗ (#4096): the farmer's own mark that a contract is registered
-- with the общинска служба по земеделие, and its № and date of вписване in the
-- property register. Additive; the previous image ignores all three.
ALTER TABLE "ParcelLease"
    ADD COLUMN "officeRegistered" BOOLEAN NOT NULL DEFAULT false,
    ADD COLUMN "entryNumber" TEXT,
    ADD COLUMN "entryDate" TIMESTAMP(3);
