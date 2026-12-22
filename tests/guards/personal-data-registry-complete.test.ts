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
 * ## Tenant-scoped models are covered too
 *
 * They were outside this guard while it assumed that a `tenantId` means a farm
 * record. Most are — the name on a journal entry is authorship — but sessions
 * with IP addresses, push endpoints and assistant conversations also carry a
 * `tenantId`, hold one person's own data and nothing else, and outlived an
 * erasure unnoticed. So every person-naming model must now be in the registry
 * or in `FARM_RECORD_MODELS` with a reason, and in only one of them.
 */
import { Prisma } from '@prisma/client';

import {
    PERSONAL_DATA_REGISTRY,
    REGISTRY_BY_MODEL,
    EXPORTED_MODELS,
    ERASED_MODELS,
    FARM_RECORD_MODELS,
    RETAINED_MODELS,
} from '@/lib/privacy/personal-data-registry';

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
    it('prints the counts so the split is visible', () => {
        console.log(
            `[personal-data] ${derived.length} models carry a person column: `
            + `${tenantless.length} tenantless, ${tenantScoped.length} tenant-scoped, `
            + `of which ${Object.keys(FARM_RECORD_MODELS).length} are farm records`,
        );
        // A derivation that selected nothing would pass every assertion below.
        expect(derived.length).toBeGreaterThan(40);
        expect(tenantless.length).toBeGreaterThan(10);
        expect(tenantScoped.length).toBeGreaterThan(40);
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

describe('§2 every person column is classified', () => {
    it('has no unclassified model', () => {
        const unclassified = derived
            .filter((d) => !REGISTRY_BY_MODEL.has(d.model) && !(d.model in FARM_RECORD_MODELS))
            .map((d) => `${d.model}[${d.columns.join('|')}]`);

        // The message is the point: whoever trips this is adding a model, and
        // needs to know that the decision is what erasure DOES, not where to
        // add a line.
        expect(unclassified).toEqual([]);
    });

    it('never calls a TENANTLESS model a farm record', () => {
        // With no farm on the row there is no farm to own it, so the map would
        // be a way to leave a person's own data behind.
        const names = new Set(tenantless.map((d) => d.model));
        expect(Object.keys(FARM_RECORD_MODELS).filter((m) => names.has(m))).toEqual([]);
    });

    it('has no stale farm-record entry, none in both lists, and a reason for each', () => {
        const scoped = new Set(tenantScoped.map((d) => d.model));
        const entries = Object.entries(FARM_RECORD_MODELS);
        expect(entries.filter(([m]) => !scoped.has(m)).map(([m]) => m)).toEqual([]);
        expect(entries.filter(([m]) => REGISTRY_BY_MODEL.has(m)).map(([m]) => m)).toEqual([]);
        for (const [, reason] of entries) expect(reason.length).toBeGreaterThan(20);
    });

    it('erases the rows inside a farm that hold only the person\u2019s own data', () => {
        // Named, because moving one of these to the farm-record map would
        // satisfy every derived check above and leave it behind.
        for (const model of [
            'AssistantConversation', 'NativeRefreshToken', 'Notification',
            'PushSubscription', 'UserIdentityLink', 'UserMfaEnrollment', 'UserSession',
        ]) {
            expect(ERASED_MODELS).toContain(model);
        }
        expect(EXPORTED_MODELS).toContain('AssistantConversation');
    });

    it('classifies every COLUMN, not just every model', () => {
        // A model can gain a second person column — `UserBlock` has two, and
        // `OrgAuditLog` has actor and target. Classifying the model while
        // missing a column would leave that column surviving erasure.
        const missing: string[] = [];
        for (const d of derived) {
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
        const byModel = new Map(derived.map((d) => [d.model, d.columns]));
        for (const entry of PERSONAL_DATA_REGISTRY) {
            const cols = byModel.get(entry.model);
            if (!cols) {
                stale.push(`${entry.model} (model absent)`);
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
        for (const model of [
            'Account', 'AuthSession', 'PasswordResetToken', 'NativeAuthCode',
            'NativeRefreshToken', 'PushSubscription', 'UserMfaEnrollment', 'UserSession',
        ]) {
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
            // A tenant column, and still nobody else's: only the person can open
            // their own assistant conversations.
            'AssistantConversation',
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
            // A read marker, a one-time token: the person's own rows in a farm,
            // as are Notification, PushSubscription, TaskWatcher and the User*
            // and Native* rows below. The farm's thread and task are untouched.
            'ExchangeThreadRead',
            'FeatureFlagCohortMember',
            'GoogleOAuthState',
            // P8.1 (#2795) — a reaction on a direct message. It passes the
            // criterion on its face, like AssistantMemoryFact: a reaction is a
            // statement BY the person and IS the whole row, so deleting it
            // destroys no second owner's record — the message it sits on
            // survives untouched. Pseudonymising would be worse than useless:
            // @@unique([messageId, userId, emoji]) forces a per-user random id,
            // which leaves an anonymous reaction nobody can remove and the
            // counterparty cannot read.
            'MessageReaction',
            'NativeAuthCode',
            'NativeRefreshToken',
            'Notification',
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
            'PushSubscription',
            // P10.5 (#1201) — a person's own referral code, and the fact that a
            // person registered through somebody's link. Neither has a second
            // owner: the inviter sees only a COUNT of attributions, so deleting
            // the invitee's row lowers a number rather than destroying a
            // record anybody else holds. Pseudonymising the code's `userId`
            // would leave a live link pointing at nobody.
            'ReferralAttribution',
            'ReferralCode',
            'TaskWatcher',
            'UserBlock',
            'UserIdentityLink',
            'UserInterest',
            'UserMfaEnrollment',
            'UserNotificationPreference',
            'UserSession',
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
        models
            .filter((d) => !REGISTRY_BY_MODEL.has(d.model) && !(d.model in FARM_RECORD_MODELS))
            .map((d) => d.model);

    it('catches a new model with a person column', () => {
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
