-- #3794: a history of each AI switch a person turned on or off. `User` keeps
-- only the current state, so it cannot say what they had agreed to on a date.

CREATE TYPE "AiConsentSwitch" AS ENUM ('AI', 'EXTRA_DATA');

CREATE TABLE "AiConsentEvent" (
    "id"        TEXT NOT NULL,
    "userId"    TEXT NOT NULL,
    "switch"    "AiConsentSwitch" NOT NULL,
    "on"        BOOLEAN NOT NULL,
    "version"   TEXT NOT NULL,
    "client"    TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AiConsentEvent_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "AiConsentEvent_userId_createdAt_idx" ON "AiConsentEvent"("userId", "createdAt");

ALTER TABLE "AiConsentEvent" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "AiConsentEvent" FORCE  ROW LEVEL SECURITY;

DROP POLICY IF EXISTS superuser_bypass ON "AiConsentEvent";

-- The only policy: rows are written and read on the privileged path alone
-- (`lib/legal/ai-consent.ts` and the person's own export).
CREATE POLICY superuser_bypass ON "AiConsentEvent"
    USING (current_setting('role') != 'app_user');

-- A starting row for everybody who has agreed already, with the date and the
-- text version on their account. Without it a person who withdraws first would
-- have an "off" row alone and the date they agreed would be lost. The client is
-- unknown. An erased account keeps no such row: it has nothing to withdraw.
INSERT INTO "AiConsentEvent" ("id", "userId", "switch", "on", "version", "client", "createdAt")
SELECT gen_random_uuid()::text, "id", 'AI', true, "aiConsentVersion", NULL, "aiConsentAt"
FROM "User"
WHERE "aiConsentAt" IS NOT NULL AND "aiConsentVersion" IS NOT NULL AND "pseudonymisedAt" IS NULL;

INSERT INTO "AiConsentEvent" ("id", "userId", "switch", "on", "version", "client", "createdAt")
SELECT gen_random_uuid()::text, "id", 'EXTRA_DATA', true, "aiExtraDataConsentVersion", NULL, "aiExtraDataConsentAt"
FROM "User"
WHERE "aiExtraDataConsentAt" IS NOT NULL AND "aiExtraDataConsentVersion" IS NOT NULL AND "pseudonymisedAt" IS NULL;
