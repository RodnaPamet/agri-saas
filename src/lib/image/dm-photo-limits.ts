/**
 * What a direct-message photograph may be. Here rather than in the usecase so
 * the screen can refuse by the server's own numbers before it uploads. The
 * server still decides, from the bytes.
 */

/**
 * Cap on what a caller may upload, mirroring `AVATAR_UPLOAD_MAX_BYTES`.
 *
 * Not a new ruling: the owner set 4 MB for an avatar on 2026-10-16 with the
 * reasoning that a photo straight off an iPhone is 1–3 MB, so the cap clears
 * the honest path and bounds a web caller picking a full-size camera JPEG. A
 * DM photograph is the same artefact from the same camera, so it takes the
 * same number rather than a second one somebody would later have to reconcile.
 */
export const DM_PHOTO_MAX_BYTES = 4 * 1024 * 1024;

/** What a conversation photograph may be. */
export const DM_PHOTO_TYPES: readonly string[] = ['image/jpeg', 'image/png', 'image/webp'];
