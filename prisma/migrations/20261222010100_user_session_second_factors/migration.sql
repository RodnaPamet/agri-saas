-- Which second factors a SESSION has presented, on the session's own row.
--
-- "Satisfied" used to be derived by comparing `UserMfaEnrollment.lastChallengeAt`
-- (one per person and farm) with a timestamp of the session. The answer now
-- belongs to the session: `mfaEnrollmentIds` lists the enrolments whose code
-- THIS session accepted, and `mfaByPasskey` marks a session signed in with a
-- passkey, which is the second factor for every farm (#3478).
--
-- Additive: the previous image neither reads nor writes either column, and it
-- still finds `lastChallengeAt` written on every challenge.

ALTER TABLE "UserSession" ADD COLUMN "mfaEnrollmentIds" TEXT[] DEFAULT ARRAY[]::TEXT[];
ALTER TABLE "UserSession" ADD COLUMN "mfaByPasskey" BOOLEAN NOT NULL DEFAULT false;

-- Carry live sessions over under the rule they were satisfied by, so a deploy
-- does not strand a person whose browser cookie already says "nothing owed".
-- The five minutes are the lifetime of the Apple sign-in ticket, whose code is
-- verified just before the session row exists.
UPDATE "UserSession" s
SET "mfaEnrollmentIds" = sat.ids
FROM (
    SELECT live."id" AS session_row_id, array_agg(e."id") AS ids
    FROM "UserSession" live
    JOIN "UserMfaEnrollment" e
      ON e."userId" = live."userId"
     AND e."isVerified" = true
     AND e."lastChallengeAt" >= live."createdAt" - INTERVAL '5 minutes'
    WHERE live."revokedAt" IS NULL
      AND live."expiresAt" > CURRENT_TIMESTAMP
    GROUP BY live."id"
) sat
WHERE s."id" = sat.session_row_id;
