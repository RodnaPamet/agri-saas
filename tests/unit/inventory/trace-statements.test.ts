/**
 * What is said about a lot trace, in each state. The page, the PDF and the CSV
 * all read these, so a cut or an unknown that is lost here is lost everywhere.
 */
import type { TraceLotResult } from '@/lib/inventory/trace-contract';
import {
    documentsStatements,
    gapStatements,
    headWords,
    inWords,
    listNotes,
    readingOf,
    shareWords,
    statusWords,
    traceStatements,
    TRACE_KEYS,
    TRACE_NAMESPACE,
    type TraceSay,
} from '@/lib/inventory/trace-statements';
import { readCatalogue } from '../../helpers/catalogue';
import { COMPLETE, cutBy, traceFixture } from '../../helpers/lot-trace-fixture';

const say: TraceSay = (key, params) => [key, ...Object.values(params ?? {})].join('|');
const wording = { formatDate: (d: string) => d.slice(0, 10), lotNotFound: '?' };
const said = (trace: TraceLotResult, more = {}) => traceStatements(trace, { ...wording, ...more });
const warnings = (trace: TraceLotResult) => said(trace).filter((s) => s.tone === 'warning').map((s) => s.key);
const without = (...fields: (keyof TraceLotResult)[]) =>
    Object.fromEntries(Object.entries(traceFixture()).filter(([k]) => !fields.includes(k as keyof TraceLotResult))) as unknown as TraceLotResult;

describe('three states', () => {
    it('followed: no warning, and no claim that the trace is complete', () => {
        const trace = traceFixture();
        expect(readingOf(trace)).toEqual({ state: 'followed', cut: [], unknown: [] });
        expect(warnings(trace)).toEqual([]);
        expect(statusWords(readingOf(trace), 0)).toEqual([{ key: 'traceStateFollowed' }]);
        for (const locale of ['en', 'bg']) {
            expect(readCatalogue(locale).inventory.traceStateFollowed).not.toMatch(/complete|пълно/i);
        }
    });

    it.each([
        ['UPSTREAM', { completeness: { upstream: cutBy('DEPTH'), downstream: COMPLETE } }, 'traceStatusUpstreamCut'],
        ['UPSTREAM', { completeness: { upstream: cutBy('A_LATER_REASON'), downstream: COMPLETE } }, 'traceStatusUpstreamCut'],
        ['DOWNSTREAM', { completeness: { upstream: COMPLETE, downstream: cutBy('WIDTH') } }, 'traceStatusDownstreamCut'],
        ['FIELDS', { fieldsTruncated: true }, 'traceFieldsCut'],
        ['USES', { unharvestedUsesTruncated: true }, 'traceUnharvestedIntro'],
        ['EARLY', { earlyHarvestsTruncated: true }, 'traceEarlyIntro'],
        ['DOCUMENTS', { documentsTruncated: true }, 'traceDocumentsCut'],
    ] as const)('cut: %s %j', (part, over, key) => {
        const trace = traceFixture(over as Partial<TraceLotResult>);
        expect(readingOf(trace)).toEqual({ state: 'cut', cut: [part], unknown: [] });
        expect(warnings(trace)).toEqual([key]);
    });

    it.each([
        [['UPSTREAM', 'DOWNSTREAM'], 'completeness', ['traceStatusUpstreamUnknown', 'traceStatusDownstreamUnknown']],
        [['FIELDS'], 'fieldsTruncated', ['traceFieldsUnknown']],
        [['USES'], 'unharvestedUses', ['traceUnharvestedUnknown']],
        [['EARLY'], 'earlyHarvests', ['traceEarlyNotChecked']],
        [['DOCUMENTS'], 'documents', ['traceDocumentsUnknown']],
    ] as const)('unknown, never followed: %j', (parts, field, keys) => {
        const trace = without(field);
        expect(readingOf(trace)).toEqual({ state: 'unknown', cut: [], unknown: parts });
        expect(warnings(trace)).toEqual(keys);
        expect(statusWords(readingOf(trace), 1)[0].key).toBe('traceStateUnknown');
    });

    it('a cut wins over an unknown, and both are named', () => {
        const reading = readingOf({ ...without('fieldsTruncated'), completeness: { upstream: cutBy('DEPTH'), downstream: COMPLETE } }, { fileCut: true });
        expect(reading).toEqual({ state: 'cut', cut: ['UPSTREAM', 'FILE'], unknown: ['FIELDS'] });
        expect(statusWords(reading, 2).map((w) => w.key)).toEqual(['traceStateCut', 'traceStateUnknown', 'traceStateWarnings']);
    });
});

describe('the statements', () => {
    it('puts every warning before anything else', () => {
        const tones = said(traceFixture({ completeness: { upstream: COMPLETE, downstream: cutBy('WIDTH') }, fieldsTruncated: true })).map((s) => s.tone);
        expect(tones.slice(0, 2)).toEqual(['warning', 'warning']);
        expect(tones.slice(2)).not.toContain('warning');
    });

    it('names each reason of a cut', () => {
        const all = said(traceFixture({ completeness: { upstream: cutBy('MISSING_LOT', 'DERIVATION', 'WIDTH', 'DEPTH'), downstream: COMPLETE } }));
        expect(all[0].also).toEqual(['traceCutDepth', 'traceCutWidth', 'traceCutDerivation', 'traceCutMissingLot']);
    });

    it('counts what a limit leaves out, and never when nothing is', () => {
        const use = (i: number) => ({ lotId: i === 0 ? 'gone' : 'root', field: { id: `u${i}`, name: `U${i}` }, lastUsedAt: '2026-04-11T09:00:00.000Z', harvestedSince: false });
        const trace = traceFixture({ unharvestedUses: [0, 1, 2, 3].map(use) });
        const [short] = gapStatements(trace, { ...wording, max: 3 });
        expect(short).toMatchObject({ id: 'unharvested-uses', more: 1 });
        expect(short.items).toHaveLength(3);
        expect(short.items![0].params).toEqual({ code: '?', field: 'U0', date: '2026-04-11' });
        expect(gapStatements(trace, { ...wording, max: 4 })[0].more).toBeUndefined();
        expect(gapStatements(trace, wording)[0].items).toHaveLength(4);
    });

    it('limits the codes of the harvests without a field the same way', () => {
        const harvest = (i: number) => traceFixture.seed({ id: `h${i}`, lotCode: `H${i}`, harvestFieldRecorded: false });
        const trace = traceFixture({ ancestors: [1, 2, 3].map(harvest) });
        expect(said(trace, { max: 2 })[0]).toMatchObject({ key: 'traceHarvestWithoutField', params: { codes: 'H1, H2' }, more: 1 });
    });
});

describe('the linked files', () => {
    const { file } = traceFixture;
    const papers = (over: Partial<TraceLotResult>, more = {}) => documentsStatements(traceFixture(over), { ...wording, ...more });

    it('says «none» only when the list was read whole and is empty', () => {
        expect(papers({}).map((s) => s.key)).toEqual(['traceDocumentsNone']);
        const silent: Partial<TraceLotResult>[] = [
            { documents: undefined }, { documents: undefined, documentsWithheld: true }, { documentsTruncated: true },
            { documents: [file('root', null, '2026-12-01T00:00:00Z')] },
        ];
        for (const over of silent) {
            const said = papers(over);
            expect(said.map((s) => s.key)).not.toContain('traceDocumentsNone');
            expect(said[0].tone).toBe('warning');
        }
    });

    it('a role that may not see them is told that, and it is not an incomplete trace', () => {
        const trace = traceFixture({ documents: undefined, documentsTruncated: undefined, documentsWithheld: true });
        expect(papers(trace).map((s) => s.key)).toEqual(['traceDocumentsWithheld']);
        expect(readingOf(trace).state).toBe('followed');
        expect(warnings(trace)).toEqual(['traceDocumentsWithheld']);
    });

    it('counts them for each lot, and names them only when asked', () => {
        const documents = [file('root', 'Анализ.pdf'), file('seed', 'Сертификат.pdf'), file('root', 'Договор Иванов.pdf')];
        const lines = (more = {}) => papers({ documents }, more)[0].items!.map((item) => inWords(item, say));
        expect(lines()).toEqual(['traceDocumentsCount|РЕКОЛТА-26|2', 'traceDocumentsCount|СЕМЕ-1|1']);
        expect(lines({ documentNames: true })).toEqual(['traceDocumentsOfLot|РЕКОЛТА-26|Анализ.pdf; Договор Иванов.pdf', 'traceDocumentsOfLot|СЕМЕ-1|Сертификат.pdf']);
        expect(JSON.stringify(papers({ documents }))).not.toContain('Иванов');
    });

    it('says how many were deleted and of which lots, before those that are left', () => {
        const documents = [file('root', 'a'), file('root', null, '2026-12-01T00:00:00Z'), file('seed', 'b', '2026-12-01T00:00:00Z')];
        const [gone, left] = papers({ documents }, { documentNames: true });
        expect(gone).toMatchObject({ key: 'traceDocumentsDeleted', tone: 'warning', params: { count: '2' } });
        expect(gone.items!.map((i) => i.params)).toEqual([{ code: 'РЕКОЛТА-26', count: '1' }, { code: 'СЕМЕ-1', count: '1' }]);
        expect(left.items).toHaveLength(1);
        expect(papers({ documents: [file('root', 'a'), file('seed', 'b')] }, { max: 1 })[0]).toMatchObject({ more: 1 });
    });

    it('counts one deleted file of three lots once, and still once for each lot', () => {
        const gone = '2026-12-01T00:00:00Z';
        const [said] = papers({ documents: ['root', 'seed', 'blend'].map((lot) => file(lot, 'one.pdf', gone)) });
        expect(said.params).toEqual({ count: '1' });
        expect(said.items!.map((i) => i.params!.count)).toEqual(['1', '1', '1']);
    });

    it('says «at least» for every count of a cut list, and that names may be missing', () => {
        const documents = [file('root', 'a.pdf'), file('root', 'b.pdf'), file('seed', 'c.pdf', '2026-12-01T00:00:00Z')];
        const lines = (over: object, more = {}) => papers({ documents, ...over }, more)
            .flatMap((s) => [headWords(s, say), ...(s.items ?? []).map((item) => inWords(item, say))]);
        expect(lines({ documentsTruncated: true })).toEqual([
            'traceDocumentsDeleted|traceAtLeast|1', 'traceDocumentsDeletedCount|СЕМЕ-1|traceAtLeast|1', 'traceDocumentsCut',
            'traceDocumentsLinked|traceAtLeast|2', 'traceDocumentsCount|РЕКОЛТА-26|traceAtLeast|2',
        ]);
        expect(lines({ documentsTruncated: true }, { documentNames: true })).toContain('traceDocumentsOfLot|РЕКОЛТА-26|a.pdf; b.pdf; traceMaybeMore');
        expect(lines({}).join()).not.toContain('traceAtLeast');
    });

    it('a file that cannot be opened is said to be so, and is not one of those that can', () => {
        const documents = [file('root', 'ok.pdf'), file('root', 'bad.pdf', null, 'INFECTED'), file('seed', 'new.pdf', null, 'UNCHECKED')];
        const said = papers({ documents }, { documentNames: true });
        expect(said.map((s) => [s.key, s.tone, s.items!.map((i) => i.names)])).toEqual([
            ['traceDocumentsInfected', 'warning', [['bad.pdf']]], ['traceDocumentsUnchecked', 'warning', [['new.pdf']]],
            ['traceDocumentsLinked', 'plain', [['ok.pdf']]],
        ]);
        expect(papers({ documents: documents.slice(1, 2) }).map((s) => s.key)).toEqual(['traceDocumentsInfected']);
    });
});

describe('one list, one lot', () => {
    it('never lets an empty list that was cut or not stated read as «none»', () => {
        expect(listNotes(COMPLETE)).toEqual({ cut: null, empty: 'groupNone' });
        expect(listNotes(cutBy('MISSING_LOT'))).toEqual({ cut: 'traceNotReached', empty: 'traceNoneListed' });
        expect(listNotes(undefined)).toEqual({ cut: null, empty: 'traceNoneListed' });
    });

    it('says a share that is not known, and «at least» under a cut', () => {
        const share = (amount: unknown) => shareWords(traceFixture.blend({ amount } as never), 'downstream', 'en', say);
        expect(share({ share: null, overHarvest: true, atLeast: true })).toEqual({ text: 'traceShareUnknown', unknown: true, notes: [] });
        expect(share(undefined)).toMatchObject({ text: 'traceShareUnknown', unknown: true });
        expect(share({ share: 0.3, overHarvest: false, atLeast: true })).toEqual({ text: 'traceShareAtLeast|30%', unknown: false, notes: ['traceShareOnHand|30|т'] });
        expect(share({ share: 0.3, overHarvest: true, atLeast: false }).text).toBe('30%');
    });
});

it.each(['en', 'bg'])('every key has a message in %s', (locale) => {
    const root: unknown = readCatalogue(locale)[TRACE_NAMESPACE];
    const at = (key: string) => key.split('.').reduce<unknown>((o, k) => (o as Record<string, unknown> | undefined)?.[k], root);
    const missing = TRACE_KEYS.filter((key) => typeof at(key) !== 'string');
    expect(missing).toEqual([]);
});
