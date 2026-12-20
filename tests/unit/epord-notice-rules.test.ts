/**
 * ЕПОРД's own rules for a beekeepers' notice (#3620), from БАБХ's
 * «Ръководство за потребителите» v1.0: 15 days to 72 hours ahead, whole
 * hours, at most 24 hours, one notice per ФБ.
 */
import { epordBlocks, epordTimeProblem, epordWindow, type EpordPiece } from '@/lib/regulatory/epord-notice';

const H = 3_600_000;
const NOW = new Date('2026-12-20T10:00:00Z');

describe('epordWindow', () => {
    it('is open from 15 days to 72 hours before the start', () => {
        expect(epordWindow(new Date(NOW.getTime() + 5 * 24 * H), NOW).state).toBe('open');
        expect(epordWindow(new Date(NOW.getTime() + 72 * H), NOW).state).toBe('open');
        expect(epordWindow(new Date(NOW.getTime() + 15 * 24 * H), NOW).state).toBe('open');
    });

    it('is too late inside 72 hours and too early beyond 15 days, with the window it opens and closes', () => {
        const late = epordWindow(new Date(NOW.getTime() + 71 * H), NOW);
        expect(late.state).toBe('tooLate');
        const startAt = new Date(NOW.getTime() + 20 * 24 * H);
        const early = epordWindow(startAt, NOW);
        expect(early.state).toBe('tooEarly');
        expect(early.opensAt.toISOString()).toBe(new Date(startAt.getTime() - 15 * 24 * H).toISOString());
        expect(early.closesAt.toISOString()).toBe(new Date(startAt.getTime() - 72 * H).toISOString());
    });
});

describe('epordTimeProblem', () => {
    const at = (iso: string) => new Date(iso);
    it('takes whole hours, an end after the start, at most 24 hours', () => {
        expect(epordTimeProblem(at('2026-12-25T05:00:00Z'), at('2026-12-25T10:00:00Z'))).toBeNull();
        expect(epordTimeProblem(at('2026-12-25T05:00:00Z'), at('2026-12-26T05:00:00Z'))).toBeNull();
        expect(epordTimeProblem(at('2026-12-25T05:30:00Z'), at('2026-12-25T10:00:00Z'))).toBe('notWholeHours');
        expect(epordTimeProblem(at('2026-12-25T10:00:00Z'), at('2026-12-25T10:00:00Z'))).toBe('endNotAfterStart');
        expect(epordTimeProblem(at('2026-12-25T05:00:00Z'), at('2026-12-26T06:00:00Z'))).toBe('tooLong');
    });
});

describe('epordBlocks', () => {
    const piece = (over: Partial<EpordPiece>): EpordPiece => ({
        blockId: '20898-149-1', parcelId: 'p1', parcelName: 'Нива 1', crop: 'Пшеница',
        areaM2: 50_000, parcelAreaM2: 100_000, ...over,
    });

    it('one card per ФБ: areas summed in decares, crops and parcels distinct', () => {
        const blocks = epordBlocks([
            piece({}),
            piece({ parcelId: 'p2', parcelName: 'Нива 2', crop: 'Ечемик', areaM2: 12_345 }),
            piece({ blockId: '20898-150-2', areaM2: 50_000 }),
        ]);
        expect(blocks).toEqual([
            { blockId: '20898-149-1', areaDka: 62.35, crops: ['Пшеница', 'Ечемик'], parcels: [{ id: 'p1', name: 'Нива 1' }, { id: 'p2', name: 'Нива 2' }] },
            { blockId: '20898-150-2', areaDka: 50, crops: ['Пшеница'], parcels: [{ id: 'p1', name: 'Нива 1' }] },
        ]);
    });

    it('drops a sliver — under 2 % of the parcel, or under ЕПОРД\'s 0.1 дка', () => {
        const blocks = epordBlocks([
            piece({}),
            piece({ blockId: 'edge', areaM2: 1_500, parcelAreaM2: 100_000 }),
            piece({ blockId: 'speck', parcelId: 'tiny', areaM2: 90, parcelAreaM2: 100 }),
        ]);
        expect(blocks.map((b) => b.blockId)).toEqual(['20898-149-1']);
    });

    it('orders blocks by number, numerically', () => {
        const blocks = epordBlocks([
            piece({ blockId: '20898-149-10' }),
            piece({ blockId: '20898-149-9' }),
        ]);
        expect(blocks.map((b) => b.blockId)).toEqual(['20898-149-9', '20898-149-10']);
    });

    it('an empty crop is not a crop', () => {
        expect(epordBlocks([piece({ crop: '  ' })])[0].crops).toEqual([]);
    });
});
