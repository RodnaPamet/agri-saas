-- #3741: a signed-in person adds Google or Apple to their account. Additive:
-- one new table and three audit actions. The previous image ignores both, and
-- the Account rows this feature writes are ordinary sign-in rows it can read.

CREATE TABLE "SignInLinkAttempt" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "userSessionId" TEXT NOT NULL,
    "provider" TEXT NOT NULL,
    "channel" TEXT NOT NULL,
    "ticketHash" TEXT NOT NULL,
    "stateHash" TEXT NOT NULL,
    "browserHash" TEXT,
    "redirectUri" TEXT,
    "providerAccountId" TEXT,
    "codeHash" TEXT,
    "consumedAt" TIMESTAMP(3),
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "SignInLinkAttempt_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "SignInLinkAttempt_provider_known" CHECK ("provider" IN ('google', 'apple')),
    CONSTRAINT "SignInLinkAttempt_channel_known" CHECK ("channel" IN ('WEB', 'NATIVE_BROWSER', 'NATIVE_APPLE')),
    -- A code exists only for an identity the provider has named.
    CONSTRAINT "SignInLinkAttempt_code_names_identity" CHECK ("codeHash" IS NULL OR "providerAccountId" IS NOT NULL)
);

CREATE UNIQUE INDEX "SignInLinkAttempt_ticketHash_key" ON "SignInLinkAttempt"("ticketHash");
CREATE UNIQUE INDEX "SignInLinkAttempt_stateHash_key" ON "SignInLinkAttempt"("stateHash");
CREATE UNIQUE INDEX "SignInLinkAttempt_codeHash_key" ON "SignInLinkAttempt"("codeHash");
CREATE INDEX "SignInLinkAttempt_userId_idx" ON "SignInLinkAttempt"("userId");
CREATE INDEX "SignInLinkAttempt_expiresAt_idx" ON "SignInLinkAttempt"("expiresAt");
ALTER TABLE "SignInLinkAttempt" ADD CONSTRAINT "SignInLinkAttempt_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Credential material: the privileged path in `usecases/sign-in-methods.ts` is
-- the only reader and writer, and `app_user` sees nothing.
ALTER TABLE "SignInLinkAttempt" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "SignInLinkAttempt" FORCE  ROW LEVEL SECURITY;
CREATE POLICY superuser_bypass ON "SignInLinkAttempt"
    USING (current_setting('role') != 'app_user');

ALTER TYPE "PlatformAuditAction" ADD VALUE IF NOT EXISTS 'SIGN_IN_METHOD_CONNECTED';
ALTER TYPE "PlatformAuditAction" ADD VALUE IF NOT EXISTS 'SIGN_IN_METHOD_MOVED';
ALTER TYPE "PlatformAuditAction" ADD VALUE IF NOT EXISTS 'SIGN_IN_METHOD_DISCONNECTED';
