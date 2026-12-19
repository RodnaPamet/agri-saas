-- #3584 (roadmap step 6c) — LOW_SCRUB: an area on arable land that stays
-- green in the months the field is bare, suggested for the farmer to check.
-- Not a ДЗЕС 8 feature to keep; it shares the landscape list so it is
-- confirmed or deleted in the same place.
--
-- Additive: a new enum VALUE. No rollback inverse is required (see
-- deploy/rollback/README.md) — nothing is renamed, dropped or rewritten, and
-- the previous image keeps working because it never writes the value. The
-- phone already decodes an unknown kind as `other`.
ALTER TYPE "LandscapeFeatureKind" ADD VALUE 'LOW_SCRUB';
