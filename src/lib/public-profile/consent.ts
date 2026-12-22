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
 * v2 -> v3 (2026-12-22, owner ruling): v3 names the LOGO and the PHOTOGRAPHS
 * among what becomes public, because the editor can now upload them. v1 and
 * v2 never mentioned images, so an agreement to either is not an agreement to
 * publish a picture — see {@link consentCoversImages}, which the projection
 * writer reads. A farm published under v2 stays published without its images
 * until it accepts v3; nobody is unpublished by the bump.
 */
export const CONSENT_TEXT_VERSION = 'v3';

/**
 * The first consent text that names the logo and photographs as public.
 */
export const FIRST_CONSENT_VERSION_NAMING_IMAGES = 'v3';

/**
 * Whether a recorded consent text covers publishing the farm's images.
 *
 * Read by the PROJECTION writer, so it is enforced on the server whatever a
 * client sends: a farm whose recorded agreement predates v3 is published with
 * its text and without its logo and photographs. An absent or unparseable
 * version covers nothing — the safe direction for a legal record.
 */
export function consentCoversImages(textVersion: string | null | undefined): boolean {
    const n = consentVersionNumber(textVersion);
    return n !== null && n >= (consentVersionNumber(FIRST_CONSENT_VERSION_NAMING_IMAGES) as number);
}

function consentVersionNumber(textVersion: string | null | undefined): number | null {
    const m = /^v(\d{1,4})$/.exec(textVersion ?? '');
    return m ? Number(m[1]) : null;
}
