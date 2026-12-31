/**
 * One JSON record per evaluation run, kept in git under `docs/reasoning/runs/`.
 *
 * A figure in a document cannot be compared with the next one. A record can:
 * it holds the app revision, how retrieval ran, the models, what was spent and
 * each question's result by id. It never holds a question, an answer, a
 * passage or an error message (`assertNoFreeText`).
 */
import { execFileSync } from 'child_process';
import { lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'path';
import { embeddingBackendConfigured, embeddingCacheIdentity } from '@/app-layer/ai/provider';
import { env } from '@/env';

export type RunKind = 'retrieval' | 'answers' | 'refusals' | 'farm' | 'conflicts';

export interface RunRecord {
    format: 'advisor-eval-run/1';
    kind: RunKind;
    startedAt: string;
    finishedAt: string;
    /** The commit measured, and whether the checkout had uncommitted changes. */
    appRevision: string;
    uncommittedChanges: boolean;
    /** What the vectors came from; null when every question was searched by keyword alone. */
    embedding: { backend: string; model: string; revision: string | null; queryPrefix: string; passagePrefix: string } | null;
    /** Null for a run that calls no paid model. */
    spend: { limitUsd: number; spentUsd: number; stoppedAtLimit: boolean } | null;
    results: RunResult[];
}

/** One arm over one dataset. `cases` pairs two results question by question. */
export interface RunResult {
    /** Names the arm within the record: `compare` picks by it. */
    arm: string;
    dataset: string;
    /** False: the questions or references are drafts nobody has reviewed. */
    reviewed: boolean;
    cases: ReadonlyArray<{ id: string }>;
    [figure: string]: unknown;
}

const git = (args: string[]) => execFileSync('git', args, { encoding: 'utf8' }).trim();

/** `usedVectors`: a service nothing was embedded with is not what a run measured. */
export function newRunRecord(
    kind: RunKind,
    startedAt: Date,
    usedVectors: boolean,
): Omit<RunRecord, 'finishedAt' | 'results' | 'spend'> {
    const id = usedVectors && embeddingBackendConfigured() ? embeddingCacheIdentity() : null;
    return {
        format: 'advisor-eval-run/1',
        kind,
        startedAt: startedAt.toISOString(),
        appRevision: git(['rev-parse', 'HEAD']),
        uncommittedChanges: git(['status', '--porcelain', '--', 'src', 'scripts']).length > 0,
        embedding: id && {
            backend: id.backend,
            model: id.model,
            revision: id.revision,
            queryPrefix: id.queryPrefix,
            passagePrefix: env.AI_EMBED_PASSAGE_PREFIX ?? '',
        },
    };
}

/** Every text that must not be in a record. Short ones are skipped: a word can be an id. */
export function assertNoFreeText(record: unknown, texts: Iterable<string>): void {
    const json = JSON.stringify(record);
    for (const text of texts) {
        const probe = JSON.stringify(text.trim()).slice(1, -1);
        if (probe.length >= 20 && json.includes(probe)) {
            throw new Error('a run record may not hold a question, an answer or a passage');
        }
    }
}

/** Writes the record as a new file and returns its path. Never overwrites one. */
export function writeRunRecord(dir: string, record: RunRecord): string {
    mkdirSync(dir, { recursive: true });
    const base = `${record.startedAt.slice(0, 10)}-${record.kind}-${record.appRevision.slice(0, 9)}`;
    const text = JSON.stringify(record, null, 2) + '\n';
    for (let n = 1; ; n++) {
        const path = join(dir, n === 1 ? `${base}.json` : `${base}-${n}.json`);
        if (createFile(path, text)) return path;
    }
}

/** Creates a file in one step and says whether it did: false when one is already there. */
function createFile(path: string, text: string, mode?: number): boolean {
    try {
        writeFileSync(path, text, { flag: 'wx', mode });
        return true;
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
        throw err;
    }
}

export function readRunRecord(path: string): RunRecord {
    const record = JSON.parse(readFileSync(path, 'utf8')) as RunRecord;
    if (record.format !== 'advisor-eval-run/1') throw new Error('not an evaluation run record');
    return record;
}

/** A result by `arm@dataset`, or by arm alone when the record holds one such. */
export function findResult(record: RunRecord, ref: string): RunResult {
    const [arm, dataset] = ref.split('@');
    const hits = record.results.filter((r) => r.arm === arm && (dataset === undefined || r.dataset === dataset));
    if (hits.length === 1) return hits[0];
    const known = record.results.map((r) => `${r.arm}@${r.dataset}`).join(', ');
    throw new Error(`${hits.length === 0 ? 'no' : 'more than one'} result "${ref}" in the record. It holds: ${known}`);
}

/** Which search a result was measured on: `hybrid`, `keyword-only`, `mixed`, or null. */
export function modeOf(r: RunResult): string | null {
    return ((r.mode ?? (r.retrieval as { mode?: unknown } | undefined)?.mode) as string | undefined) ?? null;
}

/** The path with every link followed, for a file that may not exist yet. */
function whereItLands(path: string): string {
    if (lstatSync(path, { throwIfNoEntry: false })) {
        try {
            return realpathSync(path);
        } catch {
            throw new Error(`${path} is a link that leads nowhere: name the file itself`);
        }
    }
    const up = dirname(path);
    return up === path ? path : join(whereItLands(up), basename(path));
}

/** Answers are kept out of git: a private file must sit outside the checkout. */
export function assertOutsideRepository(path: string): string {
    const full = resolve(path);
    const rel = relative(realpathSync(git(['rev-parse', '--show-toplevel'])), whereItLands(full));
    // «..kept.json» is a name, not the way out.
    if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`)) {
        throw new Error('this file holds answers and must be written outside the repository');
    }
    return full;
}

/**
 * Claims the file a paid run will write its answers to, BEFORE anything is
 * paid for: a missing folder is made and an existing file refused while the
 * run is still free. The file is private and starts as an empty list.
 */
export function reserveTranscript(path: string): string {
    const full = assertOutsideRepository(path);
    mkdirSync(dirname(full), { recursive: true });
    if (!createFile(full, '[]\n', 0o600)) throw new Error(`${full} already exists: name a new transcript file`);
    return full;
}
