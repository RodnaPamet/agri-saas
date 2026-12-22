/**
 * «Разписка» and «Ведомост» (#3636; owner, 2026-12-22): what they say, that
 * money and produce are never added together, and that the real PDFs build in
 * the embedded Cyrillic font over more than one page. Synthetic names only.
 */
import { rentReceiptLines, generateRentReceiptPdf } from '@/app-layer/reports/pdf/rent-receipt';
import { generateRentStatementPdf, rentStatementNotes, rentStatementRows } from '@/app-layer/reports/pdf/rent-statement';
import type { OwnerRentRoll } from '@/app-layer/usecases/land-rent';
import type { RentPayout } from '@/app-layer/usecases/rent-payouts';

// Intl puts a no-break space between thousands.
const plain = (s: string) => s.replace(/[  ]/g, ' ');

const PAYER = { name: 'Синт Стопанство', eik: '000000000' };
const payout = (over: Partial<RentPayout> = {}): RentPayout => ({
    id: 'p1', ownerId: 'o1', seasonYear: 2026, number: 7, amountEur: 100, amountKg: 0, convertedKg: 0, convertedEur: 0,
    pricePerTonneEur: null, method: 'CASH', cadastralIds: ['99871.1.1', '99871.1.2'], paidAt: '2026-10-01T00:00:00.000Z',
    receivedBy: null, note: null, ...over,
}) as RentPayout;
const lines = (over: Partial<RentPayout> = {}) =>
    new Map(rentReceiptLines({ payout: payout(over), ownerName: 'Синт Иванов', payer: PAYER }).map(([k, v]) => [k, plain(v)]));

const person = (over: Record<string, unknown>) => ({
    ownerId: 'o', fullName: 'Синт', deceased: false, lines: [], areaDca: 5,
    rentEur: 0, rentKg: 0, rentKgInEur: null, paidEur: 0, paidKg: 0, dueEur: 0, dueKg: 0, ...over,
});
const roll = (over: Record<string, unknown> = {}) => ({
    seasonYear: 2026,
    producePricePerTonneEur: 300,
    owners: [
        person({ fullName: 'Синт Иванов', areaDca: 10, rentEur: 150, rentKg: 200, paidEur: 30, dueEur: 120, dueKg: 200 }),
        person({ fullName: 'Синт Платен', rentEur: 50, paidEur: 80, dueEur: -30 }),
        person({ fullName: 'Синт Георгиев', deceased: true, rentKg: 200, dueKg: 200 }),
    ],
    totals: { areaDca: 20, rentEur: 200, rentKg: 400, rentKgInEur: 120, paidEur: 110, paidKg: 0, dueEur: 90, dueKg: 400 },
    unresolved: [],
    options: { leases: [{ id: 'l1', lessorName: 'Синт ЕООД' }], localities: [], landCategories: [] },
    truncated: false,
    leaseCap: 2000,
    ...over,
}) as unknown as OwnerRentRoll;

const pages = async (doc: PDFKit.PDFDocument): Promise<number> => {
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    const done = new Promise((resolve) => doc.on('end', resolve));
    doc.end();
    await done;
    const pdf = Buffer.concat(chunks).toString('latin1');
    expect(pdf.startsWith('%PDF')).toBe(true);
    return (pdf.match(/\/Type \/Page\b(?!s)/g) ?? []).length;
};

describe('«Разписка»', () => {
    it('says who paid whom, for which season and parcels, how much and when', () => {
        const l = lines();
        expect(l.get('Платец')).toBe('Синт Стопанство, ЕИК 000000000');
        expect(l.get('Получател')).toBe('Синт Иванов');
        expect(l.get('Основание')).toBe('Рента за 2026 г.');
        expect(l.get('Парцели')).toBe('99871.1.1, 99871.1.2');
        expect(l.get('Всичко в пари')).toBe('100,00 €, в брой');
        expect(l.get('Дата')).toBe('01.10.2026 г.');
        // Nothing about produce, or about somebody else, when there was none.
        expect(l.has('Рента в натура')).toBe(false);
        expect(l.has('Вместо собственика')).toBe(false);
    });

    it('names the person who took it, and the owner they took it for', () => {
        const l = lines({ receivedBy: 'Синт Пълномощник' });
        expect(l.get('Получател')).toBe('Синт Пълномощник');
        expect(l.get('Вместо собственика')).toBe('Синт Иванов');
    });

    it('shows the price produce was paid at, and adds only money to money', () => {
        const l = lines({ amountKg: 50.5, convertedKg: 100, convertedEur: 30, pricePerTonneEur: 300, method: 'BANK' });
        expect(l.get('Рента в натура')).toBe('50,5 кг');
        expect(l.get('Вместо натура')).toBe('30,00 € за 100 кг по 300,00 €/т');
        expect(l.get('Всичко в пари')).toBe('130,00 €, по банков път');
    });

    it('states no sum of money when only produce was handed over', () => {
        const l = lines({ amountEur: 0, amountKg: 50, method: null });
        expect(l.get('Рента в натура')).toBe('50 кг');
        expect(l.has('Всичко в пари')).toBe(false);
    });

    it('fits half a sheet, and a very long list of parcels moves on to the next', async () => {
        const receipt = (over: Partial<RentPayout>) => generateRentReceiptPdf({ payout: payout(over), ownerName: 'Синт Иванов', payer: PAYER });
        expect(await pages(receipt({ receivedBy: 'Синт Пълномощник', note: 'бележка', amountKg: 5, convertedKg: 1, convertedEur: 1, pricePerTonneEur: 300 }))).toBe(1);
        expect(await pages(receipt({ cadastralIds: Array.from({ length: 200 }, (_, i) => `99871.1.${i + 1}`) }))).toBeGreaterThan(1);
    });
});

describe('«Ведомост»', () => {
    it('has a numbered row per person, with room to sign', () => {
        const { rows } = rentStatementRows(roll());
        expect(rows).toHaveLength(3);
        expect(rows[0].map(plain)).toEqual([
            '1', 'Синт Иванов', '10,000', '150,00 €\n200 кг', '30,00 €', '120,00 €\n200 кг\n(60,00 €)', '',
        ]);
        expect(rows[2][1]).toBe('Синт Георгиев (починал собственик)');
    });

    it('hands nothing to somebody overpaid, and does not take it off the total', () => {
        const { rows, total } = rentStatementRows(roll());
        expect(rows[1][5]).toBe('—');
        expect(plain(total[5])).toBe('120,00 €\n400 кг\n(120,00 €)');
    });

    it('gives produce no value in money without the season\'s price', () => {
        const { rows } = rentStatementRows(roll({ producePricePerTonneEur: null }));
        expect(plain(rows[2][5])).toBe('200 кг');
        expect(rentStatementNotes(roll({ producePricePerTonneEur: null }), { seasonYear: 2026 })).toEqual([]);
    });

    it('says what it was narrowed to and what it is missing', () => {
        const notes = rentStatementNotes(roll({ unresolved: [{ reason: 'NO_AREA' }], truncated: true }), { seasonYear: 2026, leaseId: 'l1', locality: 'СИНТ-А' });
        expect(notes[0]).toBe('Само за: договор с Синт ЕООД; местност СИНТ-А.');
        expect(notes.join(' ')).toContain('Ведомостта не е пълна');
        expect(notes.join(' ')).toContain('2000');
    });

    it('says so when the contract it was narrowed to is not among the season\'s', () => {
        const notes = rentStatementNotes(roll(), { seasonYear: 2026, leaseId: 'gone' });
        expect(notes[0]).toBe('Само за: договор, който не е от сезон 2026.');
    });

    it('runs over pages', async () => {
        const many = roll({ owners: Array.from({ length: 60 }, (_, i) => person({ fullName: `Синт ${i}`, rentEur: 10, dueEur: 10 })) });
        const make = (r: OwnerRentRoll) => generateRentStatementPdf({ roll: r, payer: PAYER, filters: { seasonYear: 2026 } });
        expect(await pages(make(roll()))).toBe(1);
        expect(await pages(make(many))).toBeGreaterThan(1);
    });
});
