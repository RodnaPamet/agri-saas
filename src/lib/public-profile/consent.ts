/**
 * The version of the consent text this build renders — shared by every place
 * that publishes a farm: the editor, and since #2782 the farm wizard's last
 * step, which shows the same `admin.publicProfile.consentBody` text.
 *
 * v1 -> v2 (2026-10-15, owner review): v2 adds a paragraph naming the PUBLIC
 * ADDRESS as itself public. v1 listed the five content fields and said the
 * link could be forwarded, but never said that the handle the owner chooses is
 * public, is the link, and ends up on printed material — which, since the A6
 * share card (#1910), the product itself prints.
 *
 * Bumping this is not bookkeeping. `setVisible` compares it with the recorded
 * `consentTextVersion` and RE-ASKS when they differ, so every farm that agreed
 * to v1 is shown v2 before its page can go public again. That is the whole
 * reason a version is stored next to the timestamp: "they agreed" is
 * unfalsifiable once the wording changes; "they agreed to v2" can be held
 * against the v2 text.
 *
 * ── v2's text was NARROWED in place on 2026-10-24, deliberately not bumped ──
 *
 * #2257 dropped `FarmProfile.egn`, and v2 listed ЕГН among the fields that are
 * NOT published. That sentence now names a field the product does not hold, so
 * it was removed from the text while this constant stayed at `v2`.
 *
 * Editing a versioned text in place is normally the thing a version exists to
 * prevent, so the reason has to be on the record. A bump BLOCKS publishing
 * until the farm re-consents (`canPublish` on the comparison above), and this
 * change takes nothing away from the farmer: every promise v2 made is still
 * true, and more — there is no ЕГН to publish or withhold. Forcing every
 * published farm through a consent dialog to be told we hold LESS of their
 * data would be a worse outcome than a label that pins a slightly shorter
 * list. The evidentiary risk runs the safe way too: a farm recorded as
 * agreeing to v2 was shown a SUPERSET of what the current text promises.
 *
 * Bump it if a future edit changes what becomes PUBLIC. That is the test —
 * not whether the characters changed.
 *
 * v2 -> v3 (2026-12-22): v3 names the LOGO among what becomes public,
 * because the editor can now upload one. OD53 (2026-12-21, `docs/adr/0002`)
 * ruled that farm images ship with consent v3; the owner, then asked directly
 * whether the text should name the logo and photographs, answered "Only the
 * logo, no photos for now" (2026-12-22), and the wording follows from that
 * answer. v1 and
 * v2 never mentioned an image, so an agreement to either is not an agreement
 * to publish one — see {@link consentCoversLogo}, which the projection writer
 * reads. A farm published under v2 stays published without its logo until it
 * accepts v3; nobody is unpublished by the bump.
 */
export const CONSENT_TEXT_VERSION = 'v3';

/** The first consent text that names the logo as public. */
export const FIRST_CONSENT_VERSION_NAMING_LOGO = 'v3';

/**
 * The first consent text that names the PHOTOGRAPHS as public — and there is
 * none yet, so this is `null` (owner's logo-only ruling of 2026-12-22, on
 * top of OD53: "Only the logo, no photos for now").
 *
 * This is the one switch for the gallery. While it is `null`:
 *   - the projection writer publishes no photograph under ANY recorded
 *     consent version, so `/api/public/media` serves none;
 *   - `PUT /farm-brand` refuses a non-empty `photoMediaHashes` with
 *     `FARM_BRAND_PHOTOS_UNAVAILABLE` (an empty list is accepted: it clears);
 *   - rows that already hold photo hashes keep them, unpublished.
 *
 * Turning photographs on is setting this to the version of a NEW consent text
 * that names them, in the same change that writes that text and bumps
 * {@link CONSENT_TEXT_VERSION} — never on its own, because a farm must have
 * agreed to a text naming photographs before one is published.
 */
export const FIRST_CONSENT_VERSION_NAMING_PHOTOS: string | null = null;

/**
 * Whether a recorded consent text covers publishing the farm's logo.
 *
 * Read by the PROJECTION writer, so it is enforced on the server whatever a
 * client sends: a farm whose recorded agreement predates v3 is published with
 * its text and without its logo. An absent or unparseable version covers
 * nothing — the safe direction for a legal record.
 */
export function consentCoversLogo(textVersion: string | null | undefined): boolean {
    return versionAtLeast(textVersion, FIRST_CONSENT_VERSION_NAMING_LOGO);
}

/**
 * Whether a recorded consent text covers publishing photographs. Always
 * `false` while {@link FIRST_CONSENT_VERSION_NAMING_PHOTOS} is `null`.
 */
export function consentCoversPhotos(textVersion: string | null | undefined): boolean {
    return photosAvailable()
        && versionAtLeast(textVersion, FIRST_CONSENT_VERSION_NAMING_PHOTOS as string);
}

/** Whether any consent text names photographs, i.e. whether a gallery may be saved. */
export function photosAvailable(): boolean {
    return FIRST_CONSENT_VERSION_NAMING_PHOTOS !== null;
}

/**
 * True for a version NEWER than the text this build serves. Recording one
 * would file an agreement to wording nobody was shown — and, since a higher
 * version is what lets more cross onto the page, it would also pre-approve
 * whatever a future text names. Refused at the consent write (#3802).
 */
export function consentVersionIsFromTheFuture(textVersion: string): boolean {
    const n = consentVersionNumber(textVersion);
    const current = consentVersionNumber(CONSENT_TEXT_VERSION);
    return n !== null && current !== null && n > current;
}

function versionAtLeast(textVersion: string | null | undefined, first: string): boolean {
    const n = consentVersionNumber(textVersion);
    const min = consentVersionNumber(first);
    return n !== null && min !== null && n >= min;
}

function consentVersionNumber(textVersion: string | null | undefined): number | null {
    const m = /^v(\d{1,4})$/.exec(textVersion ?? '');
    return m ? Number(m[1]) : null;
}
