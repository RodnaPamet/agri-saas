-- #3881: deleting an account ends the Sign in with Apple link. Additive: one new
-- table, empty unless Apple could not be reached, and one more value the
-- channel of a sign-in attempt may hold. The previous image reads neither, and
-- the attempts with the new value are gone within ten minutes.

CREATE TABLE "AppleLinkRevocation" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "clientId" TEXT NOT NULL,
    "refreshTokenEncrypted" TEXT NOT NULL,
    "attempts" INTEGER NOT NULL DEFAULT 1,
    "lastAttemptAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "AppleLinkRevocation_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "AppleLinkRevocation_userId_key" ON "AppleLinkRevocation"("userId");
CREATE INDEX "AppleLinkRevocation_lastAttemptAt_idx" ON "AppleLinkRevocation"("lastAttemptAt");
ALTER TABLE "AppleLinkRevocation" ADD CONSTRAINT "AppleLinkRevocation_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Credential material: the privileged path in `usecases/apple-link.ts` is the
-- only reader and writer, and `app_user` sees nothing.
ALTER TABLE "AppleLinkRevocation" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "AppleLinkRevocation" FORCE  ROW LEVEL SECURITY;
CREATE POLICY superuser_bypass ON "AppleLinkRevocation"
    USING (current_setting('role') != 'app_user');

ALTER TABLE "SignInLinkAttempt" DROP CONSTRAINT "SignInLinkAttempt_channel_known";
ALTER TABLE "SignInLinkAttempt" ADD CONSTRAINT "SignInLinkAttempt_channel_known"
    CHECK ("channel" IN ('WEB', 'NATIVE_BROWSER', 'NATIVE_APPLE', 'WEB_DELETION'));
