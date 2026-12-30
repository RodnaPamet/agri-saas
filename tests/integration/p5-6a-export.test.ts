/**
 * P5.6a — the personal-data export (#1597).
 *
 * ## The assertion that matters is an ABSENCE
 *
 * This export runs on the privileged client, because no session context can
 * read the set: `StatementOfReasons` denies `app_user`, `ContentReport` admits
 * only a reporter through `app.user_id`, and the exchange models are
 * tenant-scoped. So **the `where` clause is the only thing scoping it to one
 * person** — the inverse of the usual arrangement, where RLS is the backstop.
 *
 * A test that asserted "my rows are present" would therefore pass while the
 * route exported the whole database. Every case here sets up a SECOND person
 * and asserts their rows are absent from the first person's export. That is the
 * assertion a dropped clause fails.
 *
 * ## And the exit criterion names its own test
 *
 * #1597: *"A person exports their own data in a machine-readable form, proven
 * to include the trust & safety rows that name them."* So the notice, the block
 * and the statement are each asserted present by CONTENT, not by a count.
 */
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';

import { RAW_POSITION_RETENTION_DAYS } from '@/lib/machines/fleet-view';
import { exportPersonalData } from '@/app-layer/usecases/personal-data-export';
import { encryptField, hashForLookup } from '@/lib/security/encryption';
import { EXPORTED_MODELS, EXPORTED_TENANT_SCOPED_MODELS } from '@/lib/privacy/personal-data-registry';
import { DB_URL, DB_AVAILABLE } from './db-helper';

const globalPrisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;

const users: string[] = [];
const reports: string[] = [];
const blocks: string[] = [];
const actions: string[] = [];
const statements: string[] = [];
const listings: string[] = [];

async function makeUser(label: string): Promise<string> {
    const id = `u-p56-${label}-${randomUUID()}`;
    const email = `p56-${label}-${randomUUID()}@example.test`;
    await globalPrisma.$executeRawUnsafe(
        `INSERT INTO "User"("id","emailEncrypted","emailHash","updatedAt","uiLanguage")
         VALUES ($1,$2,$3,NOW(),'bg')`,
        id, encryptField(email), hashForLookup(email),
    );
    users.push(id);
    return id;
}

/**
 * A listing of theirs, so the export has one to be short of (#2863).
 *
 * The derived guard proves a column reaches a `select`; only running the
 * function proves it reaches the PERSON. This is the model where the gap was
 * starkest — a seller's own listing exported with its commodity and
 * description and no price, quantity or region.
 */
async function makeListing(sellerUserId: string): Promise<string> {
    const id = `el-p56-${randomUUID()}`;
    await globalPrisma.$executeRawUnsafe(
        `INSERT INTO "ExchangeListing"
           ("id","sellerTenantId","sellerUserId","side","kind","commodity",
            "quantityTonnes","pricePerTonne","priceCurrency","regionCode",
            "regionName","lat","lon","sellerDisplayName","sellerContact",
            "publishAsFarm","updatedAt")
         VALUES ($1,$2,$3,'SELL'::"ExchangeSide",'CULTURE'::"ExchangeKind",
                 'wheat',42.5,210.75,'EUR','BG-16','Пловдив',42.1,24.7,
                 'Иванов ЕООД','+359 888 123 456',true,NOW())`,
        id, `t-p56-${randomUUID()}`, sellerUserId,
    );
    listings.push(id);
    return id;
}

async function makeNotice(reporterId: string, detail: string): Promise<string> {
    const id = `cr-p56-${randomUUID()}`;
    await globalPrisma.$executeRawUnsafe(
        `INSERT INTO "ContentReport"
           ("id","subjectKind","subjectId","reasonCode","status","detail","reporterUserId")
         VALUES ($1,'LISTING',$2,'MISLEADING_LISTING'::"ReportReasonCode",'RECEIVED',$3,$4)`,
        id, `listing-${randomUUID()}`, encryptField(detail), reporterId,
    );
    reports.push(id);
    return id;
}

async function makeBlock(blockerId: string, blockedId: string): Promise<string> {
    const id = `ub-p56-${randomUUID()}`;
    await globalPrisma.$executeRawUnsafe(
        `INSERT INTO "UserBlock"("id","blockerUserId","blockedUserId")
         VALUES ($1,$2,$3)`,
        id, blockerId, blockedId,
    );
    blocks.push(id);
    return id;
}

async function makeStatement(recipientId: string, body: string): Promise<string> {
    const actionId = `ma-p56-${randomUUID()}`;
    await globalPrisma.$executeRawUnsafe(
        `INSERT INTO "ModerationAction"
           ("id","moderatorRef","actionKind","subjectKind","subjectId","rationale")
         VALUES ($1,'platform-key:current','CONTENT_REMOVED'::"ModerationActionKind",
                 'LISTING',$2,$3)`,
        actionId, `listing-${randomUUID()}`, encryptField('because'),
    );
    actions.push(actionId);

    const id = `sor-p56-${randomUUID()}`;
    await globalPrisma.$executeRawUnsafe(
        `INSERT INTO "StatementOfReasons"
           ("id","actionId","recipientUserId","locale","bodyRendered")
         VALUES ($1,$2,$3,'bg',$4)`,
        id, actionId, recipientId, encryptField(body),
    );
    statements.push(id);
    return id;
}

describeFn('P5.6a — the personal-data export (#1597)', () => {
    beforeAll(async () => { await globalPrisma.$connect(); });

    afterAll(async () => {
        const del = async (table: string, col: string, ids: string[]) => {
            if (ids.length) {
                await globalPrisma.$executeRawUnsafe(
                    `DELETE FROM "${table}" WHERE "${col}" = ANY($1::text[])`, ids);
            }
        };
        await del('StatementOfReasons', 'id', statements);
        await del('ModerationAction', 'id', actions);
        await del('UserBlock', 'id', blocks);
        await del('ContentReport', 'id', reports);
        await del('ExchangeListing', 'id', listings);
        await del('User', 'id', users);
        await globalPrisma.$disconnect();
    });

    it('includes the TRUST & SAFETY rows the exit criterion names', async () => {
        const me = await makeUser('mine');
        const other = await makeUser('other');
        const mark = `my-notice-${randomUUID()}`;
        await makeNotice(me, mark);
        await makeBlock(me, other);
        const statementMark = `my-statement-${randomUUID()}`;
        await makeStatement(me, statementMark);

        const out = await exportPersonalData(me);

        // By CONTENT, not by count: a count of 1 is also what a wrong row
        // produces. And the detail arrives DECRYPTED, which is the half that
        // proves the extended client is in the path.
        expect(out.contentReports.rows.map((r) => r.detail)).toContain(mark);
        expect(out.statementsOfReasons.rows.map((r) => r.bodyRendered))
            .toContain(statementMark);
        expect(out.blocksIMade.rows.map((r) => r.blockedUserId)).toContain(other);
    });

    it('does NOT include another person’s notice', async () => {
        // THE REGRESSION TEST. The `where` clause is the only control here, so
        // this is the assertion a dropped one fails — and the one a
        // presence-only test would pass straight through.
        const me = await makeUser('mine');
        const other = await makeUser('other');
        const theirs = `their-notice-${randomUUID()}`;
        await makeNotice(other, theirs);

        const out = await exportPersonalData(me);

        expect(out.contentReports.rows.map((r) => r.detail)).not.toContain(theirs);
        expect(out.contentReports.rows).toHaveLength(0);
    });

    it('does NOT include another person’s statement of reasons', async () => {
        const me = await makeUser('mine');
        const other = await makeUser('other');
        const theirs = `their-statement-${randomUUID()}`;
        await makeStatement(other, theirs);

        const out = await exportPersonalData(me);

        expect(out.statementsOfReasons.rows.map((r) => r.bodyRendered))
            .not.toContain(theirs);
    });

    it('does NOT include blocks made AGAINST the caller', async () => {
        // P5.2b's silence, preserved through the export. The SELECT policy
        // admits both sides of a UserBlock row, so only the `where` withholds
        // it — and disclosing "who blocked you" would defeat the whole
        // difference between a social and an exchange block.
        const me = await makeUser('mine');
        const other = await makeUser('other');
        await makeBlock(other, me);

        const out = await exportPersonalData(me);

        expect(out.blocksIMade.rows).toHaveLength(0);
        expect(JSON.stringify(out)).not.toContain(other);
    });

    it('returns the caller’s own account row, decrypted, without the lookup hash', async () => {
        const me = await makeUser('mine');

        const out = await exportPersonalData(me);

        expect(out.account.id).toBe(me);
        expect(out.account.email).toMatch(/@example\.test$/);
        expect(out.account.uiLanguage).toBe('bg');
        // `emailHash` is a lookup derivation, not information about the person.
        // Publishing it hands out the input to a correlation attack against any
        // other system using the same HMAC.
        expect(out.account).not.toHaveProperty('emailHash');
        expect(JSON.stringify(out.account)).not.toContain('emailHash');
    });

    it('never includes a credential', async () => {
        const me = await makeUser('mine');

        const out = await exportPersonalData(me);
        const serialised = JSON.stringify(out);

        // `Account`, `AuthSession` and `PasswordResetToken` are ERASE_ONLY. A
        // live refresh token in a downloadable file is a credential leak, and
        // answers nothing the person asked.
        for (const forbidden of ['refresh_token', 'refreshToken', 'access_token',
            'accessToken', 'tokenHash', 'sessionToken']) {
            expect(serialised).not.toContain(forbidden);
        }
    });

    it('says what it does NOT contain, in the response', async () => {
        const me = await makeUser('mine');

        const out = await exportPersonalData(me);

        // Art 15 is a right to know what is held, so an export that silently
        // omitted categories would be a worse answer than one naming them.
        expect(out.notIncluded.length).toBeGreaterThan(3);
        expect(out.notIncluded.join(' ')).toMatch(/farm records/i);
        expect(out.notIncluded.join(' ')).toMatch(/credential/i);
        expect(out.notIncluded.join(' ')).toMatch(/blocks that other people/i);
        /*
         * #2969 — the machinery position trace, which none of the four above
         * reaches: a trace is not something the person AUTHORED, so the
         * farm-records entry does not cover it, and the export would otherwise
         * hold position data about a person and neither return it nor declare
         * it.
         *
         * The NUMBER comes from the constant the sweep deletes by, so this
         * fails if the two ever disagree. It cannot see HOW the number got
         * into the sentence — a literal `30` produces a byte-identical
         * response — which is why
         * `tests/guards/export-declares-machinery-positions.test.ts` reads the
         * source for the interpolation.
         */
        expect(out.notIncluded.join(' ')).toMatch(/tracker fitted to a farm vehicle/i);
        expect(out.notIncluded.join(' ')).toContain(
            `deleted ${RAW_POSITION_RETENTION_DAYS} days`,
        );
        // And the trace itself is NOT exported — the ruling was to declare the
        // omission, not to widen the registry. A collection named for it would
        // mean somebody chose option 1 without moving this line.
        expect(Object.keys(out)).not.toContain('machinePositions');
    });

    it('includes the caller\u2019s assistant conversations with their text, and nobody else\u2019s', async () => {
        const me = await makeUser('asks');
        const other = await makeUser('asks-too');
        const slug = `t-p56-${randomUUID()}`;
        const tenant = await globalPrisma.tenant.create({ data: { name: 'P56', slug } });
        const seed = (userId: string, text: string, deletedAt: Date | null = null) =>
            globalPrisma.assistantConversation.create({
                data: {
                    tenantId: tenant.id, userId, deletedAt,
                    turns: { create: [
                        { tenantId: tenant.id, role: 'user', content: encryptField(text), createdAt: new Date(1000) },
                        { tenantId: tenant.id, role: 'assistant', content: encryptField('отговор'), createdAt: new Date(2000) },
                    ] },
                },
            });
        try {
            await seed(me, 'моят въпрос');
            await seed(me, 'изтрит въпрос', new Date());
            await seed(other, 'чужд въпрос');
            await globalPrisma.userInterest.create({
                data: { tenantId: tenant.id, userId: me, keyword: 'пшеница' },
            });

            const out = await exportPersonalData(me);

            expect(out.assistantConversations.rows).toHaveLength(2);
            const json = JSON.stringify(out);
            expect(json).toContain('моят въпрос');
            expect(json).not.toContain('изтрит въпрос');
            expect(json).not.toContain('чужд въпрос');
            const [live] = out.assistantConversations.rows.filter((r) => r.deletedAt === null);
            expect((live.turns as Array<{ role: string }>).map((t) => t.role))
                .toEqual(['user', 'assistant']);
            expect(out.followedKeywords.rows).toEqual([
                expect.objectContaining({ keyword: 'пшеница' }),
            ]);
        } finally {
            await globalPrisma.assistantConversation.deleteMany({ where: { tenantId: tenant.id } });
            await globalPrisma.userInterest.deleteMany({ where: { tenantId: tenant.id } });
            await globalPrisma.tenant.delete({ where: { id: tenant.id } });
        }
    });

    it('includes the caller\u2019s farm memberships with their certificates, and nobody else\u2019s', async () => {
        const me = await makeUser('member');
        const other = await makeUser('member-too');
        const slug = `t-p56m-${randomUUID()}`;
        const tenant = await globalPrisma.tenant.create({ data: { name: 'Ферма P56', slug } });
        try {
            await globalPrisma.tenantMembership.create({
                data: {
                    tenantId: tenant.id, userId: me, role: 'EDITOR',
                    applicatorCertNo: 'ПРЗ-111', applicatorCertUntil: new Date('2033-05-10T00:00:00Z'), agronomistCertNo: 'АГ-222', agronomistName: 'Иван Агрономов',
                    entraGateDeniedAt: null,
                },
            });
            await globalPrisma.tenantMembership.create({
                data: { tenantId: tenant.id, userId: other, role: 'READER', applicatorCertNo: 'ПРЗ-999' },
            });

            const out = await exportPersonalData(me);

            expect(out.farmMemberships.rows).toEqual([
                expect.objectContaining({
                    tenantId: tenant.id, farmName: 'Ферма P56', role: 'EDITOR', status: 'ACTIVE',
                    applicatorCertNo: 'ПРЗ-111', applicatorCertUntil: new Date('2033-05-10T00:00:00Z'), agronomistCertNo: 'АГ-222', agronomistName: 'Иван Агрономов',
                    entraGateDeniedAt: null,
                }),
            ]);
            expect(JSON.stringify(out)).not.toContain('ПРЗ-999');
        } finally {
            await globalPrisma.tenantMembership.deleteMany({ where: { tenantId: tenant.id } });
            await globalPrisma.tenant.delete({ where: { id: tenant.id } });
        }
    });

    it('represents every EXPORTED model from the registry', async () => {
        // Completeness against the derived registry rather than against a list
        // here: the guard proves the registry covers the schema, and this
        // proves the export covers the registry. Between them, a new
        // tenantless person column cannot be exported-by-nobody.
        const me = await makeUser('mine');
        const out = await exportPersonalData(me);

        const collections: Record<string, unknown> = {
            PersonProfile: out.personProfile,
            ContentReport: out.contentReports,
            StatementOfReasons: out.statementsOfReasons,
            AiConsentEvent: out.aiConsentHistory,
            UserBlock: out.blocksIMade,
            ExchangeBlock: out.exchangeBlocksAgainstMe,
            ExchangeListing: out.exchangeListings,
            ExchangeThread: out.exchangeThreads,
            ExchangeInquiry: out.exchangeInquiries,
            ExchangeMessage: out.exchangeMessages,
            InsuranceLead: out.insuranceLeads,
            PromotionLead: out.promotionLeads,
            AssistantMemoryFact: out.assistantMemory,
            OrgMembership: out.organisationMemberships,
            FeatureFlagCohortMember: out.featureCohorts,
            // P8.1 (#2795) — four more. EMPTY IN THIS SUITE, which seeds no
            // conversation: this test grades whether every exported model has
            // a collection in the envelope, not whether any row reaches it.
            // The rows and their COLUMNS are graded in
            // `p8-6-dm-link-cards` (runtime) and
            // `export-select-covers-every-column` (every model, #2840).
            // The comment here said 'empty until P8.2 ships a writer' after
            // P8.2 had shipped one.
            Conversation: out.conversationsIOpened,
            ConversationParticipant: out.conversationMemberships,
            DirectMessage: out.directMessages,
            MessageReaction: out.messageReactions,
            // P9.1 (#2935) — four more, EMPTY in this suite, which seeds no
            // channel. Same reading as the four above: this test grades whether
            // every exported model has a collection in the envelope, not
            // whether a row reaches one. The COLUMNS are graded by
            // `export-select-covers-every-column`.
            //
            // They are exported from the SCHEMA stage rather than later because
            // `personal-data-registry-complete` requires the classification the
            // moment a tenantless person column exists, and a classified model
            // is in `EXPORTED_MODELS` — so the alternative to wiring them here
            // was a registry entry promising an export nothing performs.
            ChannelMembership: out.channelMemberships,
            ChannelPost: out.channelPosts,
            ChannelPostReaction: out.channelPostReactions,
            ChannelPostMention: out.channelPostMentions,
            // P10.5 (#1201): their own code and counts, and the date they
            // registered through somebody else's link — without the code or
            // the inviter.
            ReferralCode: out.referralCode,
            ReferralAttribution: out.referredRegistration,
            // The person's own rows inside a farm.
            AssistantConversation: out.assistantConversations,
            UserInterest: out.followedKeywords,
            UserNotificationPreference: out.notificationPreferences,
            TenantMembership: out.farmMemberships,
        };

        const unrepresented = [...EXPORTED_MODELS, ...EXPORTED_TENANT_SCOPED_MODELS]
            .filter((m) => !(m in collections));
        expect(EXPORTED_TENANT_SCOPED_MODELS.length).toBeGreaterThanOrEqual(4);
        expect(unrepresented).toEqual([]);
    });

    it('hands the person their OWN listing in FULL — #2863', async () => {
        const me = await makeUser('listingowner');
        const listingId = await makeListing(me);

        const out = await exportPersonalData(me);
        const row = out.exchangeListings.rows.find((r) => r.id === listingId);
        expect(row).toBeDefined();

        // THE GAP, as a runtime assertion. These eleven columns were all
        // absent before the ruling of 2026-11-08, so a seller's own listing
        // exported with its commodity and description and nothing a person
        // would recognise as the offer they made.
        expect(row).toMatchObject({
            commodity: 'wheat',
            quantityTonnes: expect.anything(),
            pricePerTonne: expect.anything(),
            priceCurrency: 'EUR',
            regionCode: 'BG-16',
            regionName: 'Пловдив',
            lat: 42.1,
            lon: 24.7,
            sellerDisplayName: 'Иванов ЕООД',
            sellerContact: '+359 888 123 456',
            publishAsFarm: true,
        });
        // And the line the ruling drew in the other direction: `sellerUserId`
        // is themselves and adds nothing, so it stays out by RULE rather than
        // by decision.
        expect(row).not.toHaveProperty('sellerUserId');
    });

    it('hands the person their own ACCOUNT facts and preferences — #2863', async () => {
        const me = await makeUser('accountfacts');
        // `bottomTabOrder` is a JSON column, not a string — raw SQL needs the
        // cast, and without it Postgres answers 22P02 rather than coercing.
        await globalPrisma.$executeRawUnsafe(
            `UPDATE "User" SET "image" = $2, "bottomTabOrder" = $3::jsonb,
                 "acceptedTermsVersion" = $4 WHERE "id" = $1`,
            me, 'avatars/example.webp', '["journal","tasks","exchange"]', 'v3',
        );

        const out = await exportPersonalData(me);
        // Their avatar and the preferences they set. Absent before the ruling.
        expect(out.account).toMatchObject({
            image: 'avatars/example.webp',
            bottomTabOrder: ['journal', 'tasks', 'exchange'],
            acceptedTermsVersion: 'v3',
        });
        // The erasure state is theirs too — `/api/auth/me` already hands
        // `deletion` to the native recovery screen, so withholding it here was
        // the inconsistent half. NULL for a person who never asked, which is
        // the value this assertion wants: the KEY has to be present.
        expect(out.account).toHaveProperty('deletionRequestedAt', null);
        expect(out.account).toHaveProperty('terminatedAt', null);
        // And no credential, ever. The rule that keeps `passwordHash` and
        // `emailHash` out is older than this change and must survive it.
        expect(out.account).not.toHaveProperty('passwordHash');
        expect(out.account).not.toHaveProperty('emailHash');
    });

    it('marks a collection truncated rather than silently returning a prefix', async () => {
        const me = await makeUser('mine');
        const out = await exportPersonalData(me);

        // An export that quietly omits rows is worse than one that admits it.
        expect(out.contentReports.truncated).toBe(false);
        expect(out.exportedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    });
});
