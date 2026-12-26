/**
 * Coverage wave 17 — `JournalRepository`.
 *
 * 107 uncovered branches at 29.1%. Same shape as the wave 16 vendor
 * suite: assert the QUERY the repository emits, with `db` as a
 * recording double.
 *
 * Two contracts here carry more weight than the filter plumbing:
 *
 *  - **Soft delete.** Every read path must exclude `deletedAt != null`.
 *    A break does not lose data, it RESURFACES deleted entries into the
 *    journal — worse than a crash, because it looks like working
 *    software.
 *  - **Cross-tenant id validation.** `validLocationIds` /
 *    `validEquipmentIds` / `validParcelIds` are what stop a caller
 *    attaching another tenant's location, equipment or parcel to their
 *    own journal entry. They are the tenant boundary for those joins.
 */
import { JournalRepository, encodeDiaryCursor } from '@/app-layer/repositories/JournalRepository';
import { makeRequestContext } from '../../helpers/make-context';
import { MACHINE_ASSET_TYPE_LIST } from '@/lib/agriculture/machine-asset-types';
import { encodeCursor, MAX_LIMIT, DEFAULT_LIMIT } from '@/lib/pagination';
import type { PrismaTx } from '@/lib/db-context';

const ctx = makeRequestContext('ADMIN'); // tenantId: 'tenant-1', userId: 'user-1'

function makeDb() {
    const model = () => ({
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({ id: 'created' }),
        update: jest.fn().mockResolvedValue({ id: 'updated' }),
        delete: jest.fn().mockResolvedValue({ id: 'deleted' }),
        deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
        groupBy: jest.fn().mockResolvedValue([]),
    });
    return {
        // The folded ДНЕВНИК list aggregates per treatment with a `GROUP BY`
        // (#1740), so a DB double without `$queryRaw` throws
        // "is not a function" the moment a page has rows — which is exactly
        // what it did when the aggregate replaced a bounded `findMany`.
        //
        // Returns an empty set: these are CLAUSE tests, asserting the `where`
        // the repository emits. The aggregate's arithmetic is covered against
        // a real database in `tests/integration/dnevnik-list-fold.test.ts`,
        // where it can be wrong in ways a double cannot express.
        $queryRaw: jest.fn().mockResolvedValue([]),
        logEntry: model(),
        logEntryFile: model(),
        location: model(),
        // The machine register is `asset` since the Equipment merge —
        // `validEquipmentIds` / `listEquipment` delegate to it.
        asset: model(),
        parcel: model(),
        // `_treatmentAuthorship` (#2175) asks `task.groupBy` who recorded each
        // treatment on the page, so `mayDelete` can be answered server-side.
        // A double without it throws "cannot read properties of undefined" the
        // moment a page has rows — the SECOND time this file has learnt that
        // lesson, after `$queryRaw` above.
        //
        // Empty, for the same reason: these are CLAUSE tests. Whether the
        // flags are RIGHT is covered against a real database in
        // `tests/integration/diary-treatment-delete.test.ts`, where authorship
        // can differ between rows in ways a double cannot express — both
        // `mayDelete` and `mayCorrect` (#2172), including the mixed-authorship
        // arm that refuses admins too.
        //
        // That sentence was false when written: it named the right file and no
        // integration test asserted either flag. The coverage exists now.
        task: model(),
    };
}

type FakeDb = ReturnType<typeof makeDb>;
const asTx = (db: FakeDb) => db as unknown as PrismaTx;

const argOf = (fn: jest.Mock) => fn.mock.calls[0][0];
const whereOf = (fn: jest.Mock) => argOf(fn).where;

let db: FakeDb;
beforeEach(() => {
    db = makeDb();
});

describe('JournalRepository — soft-delete visibility', () => {
    it('hides soft-deleted entries from the default listing', async () => {
        // Break: dropping `deletedAt: null` resurfaces every deleted
        // entry into the journal. Nothing errors — the app just starts
        // showing records the user believes they removed.
        await JournalRepository.list(asTx(db), ctx);

        expect(whereOf(db.logEntry.findMany)).toMatchObject({
            tenantId: 'tenant-1',
            deletedAt: null,
        });
    });

    it('hides soft-deleted entries from a single-entry read', async () => {
        // Break: the detail route would render a deleted entry.
        await JournalRepository.getById(asTx(db), ctx, 'e-1');

        expect(whereOf(db.logEntry.findFirst)).toEqual({
            id: 'e-1',
            tenantId: 'tenant-1',
            deletedAt: null,
        });
    });

    it('scopes the attached files of an entry to the tenant too', async () => {
        // Break: an unscoped `files` include would surface another
        // tenant's file rows on an otherwise correctly-scoped entry.
        await JournalRepository.getById(asTx(db), ctx, 'e-1');

        expect(argOf(db.logEntry.findFirst).include.files.where).toEqual({
            tenantId: 'tenant-1',
        });
    });

    it('deliberately INCLUDES soft-deleted rows in the restore/purge lookup', async () => {
        // The mirror of the rule above: restore and purge must be able
        // to find a deleted row. Break: adding `deletedAt: null` here
        // makes the trash can permanently un-restorable.
        await JournalRepository.getByIdWithDeleted(asTx(db), ctx, 'e-1');

        const where = whereOf(db.logEntry.findFirst);
        expect(where).toEqual({ id: 'e-1', tenantId: 'tenant-1' });
        expect(where).not.toHaveProperty('deletedAt');
    });

});

describe('JournalRepository — soft-delete lifecycle', () => {
    // NOTE: softDelete / restore / purge mutate by BARE id — no tenant
    // filter and no existence check, unlike VendorRepository which
    // guards inline. That is deliberate layering here: every caller in
    // `usecases/journal.ts` first runs the tenant-scoped `getById` /
    // `getByIdWithDeleted` and throws notFound, with RLS as the
    // database-level backstop. These tests pin the repository's actual
    // contract; the guard itself belongs to the usecase's tests.

    it('really deletes — the only delete there is now', async () => {
        // This was named "hard-deletes on purge", one of three methods:
        // `softDelete` stamped the flag, `restore` cleared it, `purge` made it
        // permanent. «Кошче» went on 2026-10-24 and the other two with it.
        //
        // Break: a silent conversion back to a flag would leave entries a
        // farmer deleted still printing in the ДНЕВНИК, with nothing in the
        // product able to show or clear them.
        //
        // `LogEntry` is NOT in `SOFT_DELETE_MODELS`, which is why this really
        // is a delete — the same call on `Task` is rewritten into an update by
        // the extension and cascades nothing (#2242).
        const result = await JournalRepository.hardDelete(asTx(db), ctx, 'e-1');

        expect(db.logEntry.delete).toHaveBeenCalledWith({ where: { id: 'e-1' } });
        expect(result).toBe(true);
    });
});

describe('JournalRepository — cross-tenant id validation', () => {
    it('returns an empty set without querying when given no ids', async () => {
        // Break: dropping the short-circuit issues `id: { in: [] }`,
        // a pointless round-trip on every free-hand entry.
        const result = await JournalRepository.validLocationIds(asTx(db), ctx, []);

        expect(result).toEqual(new Set());
        expect(db.location.findMany).not.toHaveBeenCalled();
    });

    it('confirms only the location ids that belong to the tenant', async () => {
        // Break: dropping the tenantId filter lets a caller attach
        // ANOTHER tenant's location to their journal entry — the whole
        // point of this helper.
        db.location.findMany.mockResolvedValue([{ id: 'loc-mine' }]);

        const result = await JournalRepository.validLocationIds(asTx(db), ctx, [
            'loc-mine',
            'loc-theirs',
        ]);

        expect(whereOf(db.location.findMany)).toMatchObject({
            tenantId: 'tenant-1',
            id: { in: ['loc-mine', 'loc-theirs'] },
        });
        // Only what the DB confirmed comes back.
        expect(result).toEqual(new Set(['loc-mine']));
        expect(result.has('loc-theirs')).toBe(false);
    });

    it('treats soft-deleted, retired and non-machine assets as invalid', async () => {
        // Break: omitting `deletedAt: null` lets retired equipment be
        // attached to new work records. Since the Equipment merge the
        // same call must ALSO exclude RETIRED machines and non-machine
        // asset types — otherwise a barn becomes a valid link target.
        await JournalRepository.validEquipmentIds(asTx(db), ctx, ['eq-1']);

        expect(whereOf(db.asset.findMany)).toMatchObject({
            tenantId: 'tenant-1',
            deletedAt: null,
            status: { not: 'RETIRED' },
            type: { in: MACHINE_ASSET_TYPE_LIST },
        });
    });

    it('treats soft-deleted parcels as invalid', async () => {
        // Break: same, for parcels — a retired parcel would accept new
        // operations.
        await JournalRepository.validParcelIds(asTx(db), ctx, ['p-1']);

        expect(whereOf(db.parcel.findMany)).toMatchObject({
            tenantId: 'tenant-1',
            deletedAt: null,
        });
    });

    it('bounds each validation query by the size of the id set', async () => {
        // Break: an unbounded findMany here trips the repository
        // query-shape guardrail and removes the explicit bound the
        // comment relies on.
        await JournalRepository.validParcelIds(asTx(db), ctx, ['p-1', 'p-2', 'p-3']);

        expect(argOf(db.parcel.findMany).take).toBe(3);
    });
});

describe('JournalRepository — filter translation', () => {
    it('passes type and status straight through', async () => {
        await JournalRepository.list(asTx(db), ctx, {
            type: ['INPUT_APPLICATION'],
            status: ['DONE'],
        });

        expect(whereOf(db.logEntry.findMany)).toMatchObject({
            type: { in: ['INPUT_APPLICATION'] },
            status: { in: ['DONE'] },
        });
    });

    it('builds a half-open range when only one date bound is given', async () => {
        // Break: emitting `lte: undefined` alongside `gte` — Prisma
        // rejects an undefined comparator inside a filter object.
        await JournalRepository.list(asTx(db), ctx, { occurredFrom: '2026-03-01' });

        const { occurredAt } = whereOf(db.logEntry.findMany);
        expect(Object.keys(occurredAt)).toEqual(['gte']);
        expect(occurredAt.gte).toBeInstanceOf(Date);
    });

    it('builds a closed range when both date bounds are given', async () => {
        await JournalRepository.list(asTx(db), ctx, {
            occurredFrom: '2026-03-01',
            occurredTo: '2026-03-31',
        });

        const { occurredAt } = whereOf(db.logEntry.findMany);
        expect(Object.keys(occurredAt).sort()).toEqual(['gte', 'lte']);
    });

    it('omits the date filter entirely when neither bound is given', async () => {
        // Break: an always-present empty `occurredAt: {}` would match
        // nothing on some Prisma versions.
        await JournalRepository.list(asTx(db), ctx, { type: ['INPUT_APPLICATION'] });

        expect(whereOf(db.logEntry.findMany)).not.toHaveProperty('occurredAt');
    });

    it('searches title and notes case-insensitively', async () => {
        await JournalRepository.list(asTx(db), ctx, { q: 'pšenica' });

        expect(whereOf(db.logEntry.findMany).OR).toEqual([
            { title: { contains: 'pšenica', mode: 'insensitive' } },
            { notes: { contains: 'pšenica', mode: 'insensitive' } },
        ]);
    });

    it('matches a crop through the operation line OR the linked blocks', async () => {
        // TWO paths since the journal went manual-only (#1560). Path 1 reaches
        // only task-written entries, which just the `includeTaskWritten`
        // opt-in sees — it is not dead, `satellite-briefing` filters by crop
        // over exactly those. Path 2 is how a MANUAL entry matches at all:
        // a live parcel of a linked block grows the crop.
        //
        // Asserted as the whole clause rather than "contains path 2", so
        // dropping path 1 as apparently-dead code fails here.
        await JournalRepository.list(asTx(db), ctx, { crop: ['wheat', 'maize', 'barley'] });

        const crops = { in: ['wheat', 'maize', 'barley'] };
        expect(whereOf(db.logEntry.findMany).AND).toEqual([
            {
                OR: [
                    { operationParcel: { is: { parcel: { is: { cropType: crops } } } } },
                    {
                        locations: {
                            some: {
                                location: {
                                    is: {
                                        parcels: {
                                            some: { cropType: crops, deletedAt: null },
                                        },
                                    },
                                },
                            },
                        },
                    },
                ],
            },
        ]);
    });

    it('requires the matching parcel to be LIVE', async () => {
        // The owner's word was "a live parcel of X". A soft-deleted parcel
        // keeps its last `cropType`, so without this a block matches a crop it
        // stopped growing — and the filter looks right while answering with
        // history.
        await JournalRepository.list(asTx(db), ctx, { crop: ['wheat'] });

        const clause = JSON.stringify(whereOf(db.logEntry.findMany).AND);
        expect(clause).toContain('"deletedAt":null');
    });

    it('compares cropType RAW, not normalised', async () => {
        // `Parcel.cropType` holds the picker's capitalised values and the phone
        // sends every stored spelling under one label (`Wheat,wheat`). A
        // lower-casing implementation would match neither, and would look
        // correct.
        await JournalRepository.list(asTx(db), ctx, { crop: ['Wheat', 'Canola'] });

        const clause = JSON.stringify(whereOf(db.logEntry.findMany).AND);
        expect(clause).toContain('"Wheat"');
        expect(clause).toContain('"Canola"');
        expect(clause).not.toContain('"wheat"');
    });

    it('adds no crop filter when the value is only separators', async () => {
        // Break: emitting `cropType: { in: [] }` matches nothing, so a
        // stray comma would blank the entire journal.
        await JournalRepository.list(asTx(db), ctx, { crop: [] });

        expect(whereOf(db.logEntry.findMany)).not.toHaveProperty('operationParcel');
    });

    it('filters by location through the join table OR the operation line', async () => {
        // Two paths reach one block, and only the join table was matched.
        // The INPUT_APPLICATION entry the spray flow writes passes
        // `operationParcelId` and NO `locationIds`, so every automatic spray
        // record was invisible to `?locationId=` — a farmer filtering their
        // ДНЕВНИК by block saw the hand-linked entries only, with nothing to
        // say the rest existed.
        await JournalRepository.list(asTx(db), ctx, { locationId: 'loc-1' });

        expect(whereOf(db.logEntry.findMany).AND).toEqual([
            {
                OR: [
                    { locations: { some: { locationId: 'loc-1' } } },
                    { operationParcel: { is: { parcel: { is: { locationId: 'loc-1' } } } } },
                ],
            },
        ]);
    });

    it('does NOT clobber the free-text search when both are given', async () => {
        // Why the clause is `AND` and not `OR`. `where.OR` is already taken by
        // `q`, so assigning `OR` here would silently discard the search and
        // return every entry in the block — a filter that widens when you add
        // a term to it.
        await JournalRepository.list(asTx(db), ctx, { locationId: 'loc-1', q: 'пшеница' });

        const where = whereOf(db.logEntry.findMany);
        expect(where.OR).toEqual([
            { title: { contains: 'пшеница', mode: 'insensitive' } },
            { notes: { contains: 'пшеница', mode: 'insensitive' } },
        ]);
        expect(where.AND).toHaveLength(1);
    });

    it('keeps the crop filter intact alongside a location filter', async () => {
        // Both now reach through `operationParcel`, so the risk is one
        // overwriting the other: crop assigns `where.operationParcel` while
        // location nests its own copy inside `AND[0].OR[1]`. Prisma ANDs the
        // two, which is the intended "this crop, in this block".
        await JournalRepository.list(asTx(db), ctx, { locationId: 'loc-1', crop: ['wheat'] });

        // BOTH clauses append now rather than one assigning. Before the
        // appending helper, whichever filter ran second silently dropped the
        // first — a filter that WIDENS when combined with another.
        const where = whereOf(db.logEntry.findMany);
        expect(where.AND).toHaveLength(2);
        expect(JSON.stringify(where.AND)).toContain('cropType');
        expect(JSON.stringify(where.AND)).toContain('locationId');
    });

    it('a paginated read keeps the location clause alongside the cursor', async () => {
        // `listPaginated` also writes `where.AND` — for its cursor predicate —
        // and it appends rather than assigns. If it ever assigned, page two of
        // a block-filtered journal would silently become page two of the WHOLE
        // journal: more rows, no error, and the filter apparently working on
        // page one.
        await JournalRepository.listPaginated(asTx(db), ctx, {
            limit: 10,
            cursor: encodeDiaryCursor({ occurredAt: '2026-05-01T00:00:00.000Z', treatmentGroupId: 'g-1' }),
            filters: { locationId: 'loc-1' },
        });

        const and = whereOf(db.logEntry.findMany).AND as unknown[];
        expect(and).toHaveLength(2);
        // The location clause survives, and the cursor rode alongside it.
        expect(and[0]).toEqual({
            OR: [
                { locations: { some: { locationId: 'loc-1' } } },
                { operationParcel: { is: { parcel: { is: { locationId: 'loc-1' } } } } },
            ],
        });
    });

    it('excludes task-written entries by DEFAULT', async () => {
        // Owner ruling 2026-10-10 unchanged: «journal should be entered
        // manually only». What changed (#1740) is the TEST, because
        // `operationParcelId` stopped being sufficient: the two-step treatment
        // record is typed by a person and ALSO writes operation lines, since
        // those lines are what the BABH diary PDF reads.
        //
        // Stated as a negation of the thing being HIDDEN — a task-written row
        // is exactly "has an operation line and was not recorded in the
        // diary" — rather than enumerating the two ways a row is manual.
        await JournalRepository.list(asTx(db), ctx, {});

        expect(whereOf(db.logEntry.findMany).NOT).toEqual(
            { operationParcelId: { not: null }, recordedInDiary: false },
        );
    });

    it('reduces to the old behaviour for every pre-existing row', async () => {
        // The deploy-safety argument, asserted rather than claimed.
        // `recordedInDiary` is NOT NULL DEFAULT false, so for every row that
        // existed before the migration the second term is false and the
        // negated pair collapses to `operationParcelId IS NOT NULL` — the
        // exact 2026-10-10 rule. Nothing changes visibility until a writer
        // sets the flag.
        //
        // Asserted on the CLAUSE because that is what is checkable here: the
        // pair names `recordedInDiary: false`, so a row with the default is
        // inside the negation and a row with the flag is outside it.
        await JournalRepository.list(asTx(db), ctx, {});

        const not = whereOf(db.logEntry.findMany).NOT;
        expect(not).toHaveProperty('recordedInDiary', false);
        expect(not).toHaveProperty('operationParcelId', { not: null });
    });

    it('omits the rule entirely when a caller opts in', async () => {
        // `satellite-briefing` is the one caller that does — a briefing blind
        // to spraying is less useful rather than tidier. Asserted as ABSENT,
        // not as `{ not: null }`: the opt-in must widen to everything, not
        // invert into task-written-only.
        await JournalRepository.list(asTx(db), ctx, { includeTaskWritten: true });

        expect(whereOf(db.logEntry.findMany)).not.toHaveProperty('NOT');
    });

    it('a FALSE opt-in still excludes — only `true` widens', async () => {
        // `!== true` rather than a falsy check, so an explicit `false` and an
        // absent flag behave identically. A truthiness test would also widen
        // for any non-boolean a route might coerce.
        await JournalRepository.list(asTx(db), ctx, { includeTaskWritten: false });

        expect(whereOf(db.logEntry.findMany).NOT).toEqual(
            { operationParcelId: { not: null }, recordedInDiary: false },
        );
    });

    it('the rule coexists with the other filters rather than replacing them', async () => {
        // THE COLLISION GUARD, and it earned its keep on #1740. The first
        // version of that change wrote the rule as `where.OR = [...]`, which
        // is assigned by the `q` free-text search a few lines further down —
        // so a search would have silently discarded the rule and WIDENED the
        // result, un-hiding every task-written entry in the farm. This case
        // is what caught it.
        //
        // Three keys, three owners, asserted together on purpose: `NOT` is
        // the manual-only rule, `AND` is the location clause, `OR` is the
        // search. Any one of them stealing another's key fails here.
        await JournalRepository.list(asTx(db), ctx, { locationId: 'loc-1', q: 'пшеница' });

        const where = whereOf(db.logEntry.findMany);
        expect(where.NOT).toEqual(
            { operationParcelId: { not: null }, recordedInDiary: false },
        );
        expect(where.AND).toHaveLength(1);
        expect(where.OR).toHaveLength(2);
        expect(where.tenantId).toBe('tenant-1');
        expect(where.deletedAt).toBeNull();
    });

    it('applies to the paginated read too, not just the flat one', async () => {
        // The web journal page uses `listPaginated`. A rule on `list` alone
        // would leave the page showing task-written entries while the API did
        // not — two surfaces disagreeing about what the journal contains.
        await JournalRepository.listPaginated(asTx(db), ctx, { limit: 10 });

        expect(whereOf(db.logEntry.findMany).NOT).toEqual(
            { operationParcelId: { not: null }, recordedInDiary: false },
        );
    });

    it('adds no location clause at all when the filter is absent', async () => {
        // The cleared-facet direction. An `AND: [{ OR: [...] }]` emitted with
        // an undefined id would match nothing and blank the journal.
        await JournalRepository.list(asTx(db), ctx, {});

        expect(whereOf(db.logEntry.findMany)).not.toHaveProperty('AND');
    });

    it('filters by crop plan through plantings', async () => {
        await JournalRepository.list(asTx(db), ctx, { cropPlanId: 'plan-1' });

        expect(whereOf(db.logEntry.findMany).plantings).toEqual({
            some: { planting: { is: { cropPlanId: 'plan-1' } } },
        });
    });
});

describe('JournalRepository — equipment picker', () => {
    it('lists active equipment newest-first, bounded by default', async () => {
        // Break: an unbounded picker query on a tenant with thousands
        // of machines.
        await JournalRepository.listEquipment(asTx(db), ctx);

        const arg = argOf(db.asset.findMany);
        expect(arg.where).toEqual({
            tenantId: 'tenant-1',
            type: { in: MACHINE_ASSET_TYPE_LIST },
            status: { not: 'RETIRED' },
            deletedAt: null,
        });
        expect(arg.take).toBe(200);
        expect(arg.orderBy).toEqual([{ createdAt: 'desc' }]);
    });

    it('honours an explicit take', async () => {
        await JournalRepository.listEquipment(asTx(db), ctx, 10);

        expect(argOf(db.asset.findMany).take).toBe(10);
    });
});

describe('JournalRepository — file links', () => {
    it('stamps the tenant and null-coerces a missing caption on attach', async () => {
        // Break: writing `undefined` for caption, which Prisma rejects
        // on a nullable column in strict mode.
        await JournalRepository.attachFile(asTx(db), ctx, 'e-1', 'f-1');

        expect(argOf(db.logEntryFile.create).data).toEqual({
            tenantId: 'tenant-1',
            logEntryId: 'e-1',
            fileRecordId: 'f-1',
            caption: null,
        });
    });

    it('scopes a file-link lookup to the tenant', async () => {
        // Break: an unscoped lookup would report another tenant's link
        // as already existing, so the idempotent-upload path would
        // return a foreign file.
        await JournalRepository.findFileLink(asTx(db), ctx, 'e-1', 'f-1');

        expect(whereOf(db.logEntryFile.findFirst)).toEqual({
            logEntryId: 'e-1',
            fileRecordId: 'f-1',
            tenantId: 'tenant-1',
        });
    });

    it('scopes the existence probe to the tenant and selects only the id', async () => {
        // Break: an unscoped probe reports another tenant's link as
        // existing, so an upload would be skipped as a duplicate.
        await JournalRepository.getFileLink(asTx(db), ctx, 'e-1', 'f-1');

        const arg = argOf(db.logEntryFile.findFirst);
        expect(arg.where).toEqual({
            logEntryId: 'e-1',
            fileRecordId: 'f-1',
            tenantId: 'tenant-1',
        });
        expect(arg.select).toEqual({ id: true });
    });

    it('scopes a detach to the tenant', async () => {
        // Break: an unscoped deleteMany removes matching links from
        // EVERY tenant, not just the caller's.
        const result = await JournalRepository.detachFile(asTx(db), ctx, 'e-1', 'f-1');

        expect(whereOf(db.logEntryFile.deleteMany)).toEqual({
            logEntryId: 'e-1',
            fileRecordId: 'f-1',
            tenantId: 'tenant-1',
        });
        expect(result).toBe(true);
    });
});

describe('JournalRepository — createLogEntry', () => {
    const dataOf = () => argOf(db.logEntry.create).data;

    it('stamps tenant and author, and defaults status, timestamp and notes', async () => {
        // Break: a different default status would land every offline
        // entry in the wrong workflow state.
        const before = Date.now();
        await JournalRepository.createLogEntry(asTx(db), ctx, {
            type: 'SPRAY',
            title: 'Spray block A',
        } as never);

        const data = dataOf();
        expect(data.tenantId).toBe('tenant-1');
        expect(data.createdByUserId).toBe('user-1');
        expect(data.status).toBe('DONE');
        expect(data.notes).toBeNull();
        expect(data.clientMutationId).toBeNull();
        expect((data.occurredAt as Date).getTime()).toBeGreaterThanOrEqual(before);
    });

    it('omits cost amount when absent but still writes a null currency', async () => {
        // The two are handled asymmetrically on purpose: costAmount is
        // spread conditionally (`!= null`), costCurrency is always
        // written (`?? null`). Break: writing `costAmount: null` on a
        // Decimal column, or dropping the currency key entirely.
        await JournalRepository.createLogEntry(asTx(db), ctx, {
            type: 'SPRAY',
            title: 'x',
        } as never);

        const data = dataOf();
        expect(data).not.toHaveProperty('costAmount');
        expect(data.costCurrency).toBeNull();
    });

    it('adds no child collections when none are supplied', async () => {
        // Break: emitting `create: []` for an untouched relation.
        await JournalRepository.createLogEntry(asTx(db), ctx, {
            type: 'SPRAY',
            title: 'x',
        } as never);

        const data = dataOf();
        expect(data).not.toHaveProperty('quantities');
        expect(data).not.toHaveProperty('locations');
        expect(data).not.toHaveProperty('equipment');
        expect(data).not.toHaveProperty('plantings');
    });

    it('treats an empty child array the same as an absent one', async () => {
        // Break: dropping the `.length` half of the guard emits an
        // empty nested create for every free-hand entry.
        await JournalRepository.createLogEntry(asTx(db), ctx, {
            type: 'SPRAY',
            title: 'x',
            locationIds: [],
            quantities: [],
        } as never);

        const data = dataOf();
        expect(data).not.toHaveProperty('locations');
        expect(data).not.toHaveProperty('quantities');
    });

    it('links the blocks and machines without a tenantId', async () => {
        // Prisma takes it from the entry through the composite relation and
        // refuses the whole write when it is passed. This used to assert the
        // opposite, and no entry with a block or a machine could be saved;
        // tests/integration/journal-block-and-machine.test.ts runs the write.
        await JournalRepository.createLogEntry(asTx(db), ctx, {
            type: 'SPRAY',
            title: 'x',
            locationIds: ['loc-1'],
            equipmentIds: ['eq-1'],
        } as never);

        const data = dataOf();
        expect(data.locations.create).toEqual([
            { locationId: 'loc-1' },
        ]);
        expect(data.equipment.create).toEqual([
            { assetId: 'eq-1' },
        ]);
    });

    it('does NOT pass tenantId on the quantity and planting joins', async () => {
        // The same rule as the two above: Prisma answers "Unknown argument
        // tenantId", at runtime and not at compile time.
        await JournalRepository.createLogEntry(asTx(db), ctx, {
            type: 'SPRAY',
            title: 'x',
            quantities: [{ measure: 'VOLUME', value: 10, unitId: 'u-1' }],
            plantingLinks: [{ plantingId: 'pl-1', stage: 'V6' }],
        } as never);

        const data = dataOf();
        expect(data.quantities.create[0]).not.toHaveProperty('tenantId');
        expect(data.quantities.create[0]).toEqual({
            measure: 'VOLUME',
            value: 10,
            unitId: 'u-1',
            label: null,
        });
        expect(data.plantings.create[0]).not.toHaveProperty('tenantId');
        expect(data.plantings.create[0]).toEqual({
            plantingId: 'pl-1',
            stage: 'V6',
        });
    });
});

describe('JournalRepository — updateLogEntry', () => {
    const dataOf = () => argOf(db.logEntry.update).data;

    it('sends only the scalars the caller supplied', async () => {
        // Break: assigning every field unconditionally would blank the
        // columns the caller never mentioned.
        await JournalRepository.updateLogEntry(asTx(db), ctx, 'e-1', {
            title: 'Renamed',
        } as never);

        expect(dataOf()).toEqual({ title: 'Renamed' });
    });

    it('honours an explicit null as "clear this column"', async () => {
        // Break: an `if (input.notes)` truthy check instead of
        // `!== undefined` would make it impossible to clear notes.
        await JournalRepository.updateLogEntry(asTx(db), ctx, 'e-1', {
            notes: null,
            operationParcelId: null,
        } as never);

        expect(dataOf()).toEqual({ notes: null, operationParcelId: null });
    });

    it('leaves child collections untouched when the caller omits them', async () => {
        // Break: an unconditional replace would silently wipe an
        // entry's quantities on a title-only edit.
        await JournalRepository.updateLogEntry(asTx(db), ctx, 'e-1', {
            title: 'Renamed',
        } as never);

        const data = dataOf();
        expect(data).not.toHaveProperty('quantities');
        expect(data).not.toHaveProperty('locations');
        expect(data).not.toHaveProperty('equipment');
    });

    it('full-replaces a supplied collection rather than appending', async () => {
        // Break: dropping `deleteMany: {}` turns every edit into an
        // append, duplicating rows on each save.
        await JournalRepository.updateLogEntry(asTx(db), ctx, 'e-1', {
            locationIds: ['loc-2'],
        } as never);

        expect(dataOf().locations).toEqual({
            deleteMany: {},
            create: [{ locationId: 'loc-2' }],
        });
    });

    it('full-replaces the equipment join', async () => {
        // The equipment arm is a separate branch from the locations one
        // above; covering only one leaves the other free to drift.
        await JournalRepository.updateLogEntry(asTx(db), ctx, 'e-1', {
            equipmentIds: ['eq-9'],
        } as never);

        expect(dataOf().equipment).toEqual({
            deleteMany: {},
            create: [{ assetId: 'eq-9' }],
        });
    });

    it('clears a collection when handed an empty array', async () => {
        // Break: treating [] as "no change" removes the only way to
        // detach every location from an entry.
        await JournalRepository.updateLogEntry(asTx(db), ctx, 'e-1', {
            locationIds: [],
        } as never);

        expect(dataOf().locations).toEqual({ deleteMany: {}, create: [] });
    });

    it('passes no tenantId on replace either', async () => {
        // Break: same rejected-argument failure as on create, but on
        // the edit path.
        await JournalRepository.updateLogEntry(asTx(db), ctx, 'e-1', {
            quantities: [{ measure: 'MASS', value: 5, unitId: 'u-2', label: 'seed' }],
        } as never);

        expect(dataOf().quantities.create[0]).not.toHaveProperty('tenantId');
        expect(dataOf().quantities.create[0].label).toBe('seed');
    });
});

describe('JournalRepository — cursor pagination', () => {
    // `occurredAt` and `treatmentGroupId` are what the folded list orders and
    // cursors on (#1740), so a row without them cannot stand in for one.
    const row = (i: number) => ({
        id: `e-${i}`,
        createdAt: new Date(Date.UTC(2026, 0, i + 1)),
        occurredAt: new Date(Date.UTC(2026, 0, i + 1)),
        treatmentGroupId: `g-${i}`,
    });

    it('over-fetches by one and trims, reporting the next page', async () => {
        // Break: fetching exactly `limit` makes hasNextPage always
        // false, so the journal stops paging one page early.
        db.logEntry.findMany.mockResolvedValue([row(1), row(2), row(3)]);

        const result = await JournalRepository.listPaginated(asTx(db), ctx, { limit: 2 });

        expect(argOf(db.logEntry.findMany).take).toBe(3);
        expect(result.items).toHaveLength(2);
        expect(result.pageInfo.hasNextPage).toBe(true);
        expect(result.pageInfo.nextCursor).toBeDefined();
    });

    it('clamps an oversized limit and defaults a missing one', async () => {
        // Break: honouring `limit=100000` lets one request pull a
        // tenant's entire journal.
        await JournalRepository.listPaginated(asTx(db), ctx, { limit: 10_000 });
        expect(argOf(db.logEntry.findMany).take).toBe(MAX_LIMIT + 1);

        db = makeDb();
        await JournalRepository.listPaginated(asTx(db), ctx, {});
        expect(argOf(db.logEntry.findMany).take).toBe(DEFAULT_LIMIT + 1);
    });

    it('keeps the soft-delete and tenant filters alongside the cursor', async () => {
        // Break: replacing `where` with the cursor predicate would page
        // across tenants AND resurface deleted entries.
        const cursor = encodeDiaryCursor({
            occurredAt: new Date(Date.UTC(2026, 0, 5)).toISOString(),
            treatmentGroupId: 'g-5',
        });

        await JournalRepository.listPaginated(asTx(db), ctx, { cursor });

        const where = whereOf(db.logEntry.findMany);
        expect(where.tenantId).toBe('tenant-1');
        expect(where.deletedAt).toBeNull();
        expect(where.AND).toHaveLength(1);
    });

    it('ignores an unparseable cursor rather than failing the query', async () => {
        // Break: a tampered or stale cursor turning a bookmarked page
        // into a 500.
        await JournalRepository.listPaginated(asTx(db), ctx, { cursor: 'not-a-cursor' });

        expect(whereOf(db.logEntry.findMany)).not.toHaveProperty('AND');
    });

    it('reads one record by any of its entries, under the handle they share', async () => {
        // Break: matching on the entry's own id misses the treatment whose
        // fold shows another of its entries.
        db.logEntry.findFirst.mockResolvedValue({ treatmentGroupId: 'g-7' });

        await JournalRepository.listPaginated(asTx(db), ctx, { filters: { entryId: 'e-9' } });

        expect(argOf(db.logEntry.findFirst).where).toEqual({ id: 'e-9', tenantId: 'tenant-1', deletedAt: null });
        const where = whereOf(db.logEntry.findMany);
        expect(where.AND).toEqual([{ treatmentGroupId: 'g-7' }]);
        expect(where.tenantId).toBe('tenant-1');
    });

    it('answers an empty page for a record that is gone, never the whole diary', async () => {
        db.logEntry.findFirst.mockResolvedValue(null);

        const result = await JournalRepository.listPaginated(asTx(db), ctx, { filters: { entryId: 'e-9' } });

        expect(result.items).toEqual([]);
        expect(db.logEntry.findMany).not.toHaveBeenCalled();
    });
});

describe('JournalRepository — offline replay idempotency', () => {
    it('looks a replayed mutation up within the tenant', async () => {
        // Break: an unscoped clientMutationId lookup could match
        // another tenant's entry and return it as "already created",
        // so the offline outbox would silently drop a real entry.
        await JournalRepository.findByClientMutationId(asTx(db), ctx, 'cmid-1');

        expect(whereOf(db.logEntry.findFirst)).toEqual({
            tenantId: 'tenant-1',
            clientMutationId: 'cmid-1',
        });
    });
});
