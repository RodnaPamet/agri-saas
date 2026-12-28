import type { Metadata } from 'next';
import Link from 'next/link';
import { getTranslations } from 'next-intl/server';

import { env } from '@/env';
import { TERMS_VERSION, TERMS_ARE_LEGALLY_REVIEWED } from '@/lib/legal/terms';
import { Heading } from '@/components/ui/typography';
import { InlineNotice } from '@/components/ui/inline-notice';

/**
 * Terms of use — a PUBLIC route (no tenant, no auth), because registration
 * links here before an account exists (P3.1).
 *
 * ## The banner is a decision, not decoration
 *
 * The owner's call was: draft these from what the software does, and mark the
 * page clearly as an unreviewed draft. So the banner renders from
 * `TERMS_ARE_LEGALLY_REVIEWED`, and goes away with one edit to that constant
 * when a reviewed version lands — not by somebody remembering to delete
 * markup. A reviewed document still carrying "unreviewed" is as wrong as the
 * reverse, and only one of those is self-correcting.
 *
 * ## What this page may and may not say
 *
 * Same rule as the privacy notice: every factual claim is one the code
 * implements, and anything numeric comes from the source of truth rather than
 * being restated as prose.
 *
 *   - an ЕИК is checked for validity, then a person compares it with the
 *     register and reviews the claim
 *       → P3.7's `/api/public/eik-check` validates the checksum and
 *         may show a registered name as a help (`bg-company-registry.ts`);
 *         that verifies nothing, and the comparison with the register is the
 *         reviewer's own, in P3.9's console
 *   - a submitted ЕИК is not an accepted one
 *       → `identityVerification: 'pending_review'`, returned unconditionally
 *   - a conflicting claim is DISPUTED, and the incumbent keeps the ЕИК
 *       → the partial unique index on `(eikHash) WHERE status='VERIFIED'`,
 *         and `verifyFarmClaim`'s zero incumbent-touching writes
 *   - uploaded files are scanned, and an infected one is REFUSED (no person
 *     reviews it), like an invalid identifier at entry
 *       → `ingestUploadedFile` / `scanOrRefuse`
 *   - moderation is a person reading a report, with ONE automated decision:
 *     a channel post reported by several verified farms is hidden until a
 *     person reviews it
 *       → `channel-auto-hide` (P9.3d, `AUTO_HIDE_THRESHOLD` verified farms).
 *         It is dormant while too few farms are verified, which does not
 *         make "no automated decision" true (DSA Art 14)
 *   - a daily backup, restore-tested, so a day is the realistic worst case
 *       → the GCE snapshot schedule + `restore-test.yml`
 *
 * The last one is the only place these terms concede something uncomfortable,
 * and it stays: the RPO is up to 24 hours and `docs/slos.md` SLO 6 targets
 * exactly that. A terms page promising better than the infrastructure delivers
 * is the one kind of inaccuracy here that could matter to somebody's deadline.
 *
 * The OPERATOR of the deployment is the counterparty, not the software, so
 * their contact address comes from configuration. Unset renders a line saying
 * so rather than a placeholder that reads as a real address — the privacy
 * page's rule, for the same reason.
 *
 * The provider's NAME, address and phone come from the SAME variables the
 * privacy page reads (`PRIVACY_CONTROLLER_*`), so the two pages cannot name
 * different companies (#3845, launch step 0). Unset, «Who you are agreeing
 * with» keeps its generic sentence rather than inventing a name.
 */
export async function generateMetadata(): Promise<Metadata> {
    const t = await getTranslations('terms');
    return { title: t('title'), description: t('intro') };
}

export default async function TermsPage() {
    const t = await getTranslations('terms');
    const contact = env.DSA_CONTACT_EMAIL;
    const providerName = env.PRIVACY_CONTROLLER_NAME;
    const providerAddress = env.PRIVACY_CONTROLLER_ADDRESS;
    const providerPhone = env.PRIVACY_CONTROLLER_PHONE;

    // Each section is a heading plus its paragraphs, so adding one is a line
    // here and two keys — not another block of markup to keep in step.
    const sections = [
        { key: 'who', body: ['whoBody'] },
        { key: 'service', body: ['serviceBody', 'serviceNoAdvice'] },
        { key: 'account', body: ['accountBody', 'accountAccuracy'] },
        // OD33 (owner ruling 2026-12-21): 18+, declared at sign-up. Its own
        // `ageReview` line marks it as awaiting legal review (OD10) on top of
        // the page-wide draft banner, because it is the newest clause.
        { key: 'age', body: ['ageBody', 'ageUnder', 'ageReview'] },
        { key: 'identity', body: ['identityBody', 'identityConflict'] },
        { key: 'yourData', body: ['yourDataBody', 'yourDataSuppliers'] },
        { key: 'rules', body: ['rulesList'] },
        {
            key: 'moderation',
            body: [
                'moderationBody',
                'moderationTools',
                'moderationActions',
                'moderationRedress',
                'moderationReport',
            ],
        },
        { key: 'availability', body: ['availabilityBody', 'availabilityBackups'] },
        { key: 'termination', body: ['terminationBody'] },
        { key: 'changes', body: ['changesBody'] },
        { key: 'liability', body: ['liabilityBody'] },
        { key: 'law', body: ['lawBody'] },
    ] as const;

    return (
        <main className="mx-auto max-w-3xl space-y-section px-4 py-12">
            <header className="space-y-default">
                <Heading level={1}>{t('title')}</Heading>

                {/* Rendered from the constant, so a reviewed version removes
                    this by flipping one boolean. */}
                {!TERMS_ARE_LEGALLY_REVIEWED && (
                    <InlineNotice variant="warning">
                        <span className="font-semibold">{t('draftBannerTitle')}</span>{' '}
                        {t('draftBannerBody')}
                    </InlineNotice>
                )}

                <p className="text-content-muted">{t('intro')}</p>
                <p className="text-sm text-content-muted">
                    {t('versionLabel', { version: TERMS_VERSION })}
                </p>
            </header>

            {sections.map((section) => (
                <section key={section.key} className="space-y-default">
                    <Heading level={2}>{t(`${section.key}Title`)}</Heading>
                    {section.key === 'who' && providerName ? (
                        <>
                            <p className="font-[560]">{providerName}</p>
                            {providerAddress ? (
                                <p className="text-content-muted">{providerAddress}</p>
                            ) : null}
                            {providerPhone ? (
                                <p className="text-content-muted">{providerPhone}</p>
                            ) : null}
                        </>
                    ) : null}
                    {section.body.map((line) =>
                        // A clause still awaiting legal review (OD10) is
                        // marked where it stands, not only by the page-wide
                        // banner, so a reader of one section cannot miss it.
                        line === 'whoBody' && providerName ? (
                            <p key={line} className="text-content-muted">
                                {t('whoBodyNamed', { name: providerName })}
                            </p>
                        ) : line === 'ageReview' ? (
                            <InlineNotice key={line} variant="warning">
                                {t(line)}
                            </InlineNotice>
                        ) : (
                            <p key={line} className="text-content-muted">
                                {t(line)}
                            </p>
                        ),
                    )}
                </section>
            ))}

            <section className="space-y-default">
                <Heading level={2}>{t('contactTitle')}</Heading>
                <p className="text-content-muted">{t('contactBody')}</p>
                {contact ? (
                    <p className="text-content-muted">
                        <a
                            href={`mailto:${contact}`}
                            className="underline hover:text-content-emphasis"
                        >
                            {contact}
                        </a>
                    </p>
                ) : (
                    <p className="text-content-muted">{t('contactUnset')}</p>
                )}
                <p className="text-content-muted">
                    <Link href="/privacy" className="underline hover:text-content-emphasis">
                        {t('privacyLink')}
                    </Link>
                    {' · '}
                    <Link href="/dsa-contact" className="underline hover:text-content-emphasis">
                        {t('dsaLink')}
                    </Link>
                </p>
            </section>
        </main>
    );
}
