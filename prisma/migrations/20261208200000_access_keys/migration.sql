-- #3463: access keys. A new account needs one; everyone already here does not.

ALTER TABLE "User" ADD COLUMN "accessGrantedAt" TIMESTAMP(3);

-- Everyone with an account today was let in when it was made (owner ruling:
-- only NEW accounts are asked).
UPDATE "User" SET "accessGrantedAt" = "createdAt" WHERE "accessGrantedAt" IS NULL;

CREATE TABLE "AccessKey" (
    "id" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdById" TEXT,
    "usedAt" TIMESTAMP(3),
    "usedById" TEXT,
    "revokedAt" TIMESTAMP(3),

    CONSTRAINT "AccessKey_pkey" PRIMARY KEY ("id"),
    -- A key with a user is a spent key. The reverse is allowed: deleting the
    -- account that spent it clears "usedById" and the key stays spent.
    CONSTRAINT "AccessKey_used_has_time" CHECK ("usedById" IS NULL OR "usedAt" IS NOT NULL)
);

CREATE UNIQUE INDEX "AccessKey_code_key" ON "AccessKey"("code");
CREATE UNIQUE INDEX "AccessKey_usedById_key" ON "AccessKey"("usedById");
CREATE INDEX "AccessKey_createdAt_idx" ON "AccessKey"("createdAt");
CREATE INDEX "AccessKey_createdById_idx" ON "AccessKey"("createdById");

ALTER TABLE "AccessKey" ADD CONSTRAINT "AccessKey_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "AccessKey" ADD CONSTRAINT "AccessKey_usedById_fkey" FOREIGN KEY ("usedById") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE;
