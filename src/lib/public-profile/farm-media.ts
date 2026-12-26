/**
 * The farm-media constants, in a module with no imports so both the upload
 * usecase and the anonymous egress (`resolvePublicMedia`) can share them
 * without one pulling the other's dependency graph in.
 */

/** The domain that marks a file as uploaded FOR publication. */
export const FARM_MEDIA_DOMAIN = 'farm-media' as const;

/**
 * The only types a farm-media upload may have (`uploadFarmBrandMedia` narrows
 * ingest to these) and therefore the only types the public egress serves.
 */
export const FARM_MEDIA_TYPES: readonly string[] = ['image/jpeg', 'image/png', 'image/webp'];

/**
 * How long an image no farm page uses is kept before it is deleted for good
 * (owner ruling 2026-12-26). Counted from `FileRecord.unusedSince`.
 */
export const FARM_MEDIA_UNUSED_DAYS = 30;
