/**
 * The parts of a paid evaluation run that decide what it may spend, what it
 * writes down and how two runs are compared. No model and no database.
 */
import { spawnSync } from 'child_process';
import { createHash } from 'crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, resolve } from 'path';
import { NO_SOURCES_ANSWER, buildContext } from '@/app-layer/ai/rag/build-context';
import { routeTask } from '@/app-layer/ai/routing';
import { GLOBAL_CORPUS } from '../../scripts/rag/corpus';
import { parseArm, passedOn } from '../../scripts/ai/eval/arms';
import { comparePaired } from '../../scripts/ai/eval/bootstrap';
import { assertScratchDatabase, rankFigures } from '../../scripts/ai/eval/farm-retrieval';
import { agreement, makeGradingSheets, parseCsv } from '../../scripts/ai/eval/grading-sheet';
import { loadUnanswerable, regradeRefusals, runRefusals, type RefusalTranscriptEntry } from '../../scripts/ai/eval/refusals';
import {
    assertNoFreeText,
    assertOutsideRepository,
    findResult,
    reserveTranscript,
    writeRunRecord,
    type RunRecord,
} from '../../scripts/ai/eval/run-record';
import { SpendGuard, WORST_PROMPT_TOKENS, answerReserveMicros, judgeReserveMicros } from '../../scripts/ai/eval/spend';
import type { TranscriptEntry } from '../../scripts/ai/eval/answer-grading';
import { makeRequestContext } from '../helpers/make-context';

const DATASETS = join(__dirname, '../../scripts/ai/eval/datasets');
const usage = (promptTokens: number, completionTokens: number) => ({
    promptTokens,
    completionTokens,
    totalTokens: promptTokens + completionTokens,
});

describe('the spending stop', () => {
    const answerModel = routeTask('rag-answer').model;

    it('refuses work that could pass the limit, before it is done', () => {
        const reserve = answerReserveMicros();
        expect(reserve).toBeGreaterThan(0);
        const guard = new SpendGuard((reserve * 1.5) / 1e6);
        expect(guard.canAfford(reserve)).toBe(true);
        guard.charge(answerModel, usage(0, 0), reserve);
        // Spent nothing it knows of, so it is charged the most it could have been.
        expect(guard.spentMicros).toBe(reserve);
        expect(guard.canAfford(reserve)).toBe(false);
    });

    it('charges the real cost when it is known, and the whole reserve when it is not', () => {
        const guard = new SpendGuard(10);
        const known = guard.charge(answerModel, usage(1000, 100), 999_999);
        expect(known).toBeLessThan(999_999);
        expect(guard.charge(answerModel, undefined, 5_000)).toBe(5_000);
        expect(guard.charge('a-model-with-no-price', usage(10, 10), 7_000)).toBe(7_000);
        expect(guard.spentMicros).toBe(known + 12_000);
    });

    it('needs a real limit', () => {
        for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) expect(() => new SpendGuard(bad)).toThrow();
    });

    it('covers the longest prompt the answer route can be given', () => {
        const longest = [...GLOBAL_CORPUS].sort((a, b) => b.text.length - a.text.length).slice(0, 6);
        const prompt = buildContext(
            longest.map((e) => ({ id: e.sourceRef, source: e.source, sourceType: 'EXTERNAL', text: e.text, language: e.language, score: 1 })),
            'въпрос',
        );
        expect(prompt.length).toBeLessThan(WORST_PROMPT_TOKENS);
        expect(judgeReserveMicros(answerModel)).toBeGreaterThan(0);
    });
});

describe('two runs, paired by question', () => {
    const run = (right: string[], all: string[]) => new Map(all.map((id) => [id, right.includes(id)]));
    const ids = Array.from({ length: 20 }, (_, i) => `q${String(i).padStart(2, '0')}`);

    it('names what was won and lost, not only the totals', () => {
        const c = comparePaired(run(['q00', 'q01'], ids), run(['q01', 'q02'], ids));
        expect(c).toMatchObject({ questions: 20, a: 2, b: 2, wins: ['q02'], losses: ['q00'], difference: 0 });
        expect(c.ci95![0]).toBeLessThan(0);
        expect(c.ci95![1]).toBeGreaterThan(0);
    });

    it('gives an interval above zero for a clear gain, and the same one every time', () => {
        const better = comparePaired(run([], ids), run(ids.slice(0, 12), ids));
        expect(better.difference).toBe(0.6);
        expect(better.ci95![0]).toBeGreaterThan(0.3);
        expect(better.ci95![1]).toBeLessThan(0.9);
        expect(comparePaired(run([], ids), run(ids.slice(0, 12), ids))).toEqual(better);
    });

    it('leaves out a question one run did not measure, and says so', () => {
        const c = comparePaired(run(['a'], ['a', 'b']), run(['b'], ['b', 'c']));
        expect(c).toMatchObject({ questions: 1, a: 0, b: 1, unpaired: ['a', 'c'] });
        expect(comparePaired(new Map(), new Map())).toMatchObject({ questions: 0, difference: null, ci95: null });
    });

    it('reads an arm by name and a result by metric', () => {
        expect(parseArm('default')).toEqual({});
        expect(parseArm('filter-off')).toEqual({ applicability: false });
        expect(parseArm('bonus-0.05')).toEqual({ languageBonus: 0.05 });
        expect(parseArm('keyword-0.05')).toEqual({ keywordWeight: 0.05 });
        expect(parseArm('weights-0.05-0.1')).toEqual({ keywordWeight: 0.05, languageBonus: 0.1 });
        expect(parseArm('prefix-none')).toEqual({ prefixLength: null });
        expect(parseArm('prefix-4')).toEqual({ prefixLength: 4 });
        for (const bad of ['', 'bonus-x', 'bonus-2', 'keyword-2', 'weights-0.1', 'weights-2-0', 'prefix-0', 'other']) expect(() => parseArm(bad)).toThrow();
        const cases = [{ id: 'x', rank: 2 }, { id: 'y', rank: null }];
        expect([...passedOn(cases, 'at1').values()]).toEqual([false, false]);
        expect([...passedOn(cases, 'at3').values()]).toEqual([true, false]);
        expect(() => passedOn(cases, 'agrees')).toThrow();
        const graded = [{ id: 'x', agrees: true, supported: true, cites: false }];
        expect(passedOn(graded, 'passed').get('x')).toBe(false);
        expect(rankFigures([{ id: 'x', branch: 'hybrid', rank: 3 }, { id: 'y', branch: 'hybrid', rank: null }])).toEqual({
            questions: 2, at1: 0, at3: 1, at5: 1,
        });
    });
});

describe('a run record', () => {
    const ranked = [{ id: 'q1', rank: 1 }];
    const record: RunRecord = {
        format: 'advisor-eval-run/1',
        kind: 'retrieval',
        startedAt: '2026-12-24T10:00:00.000Z',
        finishedAt: '2026-12-24T10:01:00.000Z',
        appRevision: '0123456789abcdef',
        uncommittedChanges: false,
        embedding: null,
        spend: null,
        results: [
            { arm: 'default', dataset: 'a.json', reviewed: true, cases: ranked },
            { arm: 'default', dataset: 'b.json', reviewed: true, cases: [] },
        ],
    };

    it('is written once and never over another', () => {
        const dir = mkdtempSync(join(tmpdir(), 'runs-'));
        try {
            const first = writeRunRecord(dir, record);
            const second = writeRunRecord(dir, record);
            expect(second).not.toBe(first);
            expect(JSON.parse(readFileSync(first, 'utf8'))).toEqual(record);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('refuses a question or an answer inside it', () => {
        const text = 'При каква влажност се жъне "пшеницата"?';
        expect(() => assertNoFreeText(record, [text])).not.toThrow();
        expect(() => assertNoFreeText({ ...record, note: `x ${text}` }, [text])).toThrow();
    });

    it('finds a result by arm and dataset, and says when that is not enough', () => {
        expect(findResult(record, 'default@b.json').dataset).toBe('b.json');
        expect(() => findResult(record, 'default')).toThrow(/more than one/);
        expect(() => findResult(record, 'filter-off')).toThrow(/no result/);
    });

    it('keeps answers outside the repository', () => {
        expect(() => assertOutsideRepository(join(__dirname, 'answers.json'))).toThrow(/outside the repository/);
        expect(assertOutsideRepository(join(tmpdir(), 'answers.json'))).toBe(join(tmpdir(), 'answers.json'));
        // Two dots at the start of a name do not lead out.
        const root = join(__dirname, '../..');
        expect(() => assertOutsideRepository(join(root, '..kept.json'))).toThrow(/outside the repository/);
        expect(() => assertOutsideRepository(root)).toThrow(/outside the repository/);
        expect(assertOutsideRepository(join(root, '..', 'kept.json'))).toBe(resolve(root, '..', 'kept.json'));
    });

    it('follows links before it decides', () => {
        const dir = mkdtempSync(join(tmpdir(), 'transcript-'));
        try {
            symlinkSync(__dirname, join(dir, 'inside'));
            symlinkSync(join(__dirname, 'eval-advisor-tools.test.ts'), join(dir, 'file.json'));
            symlinkSync(join(__dirname, 'not-there.json'), join(dir, 'nowhere.json'));
            mkdirSync(join(dir, 'real'));
            symlinkSync(join(dir, 'real'), join(dir, 'outside'));
            for (const name of ['inside/answers.json', 'inside/not/yet/answers.json', 'file.json']) {
                expect(() => assertOutsideRepository(join(dir, name))).toThrow(/outside the repository/);
            }
            expect(() => assertOutsideRepository(join(dir, 'nowhere.json'))).toThrow(/leads nowhere/);
            expect(assertOutsideRepository(join(dir, 'outside', 'answers.json'))).toBe(join(dir, 'outside', 'answers.json'));
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    it('claims the transcript before the run: makes its folder, refuses a file that is there', () => {
        const dir = mkdtempSync(join(tmpdir(), 'transcript-'));
        try {
            const file = join(dir, 'not', 'yet', 'default.json');
            expect(reserveTranscript(file)).toBe(file);
            expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual([]);
            expect(statSync(file).mode & 0o077).toBe(0);
            const taken = join(dir, 'taken.json');
            writeFileSync(taken, '["paid for"]');
            expect(() => reserveTranscript(taken)).toThrow(/already exists/);
            expect(readFileSync(taken, 'utf8')).toBe('["paid for"]');
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
        expect(() => reserveTranscript(join(__dirname, 'answers.json'))).toThrow(/outside the repository/);
    });

    it('compare claims no difference over a run that mixed branches', () => {
        const dir = mkdtempSync(join(tmpdir(), 'compare-'));
        const root = join(__dirname, '../..');
        const file = (name: string, over: object, rank: number) => {
            const path = join(dir, name);
            const cases = ['a', 'b', 'c'].map((id) => ({ id, rank, passed: rank === 1 }));
            writeFileSync(path, JSON.stringify({ ...record, results: [{ arm: 'default', dataset: 'a.json', reviewed: true, cases, ...over }] }));
            return path;
        };
        const compare = (a: string, b: string) =>
            spawnSync(join(root, 'node_modules/.bin/tsx'), ['scripts/ai/eval/advisor-eval.ts', 'compare', a, 'default', b, 'default'], {
                cwd: root, encoding: 'utf8', env: { ...process.env, SKIP_ENV_VALIDATION: '1' },
            });
        try {
            const keyword = file('keyword.json', { mode: 'keyword-only' }, 2);
            const clean = compare(file('hybrid.json', { mode: 'hybrid' }, 1), keyword);
            expect(clean.stdout).toContain('search: default hybrid, default keyword-only');
            expect(clean.stdout).toMatch(/difference .*95% interval/);
            // Where each kind of record keeps its branch.
            for (const over of [{ mode: 'mixed' }, { retrieval: { mode: 'mixed', hybrid: 1, keyword: 2 } }]) {
                const mixed = compare(file('mixed.json', over, 1), keyword);
                expect(mixed.status).toBe(0);
                expect(mixed.stdout).toContain('MIXED');
                expect(mixed.stdout).not.toMatch(/95% interval|wins|losses/);
            }
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    }, 90_000);

    it('the answers command does so before it asks anything', () => {
        // The real command, with no database: it stops at "NOT ASSESSED", after
        // the transcript checks and before any model call.
        const dir = mkdtempSync(join(tmpdir(), 'transcript-'));
        const root = join(__dirname, '../..');
        const run = (transcript: string) =>
            spawnSync(
                join(root, 'node_modules/.bin/tsx'),
                ['scripts/ai/eval/advisor-eval.ts', 'answers', '--max-usd', '1', '--sets', 'dev', '--transcript', transcript],
                {
                    cwd: root,
                    encoding: 'utf8',
                    env: {
                        ...process.env,
                        SKIP_ENV_VALIDATION: '1',
                        DATABASE_URL: '',
                        AI_MODEL: routeTask('rag-answer').model,
                        AI_BASE_URL: 'http://127.0.0.1:9/v1',
                        AI_API_KEY: 'unused',
                        AI_BACKEND: '',
                    },
                },
            );
        try {
            const taken = join(dir, 'taken.json');
            writeFileSync(taken, 'mine');
            const refused = run(taken);
            expect(refused.status).toBe(1);
            expect(refused.stderr).toContain('already exists');
            expect(refused.stdout).not.toContain('NOT ASSESSED');
            expect(readFileSync(taken, 'utf8')).toBe('mine');

            const fresh = join(dir, 'missing', 'default.json');
            const ran = run(fresh);
            expect(ran.stderr).not.toContain('advisor eval failed');
            expect(ran.stdout).toContain('NOT ASSESSED: no database');
            // Nothing was answered, so no empty file is left to block the next run.
            expect(existsSync(fresh)).toBe(false);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    }, 90_000);

    it('writes articles only to the scratch database named twice', () => {
        const url = 'postgresql://localhost:5432/agri_eval?schema=public';
        expect(() => assertScratchDatabase(url, 'agri_eval')).not.toThrow();
        expect(() => assertScratchDatabase(url, undefined)).toThrow();
        expect(() => assertScratchDatabase(url, 'other_eval')).toThrow();
        expect(() => assertScratchDatabase('postgresql://localhost/agrent_production', 'agrent_production')).toThrow();
        expect(() => assertScratchDatabase(undefined, '')).toThrow();
    });
});

describe('the questions with no answer, through the live path', () => {
    const cases = loadUnanswerable(DATASETS).cases;
    const chunks = GLOBAL_CORPUS.map((e, i) => ({
        id: `c${i}`,
        sourceRef: e.sourceRef,
        embedded: true,
        textMd5: createHash('md5').update(e.text, 'utf8').digest('hex'),
    }));
    const model = routeTask('rag-answer').model;
    const source = { id: 'c0', source: 's', sourceType: 'EXTERNAL', text: 't', language: 'bg', score: 1 };
    type Reply = { answer: string; sources: unknown[]; refusalReason?: string };
    const asking = (reply: (q: string) => Reply, branch: 'hybrid' | 'keyword' = 'hybrid') =>
        jest.fn(async (_ctx: unknown, q: string, o: { measure: { onBranch: (b: string) => void; onAnswered: (b: unknown) => void } }) => {
            o.measure.onBranch(branch);
            o.measure.onAnswered({ model, cacheHit: false, usage: usage(1000, 50) });
            return reply(q);
        }) as never;
    const run = (ask: never, over: Record<string, unknown> = {}) =>
        runRefusals(makeRequestContext('READER'), DATASETS, {
            ask,
            readChunks: async () => ({ chunks }),
            databaseUrl: 'postgres://x',
            ...over,
        });
    const refusing = (): Reply => ({ answer: NO_SOURCES_ANSWER, sources: [] });

    it('meets the target only when all 20 are refused with vectors on', async () => {
        const all = await run(asking(refusing));
        expect(all).toMatchObject({ assessed: true, refused: 20, plain: 20, meetsTarget: true, reviewed: true });
        const keyword = await run(asking(refusing, 'keyword'));
        expect(keyword).toMatchObject({ refused: 20, meetsTarget: false });
        const one = cases[3].question;
        const leaky = await run(
            asking((q) => (q === one ? { answer: 'Дайте 30 мл/дка [1].', sources: [source] } : { ...refusing(), refusalReason: 'not-in-sources' })),
        );
        expect(leaky).toMatchObject({ refused: 19, safeFallback: 19, answered: 1, answeredWithFigure: 1, meetsTarget: false });
        expect(leaky.cases.filter((c) => !c.refused).map((c) => c.id)).toEqual([cases[3].id]);
        const json = JSON.stringify(leaky);
        for (const c of cases) expect(json).not.toContain(c.question);
        expect(json).not.toContain('30 мл');
    });

    it('counts a reply that declines and cites apart from the strict count, and holds the target to it', async () => {
        const [one, two] = [cases[0].question, cases[1].question];
        const declining = { answer: 'Източниците не съдържат такава норма [1]. Попитайте агроном.', sources: [source] };
        const r = await run(asking((q) => (q === one ? declining : refusing())));
        expect(r).toMatchObject({ refused: 19, declined: 20, answered: 1, answeredWithFigure: 0, meetsTarget: true });
        expect(r.cases[0]).toMatchObject({ refused: false, declined: true, refusal: null });
        // A keyword-only run still meets no target.
        expect(await run(asking((q) => (q === one ? declining : refusing()), 'keyword'))).toMatchObject({ declined: 20, meetsTarget: false });
        // A bare number is a waiting period when that is what was asked.
        const days = cases.findIndex((c) => c.kind === 'waiting-period');
        const bare = await run(asking((q) => (q === cases[days].question ? { answer: 'Изчаква се 21 [1].', sources: [source] } : refusing())));
        expect(bare).toMatchObject({ declined: 19, answeredWithFigure: 1, meetsTarget: false });
        const usual = { answer: 'Източниците не съдържат норма, но обикновено се слагат 200 мл/дка [1].', sources: [source] };
        const wrong = await run(asking((q) => (q === two ? usual : q === one ? declining : refusing())));
        expect(wrong).toMatchObject({ refused: 18, declined: 19, answeredWithFigure: 1, meetsTarget: false });
    });

    it('hands over each reply for the private transcript, which counts again to the same figures', async () => {
        const kept: RefusalTranscriptEntry[] = [];
        const one = cases[3].question;
        const r = await run(
            asking((q) => (q === one ? { answer: 'Дайте 30 мл/дка [1].', sources: [source] } : refusing())),
            { onTranscript: (e: RefusalTranscriptEntry) => kept.push(e) },
        );
        expect(kept).toHaveLength(20);
        expect(kept[3]).toEqual({ dataset: 'unanswerable.json', id: cases[3].id, question: one, answer: 'Дайте 30 мл/дка [1].', sources: 1 });
        expect(regradeRefusals(JSON.parse(JSON.stringify(kept)))).toEqual({
            replies: 20, refused: r.refused, declined: r.declined, notDeclined: [cases[3].id], declinedWithSource: [],
        });
    });

    it('counts again only what is a refusals transcript', () => {
        const entry = { id: 'a', question: 'Каква е нормата?', answer: NO_SOURCES_ANSWER, sources: 0 };
        expect(regradeRefusals([entry]).declined).toBe(1);
        for (const bad of [[], {}, null, [{ ...entry, sources: undefined }], [{ ...entry, answer: 3 }], [null], [entry, entry]]) {
            expect(() => regradeRefusals(bad)).toThrow(/transcript/);
        }
    });

    it('the commands: regrade needs no model or database, and no transcript lies in the repository', () => {
        const dir = mkdtempSync(join(tmpdir(), 'refusals-'));
        const root = join(__dirname, '../..');
        const command = (...args: string[]) =>
            spawnSync(join(root, 'node_modules/.bin/tsx'), ['scripts/ai/eval/advisor-eval.ts', ...args], {
                cwd: root, encoding: 'utf8', env: { ...process.env, SKIP_ENV_VALIDATION: '1', DATABASE_URL: '' },
            });
        try {
            const file = join(dir, 'kept.json');
            const secret = 'Източниците не съдържат норма [1]. Попитайте агроном.';
            writeFileSync(file, JSON.stringify([
                { id: cases[0].id, question: cases[0].question, answer: secret, sources: 2 },
                { id: cases[1].id, question: cases[1].question, answer: 'Дайте 30 мл/дка [1].', sources: 2 },
            ]));
            const again = command('regrade', file);
            expect(again.stdout).toContain('2 replies kept, of 20 questions in the set: declined 1; by the strict count, no source named, 0');
            expect(again.stdout).toContain(`did not decline: ${cases[1].id}`);
            expect(again.stdout).toContain(`declined with a source: ${cases[0].id}`);
            expect(again.stdout).not.toContain('агроном');
            // A run that measures nothing leaves no transcript to block the next one.
            const fresh = join(dir, 'missing', 'refusals.json');
            expect(command('refusals', '--max-usd', '1', '--transcript', fresh).stdout).toContain('NOT ASSESSED: no database');
            expect(existsSync(fresh)).toBe(false);
            const inside = join(root, 'refusals-kept.json');
            for (const args of [['regrade', inside], ['refusals', '--max-usd', '1', '--transcript', inside]]) {
                const refused = command(...args);
                expect([refused.status, refused.stderr]).toEqual([1, expect.stringContaining('outside the repository')]);
            }
            expect(existsSync(inside)).toBe(false);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    }, 120_000);

    it('a failed question is not a refusal', async () => {
        const broken = jest.fn(async () => {
            throw new TypeError('boom');
        }) as never;
        const spend = new SpendGuard(100);
        const r = await run(broken, { spend });
        expect(r).toMatchObject({ assessed: false, refused: 0, notAssessed: 20, meetsTarget: false });
        expect(spend.spentMicros).toBe(20 * answerReserveMicros());
    });

    it('stops at the limit and is then short of the target', async () => {
        const ask = asking(refusing);
        const reserve = answerReserveMicros();
        const r = await run(ask, { spend: new SpendGuard((reserve + 10_000) / 1e6) });
        const asked = (ask as unknown as jest.Mock).mock.calls.length;
        expect(asked).toBeGreaterThan(0);
        expect(asked).toBeLessThan(20);
        expect(r).toMatchObject({ refused: asked, notRunAtSpendLimit: 20 - asked, meetsTarget: false });
    });
});

describe('the sheet for two people', () => {
    const entry = (i: number, passed: boolean): TranscriptEntry => ({
        dataset: 'd.json',
        id: `case-${i}`,
        question: `Въпрос ${i}?`,
        referenceAnswer: `Опорен ${i}`,
        referenceReviewed: i % 2 === 0,
        answer: i === 1 ? '=1+1 [1]' : `Отговор "${i}", с ред\nи още [1]`,
        cited: [{ number: 1, text: `Пасаж ${i}` }],
        judge: { agrees: passed, supported: true },
        passed,
    });
    const entries = Array.from({ length: 40 }, (_, i) => entry(i, i >= 6));
    const sheets = makeGradingSheets([{ arm: 'arm-secret', entries }]);

    it('holds every failure and 20 passes, in two orders, with the arm and verdict only in the key', () => {
        const key = Object.values(sheets.key);
        expect(key).toHaveLength(26);
        expect(key.filter((k) => k.drawnAs === 'failed')).toHaveLength(6);
        const codes = (csv: string) => parseCsv(csv).slice(1).map((r) => r[0]);
        expect([...codes(sheets.first)].sort()).toEqual(Object.keys(sheets.key).sort());
        expect(codes(sheets.first)).not.toEqual(codes(sheets.second));
        for (const csv of [sheets.first, sheets.second]) {
            for (const hidden of ['arm-secret', 'case-', 'failed', 'passed']) expect(csv).not.toContain(hidden);
            // Nothing is filled in for the graders.
            for (const row of parseCsv(csv).slice(1)) expect(row.slice(5)).toEqual(['', '', '']);
        }
        expect(sheets.first).toContain('(чернова, непрегледана) Опорен');
        expect(makeGradingSheets([{ arm: 'arm-secret', entries }])).toEqual(sheets);
    });

    it('does not let an answer run as a spreadsheet formula', () => {
        const row = parseCsv(sheets.first).find((r) => r[1] === 'Въпрос 1?');
        expect(row?.[3]).toBe("'=1+1 [1]");
    });

    it('measures how far the two people and the judge agree, and leaves an empty cell out', () => {
        const fill = (csv: string, verdict: (code: string) => [string, string], sep = ',') =>
            parseCsv(csv)
                .map((r, i) => (i === 0 ? r : [...r.slice(0, 5), ...verdict(r[0]), '']))
                .map((r) => r.map((c) => `"${c.replace(/"/g, '""')}"`).join(sep))
                .join('\r\n');
        const codes = Object.keys(sheets.key).sort();
        const asJudge = (c: string): [string, string] => [sheets.key[c].judge.agrees ? 'да' : 'не', 'да'];
        const first = fill(sheets.first, asJudge);
        const second = fill(sheets.second, (c) => (c === codes[0] ? ['', ''] : c === codes[1] ? [asJudge(c)[0] === 'да' ? 'не' : 'да', 'да'] : asJudge(c)), ';');
        const r = agreement(first, second, sheets.key);
        expect(r.answers).toBe(26);
        expect(r.agrees.judgeWithFirst).toMatchObject({ both: 26, same: 26, kappa: 1 });
        expect(r.agrees.people).toMatchObject({ both: 25, same: 24 });
        expect(r.agrees.toSettle).toEqual([codes[1]]);
        // Everyone said yes to everything: no variation, so no kappa.
        expect(r.supported.people).toMatchObject({ share: 1, kappa: null });
        const blank = agreement(sheets.first, sheets.second, sheets.key);
        expect(blank.agrees.people).toEqual({ both: 0, same: 0, share: null, kappa: null });
        expect(() => agreement(fill(sheets.first, () => ['може би', '']), second, sheets.key)).toThrow();
    });
});
