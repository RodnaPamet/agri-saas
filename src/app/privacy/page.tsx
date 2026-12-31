import type { Metadata } from 'next';
import { getTranslations } from 'next-intl/server';
import { env } from '@/env';
import { BACKUP_COPY_MAX_DAYS, FARM_DIARY_RETENTION_YEARS, FARM_RETENTION_DAYS } from '@/lib/privacy/farm-retention';
import {
    PROMOTION_LEAD_RETENTION_DAYS,
    PROMOTION_LEAD_PURGE_GRACE_DAYS,
} from '@/app-layer/jobs/promotion-lead-retention';
import { Heading } from '@/components/ui/typography';
import { DELETION_GRACE_DAYS } from '@/app-layer/usecases/account-erasure';
import { USAGE_EVENT_RETENTION_DAYS } from '@/app-layer/telemetry/usage-events';
import { RAW_POSITION_RETENTION_DAYS } from '@/lib/machines/fleet-view';
import { INSURANCE_LEAD_RETENTION_DAYS } from '@/app-layer/jobs/insurance-lead-retention';
import { REFERRAL_LEAD_RETENTION_DAYS } from '@/app-layer/jobs/referral-lead-retention';
import { DSA_RECORD_RETENTION_YEARS } from '@/app-layer/jobs/dsa-record-retention';
import {
    BACKUP_DUMP_RETENTION_DAYS,
    BACKUP_DUMP_SOFT_DELETE_DAYS,
    BACKUP_LONGEST_COPY_DAYS,
    BACKUP_PITR_WINDOW_MAX_DAYS,
} from '@/lib/privacy/backup-retention';

/**
 * Privacy notice — a PUBLIC route (no tenant, no auth), because the promotions
 * consent notice links here before a supplier ever sees a farmer's request.
 *
 * ## What this page may and may not say
 *
 * Every factual claim below is one the code actually implements and this
 * session verified:
 *
 *   - sensitive fields are ciphertext at rest        → Epic B manifest
 *   - one farm's data is isolated from another's     → Postgres RLS, FORCEd
 *   - an offer request shares name + message         → the consent notice text
 *   - consent is recorded with a timestamp           → PromotionLead.consentedAt
 *
 * The retention window is rendered from the SAME constants the sweep runs on
 * (`promotion-lead-retention`), never restated as prose. A page saying "24
 * months" while the job keeps them for 36 is the class of defect this work
 * removed; importing the source of truth makes that drift impossible.
 *
 * The data CONTROLLER is the operator of this deployment, not the software, so
 * their identity and contact address come from configuration rather than being
 * invented here. Where it is unset the section is omitted rather than filled
 * with a placeholder that reads as real.
 */
export async function generateMetadata(): Promise<Metadata> {
    const t = await getTranslations('privacy');
    return { title: t('title'), description: t('intro') };
}

export default async function PrivacyPage() {
    const t = await getTranslations('privacy');
    const contact = env.PRIVACY_CONTACT_EMAIL;
    const controllerName = env.PRIVACY_CONTROLLER_NAME;
    const controllerAddress = env.PRIVACY_CONTROLLER_ADDRESS;
    const controllerPhone = env.PRIVACY_CONTROLLER_PHONE;

    const sections = [
        // `collectUsage` added with #493. Product-usage telemetry is personal
        // data — it is LINKED to the account, which is what makes it personal
        // rather than statistical — so it has to be in "what we hold" BEFORE
        // the first event is recorded, not after. The flag that enables
        // collection stays off until this ships.
        //
        // The paragraph says what is NOT collected as deliberately as what is:
        // no typed content, no position, nothing naming a field or a crop, no
        // cross-service tracking, no ad network. A reader told only "we record
        // how you use the app" would reasonably assume the worse version.
        //
        // `collectPositions` added with #3024, and the ORDER of that decision is
        // the point. #493 established it for usage telemetry — the disclosure
        // exists before the first event is recorded, not after — and production
        // held `trackers 0`, `positions_total 0` when this was written, so the
        // same order was still available for machinery tracking and was taken.
        //
        // It says whose record it is, because that is the part a driver cannot
        // infer: the row belongs to the MACHINE and carries no person column,
        // and it still shows where a person was if they were on it. A notice
        // that only said "we record machine positions" would be true and would
        // leave the reader to work that out.
        // `collectInsurance` / `useInsurance` (owner, 2026-11-20): an insurance
        // quote request goes first to the operator, a registered insurance
        // agent, who passes it to the partner insurer. The notice named
        // neither the request nor the hand-over until then, while the screen
        // said it went straight to "an insurer".
        // `collectWeatherPlace` and `collectDiagnostics` added for the iPhone
        // app's App Store submission (2026-11-26): the App Privacy answers
        // declare Location (Табло's weather, rounded to ~5 km, agrent-ios#671)
        // and Sentry's crash/performance diagnostics (agrent-ios#494), and the
        // notice must say what the label says.
        // `collectFarmNumber` (OD76, #3862): a farmer verified by a УРН is asked to
        // email a document, so the notice says what happens to that email.
        // `collectReadReceipts` (OD19, #3859): another PERSON is shown when a
        // message was read, and it is on unless somebody turns it off.
        // `collectWaitingMessages` (owner, 2026-12-28): the one exception to
        // «messaging never touches the phone's disk», agrent-ios#145.
        { key: 'collect', body: ['collectAccount', 'collectFarm', 'collectFarmNumber', 'collectReadReceipts', 'collectWaitingMessages', 'collectRequests', 'collectInsurance', 'collectUsage', 'collectPositions', 'collectWeatherPlace', 'collectDiagnostics', 'collectDiagnosticsWeb'] },
        // `useExchange` added with #1348: the exchange now shares a name with
        // the other farm, exactly as an offer request does. The notice said so
        // for offer requests only, and a document that describes one of two
        // identical disclosures is worse than one that describes neither —
        // a reader would reasonably infer the other does not happen.
        { key: 'use', body: ['useOperate', 'useSuppliers', 'useInsurance', 'useExchange'] },
        { key: 'protect', body: ['protectEncryption', 'protectIsolation', 'protectConsent'] },
        // Social features, moderation and backups (owner ruling 2026-12-21:
        // described BEFORE national registration opens). `socialDmOperator`
        // states OD6 plainly — encrypted at rest under the platform's key, no
        // end-to-end encryption — because a reader told only "encrypted" would
        // reasonably assume nobody but the other person can read a message.
        // `moderationNotices` says moderators see WHAT was reported and not
        // WHO, which is the triage queue's `anonymous: boolean` (P5.4a).
        {
            key: 'social',
            body: ['socialDm', 'socialDmOperator', 'socialChannels', 'socialProfile', 'socialReferrals'],
        },
        { key: 'moderation', body: ['moderationNotices', 'moderationDecisions', 'moderationRetention'] },
        // Every number comes from `@/lib/privacy/backup-retention`, each pinned
        // to the configuration that enforces it. `{restoreDays}` is how far
        // back we can RESTORE; `{backupMaxDays}` is how long a copy can EXIST
        // (archive window plus its soft-delete) — two different promises.
        // `backupsErasure` also promises that a restore re-applies deletions,
        // which `docs/backup-restore.md` makes a required restore step.
        { key: 'backups', body: ['backupsBody', 'backupsErasure'] },
        // AI processing (App Store 5.1.2(i); owner ruling 2026-12-21). Names
        // the provider, what is sent, the no-training term and the way out —
        // the same four facts the one-time consent screen states, so the
        // screen and the notice cannot tell a person different things.
        // Disclosure precedes use: every AI route refuses until the person
        // agrees (`@/lib/legal/ai-consent`). `aiExtra` is the second switch
        // (owner ruling 2026-12-22): what the assistant reads and sends with it.
        // `aiVoice` is another company and an agreement of its own (#3902).
        { key: 'ai', body: ['aiIntro', 'aiSent', 'aiExtra', 'aiTraining', 'aiVoice', 'aiWithdraw'] },
        // Google user data — required by Google's OAuth consent-screen review
        // for the `drive.file` and `calendar.app.created` scopes (#3070).
        //
        // Every line here was checked against the code rather than against the
        // feature description, because this page's rule is "only what the code
        // implements". Two corrections came out of that: the per-person
        // calendar sync did not exist; and Drive is write-only apart from one
        // metadata read of our own folder, which is what makes "no Google
        // content enters our systems" true rather than aspirational.
        //
        // The calendar line is GONE as of 2026-11-15: the owner scrapped the
        // sync, so `GOOGLE_SCOPES` no longer asks for a calendar scope and the
        // page must not describe access we do not request. `googleCalendar`
        // was deleted from both catalogues in the same change rather than left
        // unused, because an orphaned key is a sentence waiting to be
        // re-rendered by someone who assumes it is still true.
        //
        // `googleLimitedUse` is Google's REQUIRED sentence and is deliberately
        // identical in both catalogues — it must appear verbatim in English.
        {
            key: 'google',
            body: [
                'googleIntro',
                'googleDrive',
                'googleStorage',
                'googleNoSharing',
                'googleDisconnect',
                'googleLimitedUse',
            ],
        },
        { key: 'rights', body: ['rightsList'] },
        // P5.6 (#1597). The export and the deletion flow, and — in
        // `deleteIncomplete` — the fact that erasure is INCOMPLETE.
        //
        // That last paragraph is #1597's third exit criterion: "the privacy
        // notice states what survives, matching what the code does". The owner
        // ruled the basis is Art 17(3)(b), which means a report stays linked to
        // the person who filed it, and a notice that implied otherwise would be
        // worse than one that said nothing — so it names the Act, the Article
        // and the consequence in plain language.
        //
        // `RETAINED_MODELS` is exported from the registry so a future change to
        // what survives has a place to be checked against rather than a
        // paragraph somebody has to remember to edit.
        { key: 'export', body: ['exportBody'] },
        // `deleteFiles` sits between what happens and what cannot be deleted,
        // because uploaded files are the clearest case of the middle ground the
        // section describes: they survive as the farm's record, and stop naming
        // the person because the account that uploaded them does.
        { key: 'delete', body: ['deleteRequest', 'deleteWhatHappens', 'deletePosts', 'deleteFiles', 'deleteSoleOwner', 'deleteActivityLog', 'deleteIncomplete'] },
    ] as const;

    const retentionMonths = Math.round(PROMOTION_LEAD_RETENTION_DAYS / 30);

    return (
        <main className="mx-auto max-w-3xl space-y-section px-4 py-12">
            <header className="space-y-default">
                <Heading level={1}>{t('title')}</Heading>
                <p className="text-content-muted">{t('intro')}</p>
            </header>

            {sections.map((section) => (
                <section key={section.key} className="space-y-default">
                    <Heading level={2}>{t(`${section.key}Title`)}</Heading>
                    {section.body.map((line) => (
                        <p key={line} className="text-content-muted">
                            {/* `graceDays` is passed to every line rather than
                                only the two that use it: next-intl ignores an
                                unused parameter, and a per-line conditional
                                here is how one paragraph ends up rendering a
                                literal `{graceDays}` after an edit. */}
                            {t(line, {
                                graceDays: DELETION_GRACE_DAYS,
                                dsaYears: DSA_RECORD_RETENTION_YEARS,
                                backupDays: BACKUP_DUMP_RETENTION_DAYS,
                                backupSoftDays: BACKUP_DUMP_SOFT_DELETE_DAYS,
                                restoreDays: BACKUP_PITR_WINDOW_MAX_DAYS,
                                backupMaxDays: BACKUP_LONGEST_COPY_DAYS,
                            })}
                        </p>
                    ))}
                </section>
            ))}

            <section className="space-y-default">
                <Heading level={2}>{t('keepTitle')}</Heading>
                <p className="text-content-muted">
                    {t('keepRequests', {
                        months: retentionMonths,
                        graceDays: PROMOTION_LEAD_PURGE_GRACE_DAYS,
                    })}
                </p>
                {/* Owner, 2026-12-23: a deleted farm. "Due to be erased", not
                    "erased", because the sweep is a dry run until its flag is
                    on; the numbers are the constants it reads. */}
                <p className="text-content-muted">
                    {t('keepDeletedFarm', {
                        farmDays: FARM_RETENTION_DAYS,
                        diaryYears: FARM_DIARY_RETENTION_YEARS,
                        backupDays: BACKUP_COPY_MAX_DAYS,
                    })}
                </p>
                {/* Owner, 2026-11-20: insurance quote requests keep the same
                    24 months, and `insurance-lead-retention` deletes them
                    outright with no grace. INTERPOLATED from the constant that
                    job reads, for the reason given below for usage events. */}
                <p className="text-content-muted">
                    {t('keepInsurance', { months: Math.round(INSURANCE_LEAD_RETENTION_DAYS / 30) })}
                </p>
                {/* #3653 (owner, 2026-12-21): a «Покани земеделец» contact
                    request, 180 days, from the constant its sweep reads. */}
                <p className="text-content-muted">
                    {t('keepReferral', { days: REFERRAL_LEAD_RETENTION_DAYS })}
                </p>
                {/* INTERPOLATED from the same constant the sweep reads, never
                    written as a literal. The notice promising one period while
                    the job enforces another is the failure here, and the drift
                    direction is always "the notice promises a shorter life than
                    the data gets". Same reasoning as `{graceDays}` above. */}
                <p className="text-content-muted">
                    {t('keepUsage', { usageDays: USAGE_EVENT_RETENTION_DAYS })}
                </p>
                {/* #3024 — the machinery track's retention, INTERPOLATED from
                    the constant `machine-position-sweep` (#3012) deletes by, so
                    the notice and the job cannot disagree. That sweep is armed
                    in production, which is what turns this sentence from a
                    promise into a description. The second half names what
                    SURVIVES the deletion — the derived worked-parcel record —
                    because a reader told only that tracks are deleted would
                    reasonably conclude nothing is kept. */}
                <p className="text-content-muted">
                    {t('keepPositions', { positionDays: RAW_POSITION_RETENTION_DAYS })}
                </p>
            </section>

            <section className="space-y-default">
                <Heading level={2}>{t('controllerTitle')}</Heading>
                {/* The NAMED controller, when configured. Google's consent
                    review requires the policy to identify who it is; the
                    generic sentence below stays for a self-hosted deployment,
                    which is a different controller and must not be given this
                    one's name. */}
                {controllerName ? (
                    <p className="font-[560]">{controllerName}</p>
                ) : null}
                {controllerAddress ? (
                    <p className="text-content-muted">{controllerAddress}</p>
                ) : null}
                {controllerPhone ? (
                    <p className="text-content-muted">{controllerPhone}</p>
                ) : null}
                <p className="text-content-muted">{t('controllerBody')}</p>
                {/* Rendered only when the operator has configured a real
                    address — an unconfigured deployment shows no contact rather
                    than an invented one. */}
                {contact ? (
                    <p className="text-content-muted">
                        {t('controllerContact')}{' '}
                        <a href={`mailto:${contact}`} className="underline hover:text-content-emphasis">
                            {contact}
                        </a>
                    </p>
                ) : null}
            </section>
        </main>
    );
}
