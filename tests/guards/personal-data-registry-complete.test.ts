/**
 * P5.6 — every person-naming column is classified (#1597).
 *
 * This is the guard that issue asks for, in its own words:
 *
 *   > pseudonymisation here is an UPDATE across named columns rather than a
 *   > cascade, so the erasure job must enumerate them and a new table holding a
 *   > person id is a new place to forget. That wants a guard deriving the column
 *   > list from the DMMF rather than listing it.
 *
 * So the population comes from `Prisma.dmmf.datamodel.models` at runtime, never
 * from a list here. A model that gains a person column fails this test until
 * somebody decides what erasure does to it — which is the only way the decision
 * gets made at all, since an unclassified column silently survives erasure and
 * nothing else notices.
 *
 * ## Both populations, tenantless AND tenant-scoped
 *
 * This guard covered only the TENANTLESS models until 2026-12-22, on the
 * stated ground that every tenant-scoped person column is farm authorship.
 * That was false: a person's assistant conversations, sessions (IP, user
 * agent) and device tokens sat on tenant-scoped models and survived erasure,
 * invisible to a guard that never looked there. §7 derives the tenant-scoped
 * population the same way and requires each model to be classified in
 * `TENANT_SCOPED_PERSONAL_DATA` — erased, cleared, or kept as a farm record
 * with a written reason.
 */
import { Prisma } from '@prisma/client';

import {
    PERSONAL_DATA_REGISTRY,
    REGISTRY_BY_MODEL,
    EXPORTED_MODELS,
    ERASED_MODELS,
    RETAINED_MODELS,
    TENANT_SCOPED_PERSONAL_DATA,
    TENANT_SCOPED_BY_MODEL,
    OTHER_PERSON_REFERENCES,
} from '@/lib/privacy/personal-data-registry';
import { readFileSync } from 'fs';
import { join } from 'path';

import { blankNonCode } from '../helpers/blank-non-code';
import { collectSourceFiles } from '../helpers/collect-files';

/**
 * A column naming a person.
 *
 * Suffix-matched on `userId` rather than a list of known spellings, because the
 * schema uses at least seven (`reporterUserId`, `blockerUserId`,
 * `blockedUserId`, `recipientUserId`, `inquirerUserId`, `senderUserId`,
 * `actorUserId`, …) and a list of them is the thing that goes stale.
 */
const PERSON_COLUMN = /[Uu]serId$/;

interface Derived {
    readonly model: string;
    readonly columns: string[];
    readonly tenantScoped: boolean;
}

const derived: Derived[] = Prisma.dmmf.datamodel.models
    .map((m) => ({
        model: m.name,
        columns: m.fields
            .filter((f) => f.kind === 'scalar' && PERSON_COLUMN.test(f.name))
            .map((f) => f.name)
            .sort(),
        tenantScoped: m.fields.some((f) => f.name === 'tenantId'),
    }))
    .filter((d) => d.columns.length > 0);

const tenantless = derived.filter((d) => !d.tenantScoped);
const tenantScoped = derived.filter((d) => d.tenantScoped);

describe('§1 the population, printed', () => {
    it('prints both counts so the tenantless split is visible', () => {
        console.log(
            `[personal-data] ${derived.length} models carry a person column: `
            + `${tenantless.length} tenantless (§2), `
            + `${tenantScoped.length} tenant-scoped (§7)`,
        );
        // A derivation that selected nothing would pass every assertion below.
        expect(derived.length).toBeGreaterThan(40);
        expect(tenantless.length).toBeGreaterThan(10);
    });

    it('finds the trust & safety tables, so the matcher is not broken', () => {
        // Positive control. P5.6's exit criterion names these specifically, so
        // if the regex stopped matching they are the ones that must still
        // appear.
        const names = tenantless.map((d) => d.model);
        expect(names).toContain('ContentReport');
        expect(names).toContain('UserBlock');
        expect(names).toContain('StatementOfReasons');
    });
});

describe('§2 every tenantless person column is classified', () => {
    it('has no unclassified model', () => {
        const unclassified = tenantless
            .filter((d) => !REGISTRY_BY_MODEL.has(d.model))
            .map((d) => `${d.model}[${d.columns.join('|')}]`);

        // The message is the point: whoever trips this is adding a model, and
        // needs to know that the decision is what erasure DOES, not where to
        // add a line.
        expect(unclassified).toEqual([]);
    });

    it('classifies every COLUMN, not just every model', () => {
        // A model can gain a second person column — `UserBlock` has two, and
        // `OrgAuditLog` has actor and target. Classifying the model while
        // missing a column would leave that column surviving erasure.
        const missing: string[] = [];
        for (const d of tenantless) {
            const entry = REGISTRY_BY_MODEL.get(d.model);
            if (!entry) continue;
            for (const col of d.columns) {
                if (!entry.columns.includes(col)) missing.push(`${d.model}.${col}`);
            }
        }
        expect(missing).toEqual([]);
    });

    it('has no entry for a column the schema no longer has', () => {
        // The other direction. A stale entry is cover for whatever is created
        // at that name next, and it would make the erasure job query a column
        // that is gone.
        const stale: string[] = [];
        const byModel = new Map(tenantless.map((d) => [d.model, d.columns]));
        for (const entry of PERSONAL_DATA_REGISTRY) {
            const cols = byModel.get(entry.model);
            if (!cols) {
                stale.push(`${entry.model} (model absent or now tenant-scoped)`);
                continue;
            }
            for (const col of entry.columns) {
                if (!cols.includes(col)) stale.push(`${entry.model}.${col}`);
            }
        }
        expect(stale).toEqual([]);
    });
});

describe('§3 every entry carries a real reason', () => {
    it.each(PERSONAL_DATA_REGISTRY.map((e) => [e.model, e] as const))(
        '%s explains its disposition',
        (_model, entry) => {
            // Long enough to be an argument rather than a label. Every entry
            // here is a decision about someone's personal data; "legal" or
            // "TODO" is not a decision.
            expect(entry.reason.length).toBeGreaterThan(80);
            expect(entry.reason).not.toMatch(/^(TODO|FIXME|n\/a|see above|legal)\b/i);
            expect(entry.columns.length).toBeGreaterThan(0);
        },
    );

    it('a RETAIN disposition names a basis or a mechanism', () => {
        // The owner's ruling is Art 17(3)(b), and a retention that cannot say
        // why it retains is the one an auditor asks about first. An
        // immutability mechanism (a hash chain) counts: that is a technical
        // impossibility rather than a legal choice, and both are answers.
        for (const entry of PERSONAL_DATA_REGISTRY) {
            if (!entry.disposition.startsWith('RETAIN')) continue;
            expect(entry.reason).toMatch(/17\(3\)\(b\)|hash chain|immutab|append-only|platform/i);
        }
    });
});

describe('§4 the derived lists are coherent', () => {
    it('every model is in exactly one of exported / not, and erased / not', () => {
        // Guards against a disposition string typo producing a model that is
        // in no list at all — which would read as "handled" while being
        // handled by nothing.
        for (const entry of PERSONAL_DATA_REGISTRY) {
            const exported = EXPORTED_MODELS.includes(entry.model);
            const erased = ERASED_MODELS.includes(entry.model);
            const retained = RETAINED_MODELS.includes(entry.model);
            expect(erased || retained).toBe(true);
            expect(erased && retained).toBe(false);
            // Exported-ness is independent of erased-ness, so only the
            // disposition decides it.
            expect(exported).toBe(entry.disposition.endsWith('_AND_EXPORT'));
        }
    });

    it('the trust & safety rows the exit criterion names ARE exported', () => {
        // #1597: "proven to include the trust & safety rows that name them."
        expect(EXPORTED_MODELS).toContain('ContentReport');
        expect(EXPORTED_MODELS).toContain('UserBlock');
        expect(EXPORTED_MODELS).toContain('StatementOfReasons');
    });

    it('credentials are NEVER exported', () => {
        // A downloadable file containing a live refresh token or a reset token
        // is a credential leak, and answers nothing the person asked.
        for (const model of ['Account', 'AuthSession', 'PasswordResetToken']) {
            expect(EXPORTED_MODELS).not.toContain(model);
            expect(ERASED_MODELS).toContain(model);
        }
    });

    it('the hash chains are NEVER erased', () => {
        // Rewriting a row inside a hash chain breaks verification for every
        // entry after it — #1597's real exit criterion is that the chain still
        // verifies after an erasure.
        for (const model of ['OrgAuditLog', 'PlatformAuditLog']) {
            expect(ERASED_MODELS).not.toContain(model);
            expect(RETAINED_MODELS).toContain(model);
        }
    });

    it('ContentReport is RETAINED, which is what makes erasure incomplete', () => {
        // The owner ruling of 2026-10-11, pinned here because it is the single
        // most consequential entry: it is why the privacy notice has to say
        // erasure is incomplete.
        expect(RETAINED_MODELS).toContain('ContentReport');
        expect(ERASED_MODELS).not.toContain('ContentReport');
    });
});

describe('§5 every ERASE entry says HOW, and no RETAIN entry pretends to', () => {
    it('an ERASE disposition carries an action', () => {
        // Without this, an erasable column could be classified and still not
        // erased by anything — which is the same silent survival the registry
        // exists to prevent, one level up.
        const missing = PERSONAL_DATA_REGISTRY
            .filter((e) => e.disposition.startsWith('ERASE') && !e.action)
            .map((e) => e.model);
        expect(missing).toEqual([]);
    });

    it('a RETAIN disposition carries NO action', () => {
        // An action on a retained entry is dead configuration that reads like
        // a decision — and if anything ever ran it, it would erase a column
        // the Art 17(3)(b) ruling says we keep.
        const spurious = PERSONAL_DATA_REGISTRY
            .filter((e) => e.disposition.startsWith('RETAIN') && e.action)
            .map((e) => e.model);
        expect(spurious).toEqual([]);
    });

    it('DELETE_ROW is used only where the row has no meaning without the person', () => {
        // Named explicitly, because choosing DELETE_ROW for a row somebody ELSE
        // also owns destroys their record: a farm's listing, a counterparty's
        // conversation. Those are PSEUDONYMISE_COLUMN.
        const deleted = PERSONAL_DATA_REGISTRY
            .filter((e) => e.action === 'DELETE_ROW')
            .map((e) => e.model)
            .sort();
        expect(deleted).toEqual([
            'Account',
            // #2671 — the assistant's per-person memory profile. It passes this
            // test's criterion on its face: a remembered point is a statement
            // ABOUT the person, not somebody else's record that happens to name
            // them, so deleting it destroys no second owner's history. There is
            // no tenant column for the same reason.
            //
            // Pseudonymising would be worse than useless here, as with
            // PersonProfile: the row also stores the person's VERBATIM sentence
            // as evidence, so a pseudonymised `userId` would leave their own
            // words attached to a random id — still identifying, and now
            // unreachable by the «Какво помни асистентът» screen that exists to
            // let them delete it.
            'AssistantMemoryFact',
            'AuthSession',
            // P9.1 (#2935) — where the person was MENTIONED. The only entry in
            // this set whose person column was written by somebody ELSE, and it
            // still passes the criterion: the row is an index existing solely
            // to address a push, so without the person it addresses nothing.
            // The post body that named them is a different row and belongs to
            // its author, so deleting this destroys no second owner's record.
            'ChannelPostMention',
            // P9.1 — a reaction on a CHANNEL post. Identical in kind to
            // `MessageReaction` below, one domain over: a statement BY the
            // person that IS the whole row, so deleting it destroys no second
            // owner's record — the post it sits on survives untouched. And
            // @@unique([postId, userId, emoji]) would force a per-user random
            // id if pseudonymised, leaving an anonymous reaction nobody can
            // remove and no reader can interpret.
            'ChannelPostReaction',
            'FeatureFlagCohortMember',
            // P8.1 (#2795) — a reaction on a direct message. It passes the
            // criterion on its face, like AssistantMemoryFact: a reaction is a
            // statement BY the person and IS the whole row, so deleting it
            // destroys no second owner's record — the message it sits on
            // survives untouched. Pseudonymising would be worse than useless:
            // @@unique([messageId, userId, emoji]) forces a per-user random id,
            // which leaves an anonymous reaction nobody can remove and the
            // counterparty cannot read.
            'MessageReaction',
            'OrgMembership',
            // #3478 — a passkey and the challenge for adding one. Both are the
            // person's own credential artefacts, like PasswordResetToken next
            // to them: nobody else owns them, and a pseudonymised passkey
            // would be a working sign-in attached to nobody.
            'PasskeyChallenge', 'PasskeyCredential',
            'PasswordResetToken',
            // P6.1 — a person's own public identity. It passes this test's own
            // criterion exactly: nobody else owns it, so deleting it destroys
            // no one else's record. The alternative is worse than useless here
            // — pseudonymising `userId` leaves a published displayName and
            // self-description attached to a random pseudonym, still
            // identifying the person and now unfindable.
            'PersonProfile',
            // #3020 — a push quiet hours held back, waiting for the 06:00
            // summary. The same kind of row as `ChannelPostMention` above: an
            // index that exists solely to address an interruption, so without
            // the person it addresses nothing.
            //
            // It names no second party, which is the criterion. The
            // destination is kept as a channel, post or conversation id and
            // never as a sender, so deleting it destroys nobody's record — the
            // post or message that caused it belongs to its author and is a
            // different row entirely. Pseudonymising would leave an
            // undeliverable instruction addressed to a random id, which the
            // summary would then count for ever.
            'PersonPushDeferral',
            // P10.5 (#1201) — a person's own referral code, and the fact that a
            // person registered through somebody's link. Neither has a second
            // owner: the inviter sees only a COUNT of attributions, so deleting
            // the invitee's row lowers a number rather than destroying a
            // record anybody else holds. Pseudonymising the code's `userId`
            // would leave a live link pointing at nobody.
            'ReferralAttribution',
            'ReferralCode',
            // #3881 — a sign-in link still to be ended at Apple. The person's own.
            'AppleLinkRevocation',
            // #3741 — a ten-minute attempt to add a provider. The person's own.
            'SignInLinkAttempt',
            'UserBlock',
        ]);
    });

    it('every PSEUDONYMISE target is a row with a SECOND owner', () => {
        // The complement of the above, asserted by a property rather than a
        // list: the row must belong to somebody else too, which is what makes
        // overwriting the person column the right act and deleting the row the
        // wrong one.
        //
        // A SECOND OWNER IS A FARM **OR** ANOTHER PERSON. This property tested
        // only for a farm — a `*TenantId` column — and that was sufficient for
        // as long as every shared row in this product was commercial: a
        // listing, an exchange thread, a message between two farms.
        //
        // P8.1 (#2795) is the first case where it is not. A direct
        // conversation's counterparty is a PERSON, named in
        // `ConversationParticipant` rather than in a tenant column, and these
        // tables have no tenant at all by design (two people in a conversation
        // may share no farm). Under the narrow property the only way to
        // classify them was DELETE_ROW, which the test above calls out by name
        // as destroying "a counterparty's conversation" — so the narrow
        // property would have forced exactly the mistake its sibling forbids.
        //
        // The widening is DERIVED, not an allowlist: a model qualifies by
        // hanging off a SHARED OBJECT, which makes the second owner structural
        // rather than asserted. A new tenantless table with a person column and
        // no shared parent still fails, which is the regression this exists for.
        //
        // P9.1 (#2935) added the second such object. A channel is shared by
        // every member — more widely than a conversation, not less — so
        // `ChannelMembership` and `ChannelPost` are the same case as their
        // conversation counterparts, and under the conversation-only predicate
        // the only available classification would again have been DELETE_ROW:
        // deleting a post would remove content other members read and replied
        // to, and deleting a membership would drift `Channel.memberCount`,
        // which is denormalised precisely because the membership policy admits
        // only the caller's own row.
        //
        // Each new shared-object domain widens this list, and that is the
        // intended cost: it is one line per domain, visible in a diff, against
        // an allowlist that would grow one line per TABLE and say nothing about
        // why.
        const SHARED_OBJECTS: readonly { readonly model: string; readonly fk: string }[] = [
            { model: 'Conversation', fk: 'conversationId' },
            { model: 'Channel', fk: 'channelId' },
        ];
        const conversationGraph = (
            model: { readonly name: string; readonly fields: readonly { readonly name: string }[] },
        ): boolean =>
            SHARED_OBJECTS.some(
                (o) => model.name === o.model || model.fields.some((f) => f.name === o.fk),
            );

        for (const entry of PERSONAL_DATA_REGISTRY) {
            if (entry.action !== 'PSEUDONYMISE_COLUMN') continue;
            const model = Prisma.dmmf.datamodel.models.find((m) => m.name === entry.model)!;
            const ownedByAFarm = model.fields.some((f) => /TenantId$/.test(f.name));
            const ownedByAnotherPerson = conversationGraph(model);
            expect(ownedByAFarm || ownedByAnotherPerson).toBe(true);
        }
    });
});

describe('§6 the detector can tell a classified column from an unclassified one', () => {
    // Mutation proof against synthetic input, because every real model is
    // currently classified — so a green §2 is also what a detector that checks
    // nothing produces.
    const classify = (models: Array<{ model: string; columns: string[] }>) =>
        models.filter((d) => !REGISTRY_BY_MODEL.has(d.model)).map((d) => d.model);

    it('catches a new tenantless model with a person column', () => {
        expect(classify([{ model: 'AppealRequest', columns: ['appellantUserId'] }]))
            .toEqual(['AppealRequest']);
    });

    it('does not flag one that is classified', () => {
        expect(classify([{ model: 'ContentReport', columns: ['reporterUserId'] }]))
            .toEqual([]);
    });

    it('the COLUMN check catches a second column on a classified model', () => {
        const entry = REGISTRY_BY_MODEL.get('ContentReport')!;
        // A model classified for one column and silently gaining another is
        // the subtler failure, and the one §2's second test exists for.
        expect(entry.columns).not.toContain('reviewedByUserId');
    });
});

describe('§7 every TENANT-SCOPED person column is classified too', () => {
    const erasure = blankNonCode(
        readFileSync(join(process.cwd(), 'src/app-layer/usecases/account-erasure.ts'), 'utf8'),
    );
    const exporter = blankNonCode(
        readFileSync(join(process.cwd(), 'src/app-layer/usecases/personal-data-export.ts'), 'utf8'),
    );
    const delegateName = (model: string) => model.charAt(0).toLowerCase() + model.slice(1);

    it('prints the split, so a shrinking population is visible', () => {
        const by = (a: string) => TENANT_SCOPED_PERSONAL_DATA.filter((e) => e.action === a).length;
        console.log(
            `[personal-data-tenant] ${tenantScoped.length} tenant-scoped models with a person column: `
            + `${by('DELETE_ROW')} deleted, ${by('NULL_COLUMN')} cleared, `
            + `${by('END_MEMBERSHIP')} ended, ${by('REVOKE_SESSION')} revoked, ${by('KEEP')} kept`,
        );
        expect(tenantScoped.length).toBeGreaterThan(40);
        // Positive control: the three the audit found must be in the population.
        const names = tenantScoped.map((d) => d.model);
        for (const m of ['AssistantConversation', 'UserSession', 'PushSubscription']) {
            expect(names).toContain(m);
        }
    });

    it('has no unclassified model or column', () => {
        const missing: string[] = [];
        for (const d of tenantScoped) {
            const entry = TENANT_SCOPED_BY_MODEL.get(d.model);
            if (!entry) { missing.push(d.model); continue; }
            for (const col of d.columns) {
                if (!entry.columns.includes(col)) missing.push(`${d.model}.${col}`);
            }
        }
        expect(missing).toEqual([]);
    });

    it('has no entry the schema no longer supports', () => {
        const byModel = new Map(tenantScoped.map((d) => [d.model, d.columns]));
        const stale: string[] = [];
        for (const e of TENANT_SCOPED_PERSONAL_DATA) {
            const cols = byModel.get(e.model);
            if (!cols) { stale.push(`${e.model} (absent or now tenantless)`); continue; }
            for (const c of e.columns) if (!cols.includes(c)) stale.push(`${e.model}.${c}`);
        }
        expect(stale).toEqual([]);
    });

    it('every entry carries a real reason', () => {
        for (const e of TENANT_SCOPED_PERSONAL_DATA) {
            expect(e.reason.length).toBeGreaterThan(80);
        }
    });

    it('the three the audit found are removed, and AiUsageEvent is cleared', () => {
        for (const m of ['AssistantConversation', 'PushSubscription']) {
            expect(TENANT_SCOPED_BY_MODEL.get(m)?.action).toBe('DELETE_ROW');
        }
        expect(TENANT_SCOPED_BY_MODEL.get('AiUsageEvent')?.action).toBe('NULL_COLUMN');
    });

    it('a NULL_COLUMN entry names only nullable columns', () => {
        // Prisma 7 no longer emits isRequired (see the registry), so this
        // reads the schema TEXT.
        const schema = ['ai', 'auth', 'automation', 'agriculture', 'files', 'work']
            .map((f) => readFileSync(join(process.cwd(), `prisma/schema/${f}.prisma`), 'utf8'))
            .join('\n');
        for (const e of TENANT_SCOPED_PERSONAL_DATA.filter((x) => x.action === 'NULL_COLUMN')) {
            const block = schema.match(new RegExp(`^model ${e.model} \\{[\\s\\S]*?^\\}`, 'm'))?.[0] ?? '';
            expect(block).not.toBe('');
            for (const c of e.columns) {
                expect(block).toMatch(new RegExp(`^\\s+${c}\\s+String\\?`, 'm'));
            }
        }
    });

    it('erasure iterates this list, so an entry cannot be classified and not run', () => {
        expect(erasure).toMatch(/for \(const entry of TENANT_SCOPED_PERSONAL_DATA\)/);
        expect(erasure).toMatch(/entry\.action === 'KEEP' \|\| entry\.action === 'END_MEMBERSHIP'\) continue/);
        // Sessions are revoked and stripped, never deleted: a missing row reads
        // as not revoked in the session check.
        expect(TENANT_SCOPED_BY_MODEL.get('UserSession')?.action).toBe('REVOKE_SESSION');
        expect(erasure).toMatch(/entry\.action === 'REVOKE_SESSION'/);
        // The one model handled beside the loop is handled.
        expect(TENANT_SCOPED_BY_MODEL.get('TenantMembership')?.action).toBe('END_MEMBERSHIP');
        expect(erasure).toMatch(/await copyCertificatesIntoDiary\(tx, userId\)/);
        expect(erasure).toMatch(/await clearAndEndMemberships\(tx, userId\)/);
        expect(TENANT_SCOPED_PERSONAL_DATA.filter((e) => e.action === 'END_MEMBERSHIP').map((e) => e.model))
            .toEqual(['TenantMembership']);
    });

    it('an exported entry is read by the export', () => {
        for (const e of TENANT_SCOPED_PERSONAL_DATA.filter((x) => x.exported)) {
            expect(exporter).toContain(`prisma.${delegateName(e.model)}.findMany(`);
        }
    });

    it('a tenant-scoped credential is erased and never exported', () => {
        // Ported from #3766's guard, whose own tenant-scoped list this one
        // replaced: a credential copied into a downloadable file is a risk to
        // the person, and answers nothing they asked.
        for (const model of [
            'NativeAuthCode', 'NativeRefreshToken', 'PushSubscription',
            'UserMfaEnrollment', 'UserSession', 'UserIdentityLink', 'GoogleOAuthState',
        ]) {
            const e = TENANT_SCOPED_BY_MODEL.get(model);
            expect(e?.exported).toBe(false);
            expect(['DELETE_ROW', 'REVOKE_SESSION']).toContain(e?.action);
        }
    });

    it('the e-mail outbox, which has no person column, is deleted by address', () => {
        // Outside the derivation by construction (it holds an address, not an
        // id), so named here instead. EXACT lower-cased equality, never
        // `mode: 'insensitive'`, which compiles to ILIKE where `_` and `%`
        // match other addresses.
        expect(erasure).toMatch(/DELETE FROM "NotificationOutbox"\s+WHERE lower\("toEmail"\) = lower\(\$\{address\}\)/);
        expect(erasure).not.toMatch(/mode:\s*'insensitive'/);
    });
});

/**
 * §8 — person references not spelled `…UserId`, and ADDRESSES.
 *
 * §2 and §7 select by the `…UserId` suffix, which misses an FK to `User`
 * spelled `invitedById` or `reviewerId`, an id column with no FK at all, and
 * every column holding an e-mail address, phone, contact, IP or sign-in
 * identifier. Read from the SCHEMA TEXT: Prisma 7's DMMF carries neither
 * `relationFromFields` nor `isRequired`, so a DMMF-based derivation of FKs
 * returns nothing — the same blind spot the nullable check above records.
 */
describe('§8 other person references and address-like columns', () => {
    const schemaFiles = collectSourceFiles({ roots: ['prisma/schema'], extensions: ['.prisma'], floor: 20 });
    const ADDRESS = /(email|Email|phone|Phone|contact|Contact|ipAddress|IpAddress|Ip$|identifier)/;
    const NOT_A_VALUE = /(Hash|Encrypted|At|Verified)$/;
    // A NAME, a postal ADDRESS, a MAILBOX or a member list by column name, and
    // the e-mail lookup hash, which NOT_A_VALUE would otherwise skip
    // (screening, 2026-12-22).
    const PERSON_CONTENT = /^(owner|ownerName|producerName|displayName|displayNameLatin|fullName|lessorName|address|membersJson|emailHash)$|Mailbox$/;

    const fkToUser: string[] = [];
    const byId: string[] = [];
    const addresses: string[] = [];
    const contents: string[] = [];
    // A model with exactly ONE row per person — a UNIQUE column that is a FK
    // to User — makes every text column on it about that person (AccessKey's
    // «Бележка (за кого е)» note, screening 2026-12-22). Its text columns,
    // other than ids and the FKs themselves, are the fifth population; a
    // model the registry deletes whole is exempt, its columns go with it.
    const oneToOne: string[] = [];
    const allColumns = new Set<string>();
    for (const file of schemaFiles) {
        let model: string | null = null;
        let fks = new Set<string>();
        let unique = new Set<string>();
        let texts: string[] = [];
        for (const line of readFileSync(file, 'utf8').split('\n')) {
            const open = /^model (\w+) \{/.exec(line);
            if (open) { model = open[1]!; fks = new Set(); unique = new Set(); texts = []; continue; }
            if (line.startsWith('}')) {
                const deletedWhole = PERSONAL_DATA_REGISTRY.some((r) => r.model === model && r.action === 'DELETE_ROW');
                if (model && !deletedWhole && [...fks].some((c) => unique.has(c))) {
                    for (const t of texts) if (!fks.has(t)) oneToOne.push(`${model}.${t}`);
                }
                model = null;
                continue;
            }
            if (!model) continue;
            const rel = /^\s+\w+\s+User\??\s+@relation\(.*fields:\s*\[([^\]]+)\]/.exec(line);
            if (rel) {
                for (const c of rel[1]!.split(',').map((x) => x.trim())) {
                    fks.add(c);
                    if (!PERSON_COLUMN.test(c)) fkToUser.push(`${model}.${c}`);
                }
            }
            const uniqueBlock = /^\s+@@unique\(\[(\w+)\]\)/.exec(line);
            if (uniqueBlock) unique.add(uniqueBlock[1]!);
            const col = /^\s+(\w+)\s+(String|Json)\b/.exec(line);
            if (!col) continue;
            const name = col[1]!;
            if (/@unique\b/.test(line)) unique.add(name);
            if (!/@id\b/.test(line)) texts.push(name);
            allColumns.add(`${model}.${name}`);
            if (PERSON_CONTENT.test(name)) contents.push(`${model}.${name}`);
            if (NOT_A_VALUE.test(name)) continue;
            if (/ById$/.test(name)) byId.push(`${model}.${name}`);
            if (ADDRESS.test(name)) addresses.push(`${model}.${name}`);
        }
    }
    const population = [...new Set([...fkToUser, ...byId, ...addresses, ...contents, ...oneToOne])].sort();

    it('prints the three populations, with controls', () => {
        console.log(
            `[personal-data-refs] ${fkToUser.length} FKs to User not spelled …UserId, `
            + `${byId.length} …ById columns, ${addresses.length} address-like columns, `
            + `${contents.length} name / address / mailbox columns, `
            + `${oneToOne.length} text columns on one-row-per-person models; `
            + `${population.length} distinct, ${Object.keys(OTHER_PERSON_REFERENCES).length} classified`,
        );
        // Controls: one of each kind the screening named.
        expect(fkToUser).toContain('EvidenceReview.reviewerId');
        expect(byId).toContain('EpordNotice.createdById');
        expect(addresses).toContain('TenantInvite.email');
        expect(addresses).toContain('UserSession.ipAddress');
        expect(contents).toContain('FarmProfile.producerName');
        expect(contents).toContain('TenantNotificationSettings.complianceMailbox');
        expect(contents).toContain('User.emailHash');
        expect(oneToOne).toContain('AccessKey.note');
        // PersonProfile is one row per person too, and the registry deletes it
        // whole, so its columns are not asked about.
        expect(oneToOne.some((k) => k.startsWith('PersonProfile.'))).toBe(false);
    });

    it('classifies every member', () => {
        expect(population.filter((k) => !OTHER_PERSON_REFERENCES[k])).toEqual([]);
    });

    it('has no entry naming a column the schema no longer has', () => {
        expect(Object.keys(OTHER_PERSON_REFERENCES).filter((k) => !allColumns.has(k))).toEqual([]);
    });

    it('every entry carries a real reason', () => {
        for (const [k, e] of Object.entries(OTHER_PERSON_REFERENCES)) {
            expect([k, e.reason.length > 40]).toEqual([k, true]);
        }
    });

    const ACTED_ON_VIA_HELPER: Record<string, string[]> = {
        PublicFarmProfile: ['withdrawFarmPublicationOnTx'],
    };

    it('every CLEARED / DELETED / REVOKED entry is acted on by the erasure', () => {
        const erasure = blankNonCode(
            readFileSync(join(process.cwd(), 'src/app-layer/usecases/account-erasure.ts'), 'utf8'),
        );
        const unhandled: string[] = [];
        for (const [k, e] of Object.entries(OTHER_PERSON_REFERENCES)) {
            if (e.decision === 'KEEP' || e.decision === 'NOT_A_PERSON') continue;
            const [model, column] = k.split('.') as [string, string];
            const delegate = model[0]!.toLowerCase() + model.slice(1);
            const viaRegistry = TENANT_SCOPED_BY_MODEL.get(model)?.action === 'DELETE_ROW'
                || TENANT_SCOPED_BY_MODEL.get(model)?.action === 'REVOKE_SESSION'
                || PERSONAL_DATA_REGISTRY.some((r) => r.model === model && r.action === 'DELETE_ROW');
            // A model the erasure reaches through a shared helper rather than
            // by name: the public farm page goes via #3759's takedown helper.
            const viaHelper = (ACTED_ON_VIA_HELPER[model] ?? []).some((h) => erasure.includes(`${h}(`));
            const named = viaHelper || erasure.includes(`"${model}"`) || erasure.includes(`tx.${delegate}.`)
                || (model === 'User' && /tx\.user\.update/.test(erasure));
            // A DELETED row takes every column with it; a CLEARED column must be named.
            const columnNamed = e.decision === 'DELETED' || erasure.includes(column) || viaRegistry || model === 'User';
            if (!(viaRegistry || (named && columnNamed))) unhandled.push(k);
        }
        expect(unhandled).toEqual([]);
    });
});
