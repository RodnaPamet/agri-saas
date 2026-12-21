/**
 * «Какво ново» — the once-per-version rule, and the changelog's shape
 * (P11.5). The sheet is a renderer; the rule lives in `@/lib/pwa/whats-new`
 * and is exercised here without a DOM.
 */
import {
    markWhatsNewSeen,
    pendingEntries,
    takeWhatsNew,
    WHATS_NEW_ENTRIES,
    whatsNewStorageKey,
    type WhatsNewEntry,
} from '@/lib/pwa/whats-new';

function memoryStorage() {
    const m = new Map<string, string>();
    return {
        getItem: (k: string) => m.get(k) ?? null,
        setItem: (k: string, v: string) => void m.set(k, v),
        raw: m,
    };
}

const E = (id: string): WhatsNewEntry => ({ id, bg: [`бг ${id}`], en: [`en ${id}`] });
const ENTRIES = [E('2027-03-01'), E('2027-02-01'), E('2027-01-01')];

describe('pendingEntries', () => {
    it('shows nothing on a first run or when caught up', () => {
        expect(pendingEntries(ENTRIES, null)).toEqual([]);
        expect(pendingEntries(ENTRIES, undefined)).toEqual([]);
        expect(pendingEntries(ENTRIES, '2027-03-01')).toEqual([]);
    });

    it('shows every entry newer than the last one seen, newest first', () => {
        expect(pendingEntries(ENTRIES, '2027-01-01').map((e) => e.id)).toEqual(['2027-03-01', '2027-02-01']);
    });

    it('shows only the latest when the record names an entry this build lacks', () => {
        expect(pendingEntries(ENTRIES, '2020-01-01').map((e) => e.id)).toEqual(['2027-03-01']);
    });
});

describe('takeWhatsNew', () => {
    it('never shows on first install, and records the latest silently', () => {
        const s = memoryStorage();
        expect(takeWhatsNew('u1', ENTRIES, s)).toEqual([]);
        expect(s.getItem(whatsNewStorageKey('u1'))).toBe('2027-03-01');
    });

    it('shows an entry once after an update, then not again once seen', () => {
        const s = memoryStorage();
        takeWhatsNew('u1', ENTRIES.slice(1), s); // first install on the older build
        const shown = takeWhatsNew('u1', ENTRIES, s); // the update
        expect(shown.map((e) => e.id)).toEqual(['2027-03-01']);
        markWhatsNewSeen('u1', ENTRIES, s);
        expect(takeWhatsNew('u1', ENTRIES, s)).toEqual([]);
    });

    it('is per PERSON: a second worker on the same phone does not inherit "seen"', () => {
        const s = memoryStorage();
        takeWhatsNew('u1', ENTRIES.slice(1), s);
        // u2's first run on this device is a first install for u2.
        expect(takeWhatsNew('u2', ENTRIES, s)).toEqual([]);
        expect(takeWhatsNew('u1', ENTRIES, s).length).toBe(1);
    });

    it('never shows when storage cannot be read — it could not remember a dismissal', () => {
        const throwing = {
            getItem: () => {
                throw new Error('SecurityError');
            },
            setItem: jest.fn(),
        };
        expect(takeWhatsNew('u1', ENTRIES, throwing)).toEqual([]);
        expect(takeWhatsNew('u1', ENTRIES, null)).toEqual([]);
    });
});

describe('the checked-in changelog', () => {
    it('has at least one entry', () => {
        expect(WHATS_NEW_ENTRIES.length).toBeGreaterThan(0);
    });

    it('uses unique ISO-date ids, newest first', () => {
        const ids = WHATS_NEW_ENTRIES.map((e) => e.id);
        for (const id of ids) expect(id).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        expect(new Set(ids).size).toBe(ids.length);
        expect([...ids].sort().reverse()).toEqual(ids);
    });

    it('says every line in BOTH languages, and the Bulgarian is not the English pasted in', () => {
        for (const e of WHATS_NEW_ENTRIES) {
            expect(e.bg.length).toBeGreaterThan(0);
            expect(e.bg.length).toBe(e.en.length);
            e.bg.forEach((line, i) => {
                expect(line.trim().length).toBeGreaterThan(0);
                expect(e.en[i].trim().length).toBeGreaterThan(0);
                expect(line).not.toBe(e.en[i]);
                expect(line).toMatch(/[А-Яа-я]/);
            });
        }
    });
});
