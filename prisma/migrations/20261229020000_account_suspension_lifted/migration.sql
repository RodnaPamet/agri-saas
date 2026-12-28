-- Lifting a suspension becomes a recorded decision, so that the person can be
-- emailed that they have their account back (Refs #3863).
--
-- Additive: one enum VALUE.
--
-- Rollback: no inverse is needed. The previous image reads these rows in one
-- place, the statement dispatch, which leaves a kind it does not know waiting
-- for an image that does (#3785).
ALTER TYPE "ModerationActionKind" ADD VALUE IF NOT EXISTS 'ACCOUNT_SUSPENSION_LIFTED';
