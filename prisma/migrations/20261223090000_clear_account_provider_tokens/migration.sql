-- Clear the provider tokens older `Account` rows still hold (owner decision
-- 2026-12-23).
--
-- Nothing reads them: a sign-in uses the token the provider hands over in that
-- same request, and the Google and SharePoint integrations keep their own
-- consent in their own encrypted store. New rows already store none
-- (`NEVER_STORED` in src/lib/security/pii-middleware.ts); this brings the rows
-- written before that into line.
--
-- The columns stay: NextAuth's adapter names them in its writes. The link
-- itself (`provider`, `providerAccountId`, `userId`) is untouched, so everybody
-- signs in exactly as before.
--
-- Idempotent: the WHERE matches only a row that still holds something. No
-- inverse script: no image reads these columns, so pinning an older one back
-- needs nothing restored.
UPDATE "Account"
SET "access_token" = NULL,
    "refresh_token" = NULL,
    "id_token" = NULL,
    "accessTokenEncrypted" = NULL,
    "refreshTokenEncrypted" = NULL
WHERE "access_token" IS NOT NULL
   OR "refresh_token" IS NOT NULL
   OR "id_token" IS NOT NULL
   OR "accessTokenEncrypted" IS NOT NULL
   OR "refreshTokenEncrypted" IS NOT NULL;
