-- GREEN_PART (owner 2026-12-19): a part of an arable field over 1 ha that
-- stays green while the rest is bare — another crop, a meadow or an unused
-- part — shown apart from low scrub, after the first nightly sweep flagged
-- 6.5 ha and 5.2 ha "scrub" on a 69 ha parcel.
--
-- Additive: a new enum VALUE. No rollback inverse is required (see
-- deploy/rollback/README.md); the previous image never writes it, and the
-- phone decodes an unknown kind as `other`.
ALTER TYPE "LandscapeFeatureKind" ADD VALUE 'GREEN_PART';
