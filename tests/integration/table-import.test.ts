/**
 * A farmer's table read and saved (#3899), against a real database: the rows
 * go through the stock ledger, the cost register and the fields themselves,
 * and a second sending must add nothing.
 */
import { PrismaClient, Role, MembershipStatus } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { randomUUID } from 'crypto';
import { DB_URL, DB_AVAILABLE } from './db-helper';
import { hashForLookup } from '@/lib/security/encryption';
import { looksLikeEgn } from '@/lib/bg-identifiers';
import { makeRequestContext } from '../helpers/make-context';
import { SaveTableRowsSchema, type TableChoices } from '@/app-layer/schemas/table.schemas';
import { readTable, type TableRead } from '@/app-layer/usecases/table-read';
import { saveTableRows } from '@/app-layer/usecases/table-save';

const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: DB_URL }) });
const describeFn = DB_AVAILABLE ? describe : describe.skip;

const TAG = `tbl-${randomUUID().slice(0, 8)}`;
const TENANT_ID = `t-${TAG}`;
let userId = '';
let locationId = '';

const ctx = (role: Role = Role.OWNER) => makeRequestContext(role, { userId, tenantId: TENANT_ID, tenantSlug: TAG });
const read = (rows: string[], choices: TableChoices = {}) => readTable(ctx(), Buffer.from(rows.join('\n')), choices);
/** As it travels: through JSON and the route's own schema. */
const save = (table: TableRead) =>
    saveTableRows(
        ctx(),
        SaveTableRowsSchema.parse(JSON.parse(JSON.stringify({ kind: table.kind, rows: table.rows.flatMap((row) => row.save ?? []) }))),
    );
const results = async (table: TableRead) => (await save(table)).rows.map(({ result, code }) => code ?? result);

describeFn('a table', () => {
    beforeAll(async () => {
        await prisma.$connect();
        await prisma.tenant.create({ data: { id: TENANT_ID, name: TENANT_ID, slug: TAG } });
        const email = `${TAG}@example.test`;
        userId = (await prisma.user.create({ data: { email, emailHash: hashForLookup(email) } })).id;
        await prisma.tenantMembership.create({
            data: { tenantId: TENANT_ID, userId, role: Role.OWNER, status: MembershipStatus.ACTIVE },
        });
        const units: Record<string, string> = {};
        for (const [key, name, measure] of [['kg', 'Kilogram', 'WEIGHT'], ['t', 'Tonne', 'WEIGHT'], ['l', 'Litre', 'VOLUME']] as const) {
            units[key] = (await prisma.unit.upsert({ where: { key }, update: {}, create: { key, symbol: key, name, measure } })).id;
        }
        await prisma.item.create({
            data: { tenantId: TENANT_ID, name: 'Амониева селитра', category: 'FERTILIZER', defaultUnitId: units.kg },
        });
        locationId = (await prisma.location.create({ data: { tenantId: TENANT_ID, name: 'Блок' } })).id;
        for (const name of ['Нива 1', 'Нива 2', 'Близнак', 'Близнак']) {
            await prisma.parcel.create({ data: { tenantId: TENANT_ID, locationId, name } });
        }
    });

    afterAll(async () => {
        await prisma.$disconnect();
    });

    describe('of stock', () => {
        const TABLE = [
            'Продукт;Количество;Мярка;Цена;Дата',
            'амониева  селитра;1,5;т;400;04.05.2026',
            'Нафта пробна;200;л;1,20;04.05.2026',
            'Нафта пробна;100;л;1,30;05.05.2026',
            'Общо;301,5;;;',
        ];

        it('asks for the category of what the farm has not had, and then saves each row once', async () => {
            const first = await read(TABLE);
            expect(first).toMatchObject({ kind: 'stock', missing: [], asks: ['CATEGORY'], leftOut: { totalRows: 1 } });
            expect(first.rows.map((row) => row.problems)).toEqual([[], ['PRODUCT_CATEGORY_MISSING'], ['PRODUCT_CATEGORY_MISSING']]);

            const table = await read(TABLE, { category: 'FUEL' });
            expect(table.rows.map((row) => row.hint)).toEqual([null, 'NEW_PRODUCT', 'NEW_PRODUCT']);
            expect(await results(table)).toEqual(['saved', 'saved', 'saved']);

            const nitrate = await prisma.item.findFirstOrThrow({ where: { tenantId: TENANT_ID, name: 'Амониева селитра' }, include: { lots: true } });
            // 1.5 t at 400 €/t, in the kilograms it is kept in.
            expect(nitrate.lots.map((lot) => [Number(lot.quantityOnHand), Number(lot.unitCostAmount)])).toEqual([[1500, 0.4]]);
            const fuel = await prisma.item.findMany({ where: { tenantId: TENANT_ID, name: 'Нафта пробна' }, include: { lots: true } });
            expect(fuel).toHaveLength(1);
            expect(fuel[0].lots).toHaveLength(2);

            // The answer was lost, and then the same file was read again the next day.
            expect(await results(table)).toEqual(['already', 'already', 'already']);
            const again = await read(TABLE, { category: 'FUEL' });
            expect(again.rows[1].hint).toBeNull();
        });

        it('a new product read before and after it was made is one delivery', async () => {
            const table = ['Продукт;Количество (кг);Категория', 'Семе пробно;50;Семена'];
            expect(await results(await read(table))).toEqual(['saved']);
            // Now the product is known, and the row names it by its id.
            expect(await results(await read(table))).toEqual(['already']);
        });

        it('says what is wrong beside the row, and offers nothing to save for it', async () => {
            const table = await read([
                'Продукт;Количество;Мярка;Ед. цена;Стойност',
                'Амониева селитра;10;л;;',
                'Амониева селитра;0;кг;;',
                'Амониева селитра;много;чувал;;',
                'Амониева селитра;10;кг;2;25',
                'Амониева селитра;10;кг;2 лв.;',
                ';10;кг;;',
            ]);
            expect(table.rows.map((row) => row.problems)).toEqual([
                ['UNIT_NOT_CONVERTIBLE'], ['QUANTITY_ZERO'], ['QUANTITY_UNREADABLE', 'UNIT_UNKNOWN'],
                ['PRICES_DISAGREE'], ['PRICE_NOT_IN_EURO'], ['PRODUCT_MISSING'],
            ]);
            expect(table.rows.every((row) => row.save === null)).toBe(true);
            expect(table.rows.map((row) => row.line)).toEqual([2, 3, 4, 5, 6, 7]);
        });

        it('one refused row costs itself', async () => {
            const table = await read(['Продукт;Количество;Мярка;Партида', 'Амониева селитра;1;кг;П-1', 'Амониева селитра;2;кг;П-1', 'Амониева селитра;3;кг;П-2']);
            expect(await results(table)).toEqual(['saved', 'LOT_CODE_ALREADY_EXISTS', 'saved']);
        });
    });

    describe('of expenses', () => {
        it('asks whether 05/06 is May or June, and saves the day that was said', async () => {
            const table = ['Дата;Сума;Вид;Доставчик', '05/06/2026;120,50;Торове;Пробен ЕООД'];
            const first = await read(table);
            expect(first).toMatchObject({ kind: 'costs', asks: ['DAY_ORDER'], dayOrder: null });
            expect(first.rows[0].problems).toEqual(['DAY_ORDER_UNCLEAR']);

            const said = await read(table, { dayOrder: 'DMY' });
            expect(said.asks).toEqual(['DAY_ORDER']);
            expect(await results(said)).toEqual(['saved']);
            const [entry] = await prisma.costEntry.findMany({ where: { tenantId: TENANT_ID } });
            expect([Number(entry.amount), entry.currency, entry.category, entry.incurredOn.toISOString().slice(0, 10)])
                .toEqual([120.5, 'EUR', 'FERTILIZER', '2026-06-05']);
            expect(await results(said)).toEqual(['already']);
            expect(await prisma.costEntry.count({ where: { tenantId: TENANT_ID } })).toBe(1);
        });

        it('points at one that is recorded already', async () => {
            const table = await read(['Дата;Сума;Вид', '05.06.2026;120,50;Друго', '05.06.2026;99;Друго']);
            expect(table.rows.map((row) => row.hint)).toEqual(['IN_COSTS', null]);
        });

        it('never shows, sends or saves an ЕГН', async () => {
            const egn = Array.from({ length: 10 }, (_, d) => `750101001${d}`).find(looksLikeEgn)!;
            const table = await read(['Дата;Сума;Вид;Описание;ЕГН', `07.06.2026;10;Рента;рента на ${egn};${egn}`, '08.06.2026;11;Рента;рента;', '08.06.2026;12;Рента;рента;']);
            expect(JSON.stringify(table)).not.toContain(egn);
            expect(table.leftOut).toMatchObject({ personalColumns: 1, personalCells: 1 });
            expect(table.rows[0].values.description).toBe('рента на');
        });
    });

    describe('of fields', () => {
        it('changes what is written and leaves what is empty', async () => {
            const table = await read(['Парцел;Култура;Землище;Местност', 'Нива 1;пшеница;Пробно;', 'нива 2;;Пробно;Ливадите', 'Близнак;ечемик;;', 'Нива 9;ечемик;;']);
            expect(table.kind).toBe('fields');
            expect(table.rows.map((row) => row.problems)).toEqual([[], [], ['FIELD_NOT_ONE'], ['FIELD_UNKNOWN']]);
            expect(await results(table)).toEqual(['saved', 'saved']);
            const fields = await prisma.parcel.findMany({ where: { tenantId: TENANT_ID, name: { startsWith: 'Нива' } }, orderBy: { name: 'asc' } });
            expect(fields.map((f) => [f.cropType, f.landDistrict, f.locality])).toEqual([
                ['Wheat', 'Пробно', null], [null, 'Пробно', 'Ливадите'],
            ]);

            const again = await read(['Парцел;Култура', 'Нива 1;Пшеница', 'Нива 1;ечемик']);
            expect(again.rows.map((row) => [row.hint, row.problems])).toEqual([['NOTHING_CHANGES', []], [null, ['FIELD_TWICE']]]);
            expect(again.rows.every((row) => row.save === null)).toBe(true);
        });
    });

    it('is for whoever may write', async () => {
        await expect(readTable(ctx(Role.READER), Buffer.from('Дата;Сума\n'), {})).rejects.toMatchObject({ status: 403 });
        await expect(saveTableRows(ctx(Role.READER), { kind: 'fields', rows: [] })).rejects.toMatchObject({ status: 403 });
    });
});
