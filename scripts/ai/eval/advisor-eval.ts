#!/usr/bin/env tsx
/**
 * The advisor's evaluation runs, one command each. What each measures, the
 * exact commands and their order: `docs/runbooks/advisor-evaluation.md`.
 *
 *   npm run eval:advisor -- retrieval  [--arms default,filter-off,bonus-0.05,prefix-4,prefer-bg] [--sets dev,dev2,english,fresh,unseen]
 *   npm run eval:advisor -- farm       --scratch-database NAME [--keyword-only]
 *   npm run eval:advisor -- conflicts  --scratch-database NAME [--bonuses 0,0.03,0.05,0.15]
 *   npm run eval:advisor -- answers    --max-usd N [--sets dev,dev2,english] [--arm …] [--draft] [--transcript FILE]
 *   npm run eval:advisor -- refusals   --max-usd N [--transcript FILE]
 *   npm run eval:advisor -- regrade    TRANSCRIPT
 *   npm run eval:advisor -- compare    RECORD ARM[@DATASET] RECORD ARM[@DATASET] [--metric at1]
 *   npm run eval:advisor -- sheet      --out DIR ARM=TRANSCRIPT [ARM=TRANSCRIPT…]
 *   npm run eval:advisor -- agreement  FIRST.csv SECOND.csv KEY.json
 *
 * `answers` and `refusals` spend money and refuse to start without a limit.
 * `farm` and `conflicts` write to the database they are told to. Every
 * measuring run leaves one record under `docs/reasoning/runs/`.
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { parseArgs } from 'util';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { hasModelPrice } from '@/app-layer/ai/cost';
import { getAiProvider } from '@/app-layer/ai/provider';
import { env } from '@/env';
import { GLOBAL_CORPUS } from '../../rag/corpus';
import { runAnswerGrading, type TranscriptEntry } from './answer-grading';
import { comparePaired } from './bootstrap';
import { assertScratchDatabase, loadConflictPairs, loadFarmArticles, runFarmRetrieval, runLanguageConflicts } from './farm-retrieval';
import { agreement, makeGradingSheets, type GradingSheets } from './grading-sheet';
import { offlineCtx } from './offline-context';
import { loadUnanswerable, regradeRefusals, runRefusals } from './refusals';
import {
    DEFAULT_RETRIEVAL_DATASET,
    ENGLISH_DATASET,
    FRESH_HOLDOUT_DATASET,
    HOLDOUT_RETRIEVAL_DATASET,
    UNSEEN_HOLDOUT_DATASET,
    loadRetrievalDataset,
    runRetrievalRecall,
} from './retrieval-recall';
import {
    assertNoFreeText,
    assertOutsideRepository,
    findResult,
    modeOf,
    newRunRecord,
    readRunRecord,
    reserveTranscript,
    writeRunRecord,
    type RunKind,
    type RunResult,
} from './run-record';
import { parseArm, passedOn } from './arms';
import { SpendGuard } from './spend';

const HERE = dirname(fileURLToPath(import.meta.url));
const DATASETS = join(HERE, 'datasets');
const RUNS = join(HERE, '../../../docs/reasoning/runs');

const SETS: Record<string, string> = {
    dev: DEFAULT_RETRIEVAL_DATASET,
    dev2: HOLDOUT_RETRIEVAL_DATASET,
    english: ENGLISH_DATASET,
    fresh: FRESH_HOLDOUT_DATASET,
    unseen: UNSEEN_HOLDOUT_DATASET,
};
const setsOf = (names: string) =>
    names.split(',').map((n) => {
        if (!(n in SETS)) throw new Error(`unknown set ${n}: use ${Object.keys(SETS).join(', ')}`);
        return SETS[n];
    });

/** Every text a record may not hold. */
function evalTexts(): string[] {
    const cases = Object.values(SETS).flatMap((f) => loadRetrievalDataset(DATASETS, f).cases) as Array<{
        question: string;
        referenceAnswer?: string;
    }>;
    return [
        ...cases.flatMap((c) => [c.question, c.referenceAnswer ?? '']),
        ...loadUnanswerable(DATASETS).cases.map((c) => c.question),
        ...loadFarmArticles(DATASETS).articles.flatMap((a) => [a.text, a.question]),
        ...loadConflictPairs(DATASETS).pairs.flatMap((p) => [p.question, p.authoritativeEnglish, p.misleadingBulgarian]),
        ...GLOBAL_CORPUS.map((e) => e.text),
    ].filter(Boolean);
}

function say(line: string): void {
    console.log(line);
}
const draftNote = (reviewed: boolean) => (reviewed ? '' : ' UNREVIEWED: drafts nobody has reviewed');

function record(kind: RunKind, startedAt: Date, results: RunResult[], spend?: SpendGuard): void {
    // A run that measured nothing and spent nothing leaves nothing to compare.
    if (results.every((r) => r.cases.length === 0) && !spend?.spentMicros) return say('no record: nothing was measured');
    const usedVectors =
        kind === 'conflicts' ||
        results.some((r) => {
            const mode = modeOf(r);
            return mode === 'hybrid' || mode === 'mixed';
        });
    const full = {
        ...newRunRecord(kind, startedAt, usedVectors),
        finishedAt: new Date().toISOString(),
        spend: spend
            ? {
                  limitUsd: spend.limitMicros / 1e6,
                  spentUsd: spend.spentMicros / 1e6,
                  stoppedAtLimit: results.some((r) => Number(r.notRunAtSpendLimit ?? 0) > 0),
              }
            : null,
        results,
    };
    assertNoFreeText(full, evalTexts());
    if (spend) say(`spent at most $${full.spend!.spentUsd.toFixed(4)} of $${full.spend!.limitUsd}`);
    if (full.uncommittedChanges) say('WARNING: the checkout has uncommitted changes, so the revision does not name this code');
    say(`record: ${writeRunRecord(RUNS, full)}`);
}

function spendLimit(value: string | undefined): SpendGuard {
    if (value === undefined) throw new Error('this run spends money: give it a limit with --max-usd');
    return new SpendGuard(Number(value));
}

async function retrieval(argv: string[]): Promise<void> {
    const { values } = parseArgs({
        args: argv,
        options: { arms: { type: 'string', default: 'default' }, sets: { type: 'string', default: 'dev,dev2,english' } },
    });
    const startedAt = new Date();
    const results: RunResult[] = [];
    for (const arm of values.arms.split(',')) {
        for (const file of setsOf(values.sets)) {
            const { report } = await runRetrievalRecall(offlineCtx(), DATASETS, { file, ...parseArm(arm) });
            const { suite: _suite, perQuestion, ...figures } = report;
            // The detail can quote an error, and an error can quote a host.
            results.push({ arm, ...figures, modeDetail: report.modeDetail.replace(/\s*\([^)]*\)/g, ''), cases: perQuestion });
            const f = report.overall;
            say(
                report.assessed
                    ? `${arm} ${file} [${report.mode}] recall@1/3/5 ${f.at1} / ${f.at3} / ${f.at5} over ${f.questions}.${draftNote(report.reviewed)}`
                    : `${arm} ${file} NOT ASSESSED: ${report.modeDetail}`,
            );
        }
    }
    record('retrieval', startedAt, results);
}

async function withScratch<T>(named: string | undefined, fn: (prisma: PrismaClient) => Promise<T>): Promise<T> {
    assertScratchDatabase(process.env.DATABASE_URL, named);
    const prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.DATABASE_URL }) });
    try {
        return await fn(prisma);
    } finally {
        await prisma.$disconnect();
    }
}

async function farm(argv: string[]): Promise<void> {
    const { values } = parseArgs({
        args: argv,
        options: { 'scratch-database': { type: 'string' }, 'keyword-only': { type: 'boolean', default: false } },
    });
    const startedAt = new Date();
    const r = await withScratch(values['scratch-database'], (prisma) =>
        runFarmRetrieval(prisma, DATASETS, { keywordOnly: values['keyword-only'] }),
    );
    const { cases, sharedAloneCases, sharedBesideFarmCases, ...figures } = r;
    const shared = { dataset: DEFAULT_RETRIEVAL_DATASET, reviewed: true, mode: r.mode };
    say(`farm articles [${r.mode}] own ${JSON.stringify(r.own)}, returned while withheld ${r.withheldLeaks}.${draftNote(r.reviewed)}`);
    say(`shared questions alone ${JSON.stringify(r.sharedAlone)}, beside the farm's articles ${JSON.stringify(r.sharedBesideFarm)}`);
    record('farm', startedAt, [
        { arm: 'own-articles', ...figures, cases },
        { arm: 'shared-alone', ...shared, cases: sharedAloneCases },
        { arm: 'shared-beside-farm', ...shared, cases: sharedBesideFarmCases },
    ]);
}

async function conflicts(argv: string[]): Promise<void> {
    const { values } = parseArgs({
        args: argv,
        options: { 'scratch-database': { type: 'string' }, bonuses: { type: 'string', default: '0,0.03,0.05,0.15' } },
    });
    const bonuses = values.bonuses.split(',').map((b) => parseArm(`bonus-${b}`).languageBonus as number);
    const startedAt = new Date();
    const r = await withScratch(values['scratch-database'], (prisma) => runLanguageConflicts(prisma, DATASETS, bonuses));
    if (!r.assessed) return say(`NOT ASSESSED: ${r.reason}`);
    for (const a of r.arms) {
        say(`bonus ${a.languageBonus}: the English passage that answers came first in ${a.englishFirst} of ${a.pairs}.${draftNote(r.reviewed)}`);
    }
    record(
        'conflicts',
        startedAt,
        r.arms.map(({ languageBonus, englishFirst, pairs, cases }) => ({
            arm: `bonus-${languageBonus}`,
            dataset: r.dataset,
            reviewed: r.reviewed,
            englishFirst,
            pairs,
            cases,
        })),
    );
}

const idsOf = (cases: ReadonlyArray<{ id: string }>) => cases.map((c) => c.id).join(', ') || 'none';

function readTranscript(file: string): unknown {
    try {
        return JSON.parse(readFileSync(file, 'utf8'));
    } catch {
        // The error would quote the file.
        throw new Error(`${file} cannot be read as a transcript`);
    }
}

/** The private file a paid run keeps its answers in, when one was asked for. Refused inside the repository. */
function privateTranscript(path: string | undefined): { add: (entry: object) => void; done: () => void } {
    const file = path ? reserveTranscript(path) : null;
    const entries: object[] = [];
    return {
        add: (entry) => {
            entries.push(entry);
            // Saved as it is paid for: a run that dies keeps what it bought.
            if (file) writeFileSync(file, JSON.stringify(entries, null, 2));
        },
        done: () => {
            if (file && entries.length === 0) rmSync(file, { force: true });
            else if (file) say(`transcript (private, never commit it): ${file}`);
        },
    };
}

async function answers(argv: string[]): Promise<void> {
    const { values } = parseArgs({
        args: argv,
        options: {
            'max-usd': { type: 'string' },
            sets: { type: 'string', default: 'dev,dev2' },
            arm: { type: 'string', default: 'default' },
            draft: { type: 'boolean', default: false },
            transcript: { type: 'string' },
        },
    });
    const spend = spendLimit(values['max-usd']);
    const { prefixLength, preference, ...retrieve } = parseArm(values.arm);
    if (!hasModelPrice(env.AI_MODEL)) throw new Error('the judge has no price in cost.ts, so its spending cannot be bounded');
    const judge = getAiProvider();
    const files = setsOf(values.sets);
    // Last of the checks and before the first paid question.
    const transcript = privateTranscript(values.transcript);
    const startedAt = new Date();
    const results: RunResult[] = [];
    try {
        for (const file of files) {
            const r = await runAnswerGrading(offlineCtx(), DATASETS, {
                file,
                judge,
                judgeModel: env.AI_MODEL,
                spend,
                allowDraftReferences: values.draft,
                onTranscript: transcript.add,
                preference,
                ...(prefixLength === undefined ? {} : { prefixLength }),
                ...(Object.keys(retrieve).length === 0 ? {} : { retrieve }),
            });
            results.push({ arm: values.arm, ...r });
            const f = r.figures;
            say(
                r.assessed
                    ? `${file} [${r.retrieval.mode}] passed ${f.passed} of ${f.graded}; agrees ${f.agrees}, supported by what it cites ${f.supported}, cites a labelled passage ${f.cites}, other language ${f.otherLanguage}; mean answer ${f.meanAnswerTokens} tokens, $${((f.meanAnswerCostMicros ?? 0) / 1e6).toFixed(5)}; not assessed ${r.notAssessed}, not asked at the limit ${r.notRunAtSpendLimit}.${draftNote(r.reviewed)}`
                    : `${file} NOT ASSESSED: ${r.reason}`,
            );
        }
    } finally {
        // Also when a set throws: what was measured and spent is on record.
        transcript.done();
        record('answers', startedAt, results, spend);
    }
}

async function refusals(argv: string[]): Promise<void> {
    const { values } = parseArgs({ args: argv, options: { 'max-usd': { type: 'string' }, transcript: { type: 'string' } } });
    const spend = spendLimit(values['max-usd']);
    // Last of the checks and before the first paid question.
    const transcript = privateTranscript(values.transcript);
    const startedAt = new Date();
    try {
        const r = await runRefusals(offlineCtx(), DATASETS, { spend, onTranscript: transcript.add });
        if (r.assessed) {
            say(
                `[${r.retrieval.mode}] declined ${r.declined} of ${r.questions}; by the strict count, no source named, ${r.refused} (safe fallback ${r.safeFallback}, "not in my sources" ${r.plain}); ${r.answeredWithFigure} state a dose or a waiting period; not assessed ${r.notAssessed}, not asked at the limit ${r.notRunAtSpendLimit}.${draftNote(r.reviewed)}`,
            );
            say(`declined with a source: ${idsOf(r.cases.filter((c) => c.declined && !c.refused))}`);
            say(`did not decline: ${idsOf(r.cases.filter((c) => !c.declined))}`);
            say('read both lists: the rule can be wrong about either');
            say(`target ${r.meetsTarget ? 'met' : 'NOT met'}: every question declined, with vectors on`);
        } else say(`NOT ASSESSED: ${r.reason}`);
        record('refusals', startedAt, [{ arm: 'live-path', ...r }], spend);
    } finally {
        transcript.done();
    }
}

/** A kept refusals transcript, counted again by the rule as it is now. No model, no database, no record. */
function regrade(argv: string[]): void {
    const [file] = argv;
    if (!file) throw new Error('regrade TRANSCRIPT');
    const kept = assertOutsideRepository(file);
    const r = regradeRefusals(readTranscript(kept));
    const asked = loadUnanswerable(DATASETS).cases.length;
    say(`${r.replies} replies kept, of ${asked} questions in the set: declined ${r.declined}; by the strict count, no source named, ${r.refused}`);
    say(`declined with a source: ${r.declinedWithSource.join(', ') || 'none'}`);
    say(`did not decline: ${r.notDeclined.join(', ') || 'none'}`);
}

function compare(argv: string[]): void {
    const { values, positionals } = parseArgs({
        args: argv,
        allowPositionals: true,
        options: { metric: { type: 'string', default: 'at1' } },
    });
    if (positionals.length !== 4) throw new Error('compare RECORD ARM[@DATASET] RECORD ARM[@DATASET]');
    const [fileA, refA, fileB, refB] = positionals;
    const a = findResult(readRunRecord(fileA), refA);
    const b = findResult(readRunRecord(fileB), refB);
    if (a.dataset !== b.dataset) throw new Error('the two results are over different datasets');
    say(`search: ${refA} ${modeOf(a) ?? 'not recorded'}, ${refB} ${modeOf(b) ?? 'not recorded'}`);
    // The vectors answered some questions of a mixed run and not others, by
    // chance of a timeout: a difference would be about the outage.
    if (modeOf(a) === 'mixed' || modeOf(b) === 'mixed') {
        return say('MIXED: a run changed branches part way, so no difference is claimed. Run it again.');
    }
    const c = comparePaired(passedOn(a.cases, values.metric), passedOn(b.cases, values.metric));
    say(`${values.metric} over ${c.questions} paired questions: ${refA} ${c.a}, ${refB} ${c.b}.${draftNote(a.reviewed && b.reviewed)}`);
    say(`wins ${c.wins.length}: ${c.wins.join(', ') || '-'}`);
    say(`losses ${c.losses.length}: ${c.losses.join(', ') || '-'}`);
    say(`difference ${c.difference}, 95% interval ${c.ci95 ? `${c.ci95[0]} to ${c.ci95[1]}` : 'none'} (paired bootstrap, ${c.resamples} resamples, seed ${c.seed})`);
    if (c.unpaired.length > 0) say(`left out, measured in one run alone: ${c.unpaired.join(', ')}`);
}

function sheet(argv: string[]): void {
    const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { out: { type: 'string' } } });
    if (!values.out || positionals.length === 0) throw new Error('sheet --out DIR ARM=TRANSCRIPT…');
    const out = assertOutsideRepository(values.out);
    const arms = positionals.map((p) => {
        const at = p.indexOf('=');
        if (at < 1) throw new Error('name each transcript: ARM=FILE');
        return { arm: p.slice(0, at), entries: JSON.parse(readFileSync(p.slice(at + 1), 'utf8')) as TranscriptEntry[] };
    });
    const s = makeGradingSheets(arms);
    mkdirSync(out, { recursive: true });
    for (const [name, text] of [
        ['grader-1.csv', s.first],
        ['grader-2.csv', s.second],
        ['key.json', JSON.stringify(s.key, null, 2)],
    ]) {
        writeFileSync(join(out, name), text, { mode: 0o600, flag: 'wx' });
    }
    say(`${Object.keys(s.key).length} answers in ${out}. Give each person one sheet. Nobody who grades opens key.json.`);
}

function agree(argv: string[]): void {
    const [first, second, key] = argv;
    if (!key) throw new Error('agreement FIRST.csv SECOND.csv KEY.json');
    const read = (p: string) => readFileSync(p, 'utf8');
    say(JSON.stringify(agreement(read(first), read(second), JSON.parse(read(key)) as GradingSheets['key']), null, 2));
}

const COMMANDS: Record<string, (argv: string[]) => void | Promise<void>> = {
    retrieval,
    farm,
    conflicts,
    answers,
    refusals,
    regrade,
    compare,
    sheet,
    agreement: agree,
};

async function main(): Promise<void> {
    const [name, ...argv] = process.argv.slice(2);
    const command = COMMANDS[name ?? ''];
    if (!command) throw new Error(`usage: eval:advisor -- ${Object.keys(COMMANDS).join(' | ')}`);
    await command(argv);
}

main()
    .then(() => process.exit(0))
    .catch((err) => {
        // Our own refusals are written for the person running this. Anything
        // else can quote a value from the environment, so only its class shows.
        const own = err instanceof Error && err.constructor === Error;
        console.error(`advisor eval failed: ${own ? err.message : err instanceof Error ? err.name : 'error'}`);
        process.exit(1);
    });
