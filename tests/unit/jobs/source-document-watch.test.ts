/**
 * The citation watch — #3146, first slice of the server half of agrent-ios#639.
 *
 * The fetch is INJECTED and Prisma is a small IN-MEMORY STORE rather than a
 * call recorder, because the properties under test are about what SURVIVES
 * between runs: a flag must be sticky, must not re-stamp its date, and must
 * never consume the baseline it was raised against. A `jest.fn()` that only
 * records calls cannot express "and the second run saw what the first one
 * wrote", which is where every one of those properties lives.
 *
 * The write SHAPE is asserted too, directly — that an update flagging a change
 * carries no `sha256` key at all. That is the one assertion a reader should
 * check first: it is what "flag rather than silently overwrite" means in code,
 * and it is invisible in the returned counts.
 */
interface Row {
    id: string;
    url: string;
    hashBasis: string;
    changeCount: number;
    notifiedAt: Date | null;
    citation: string;
    publisher: string;
    series: string | null;
    sha256: string;
    bytes: number;
    contentType: string | null;
    firstSeenAt: Date;
    lastCheckedAt: Date | null;
    lastStatus: string | null;
    changedAt: Date | null;
    changedSha256: string | null;
    changedBytes: number | null;
}

const store = new Map<string, Row>();
/** Every `data` object handed to `update`, in order — for shape assertions. */
const updates: { id: string; data: Record<string, unknown> }[] = [];
let nextId = 0;

/** The address the alert goes to; per-test, via the Proxy below. */
let notifyEmail: string | undefined = 'watch@inflect.bg';
/** Every `sendEmail` call, so a send can be asserted and made to fail. */
// Untyped on purpose: the mock factory forwards with a spread, and a
// single-parameter signature here fails `tsc` with TS2556 even though
// jest runs it happily — the project typecheck is what caught it.
const sendEmail = jest.fn();

jest.mock('@/lib/mailer', () => ({ sendEmail: (...a: unknown[]) => sendEmail(...a) }));

jest.mock('@/env', () => {
    // A PROXY over the real env, never a spread: `@t3-oss/env-nextjs` is a
    // Proxy with ZERO own keys, so `{ ...actual.env, X }` produces an EMPTY
    // env — every variable reads `undefined` and Prisma falls back to port
    // 5432. Measured in p5-8-triage-alert and recorded in CLAUDE.md.
    const actual = jest.requireActual('@/env') as { env: Record<string, unknown> };
    return {
        ...actual,
        env: new Proxy(actual.env, {
            get(target, prop, receiver) {
                if (prop === 'MZH_WATCH_NOTIFY_EMAIL') return notifyEmail;
                return Reflect.get(target, prop, receiver);
            },
        }),
    };
});

jest.mock('@/lib/prisma', () => ({
    prisma: {
        sourceDocumentWatch: {
            findMany: async ({
                where,
                take,
            }: {
                where: { url?: { in: string[] }; changedAt?: unknown; notifiedAt?: null };
                take?: number;
            }) => {
                // `take` is asserted rather than ignored: a bound nothing
                // checks is a bound that can be deleted without a test failing.
                expect(typeof take).toBe('number');
                // TWO queries reach this double and they are told apart by
                // their SHAPE, never guessed at: the per-run read of the cited
                // URLs, and #3500's send queue (flagged AND never announced).
                // Answering one with the other's rows is how a branch ends up
                // tested by accident — the same trap the notifier's `gh` stub
                // records for three probes behind one filter.
                if (where.url) {
                    return [...store.values()].filter((r) => where.url!.in.includes(r.url));
                }
                expect(where.changedAt).toEqual({ not: null });
                expect(where.notifiedAt).toBeNull();
                return [...store.values()].filter((r) => r.changedAt !== null && r.notifiedAt == null);
            },
            updateMany: async ({
                where,
                data,
            }: {
                where: { id: { in: string[] } };
                data: Record<string, unknown>;
            }) => {
                let count = 0;
                for (const row of store.values()) {
                    if (!where.id.in.includes(row.id)) continue;
                    Object.assign(row, data);
                    count += 1;
                }
                return { count };
            },
            create: async ({ data }: { data: Partial<Row> }) => {
                const row = {
                    id: `w${++nextId}`,
                    firstSeenAt: new Date(),
                    changedAt: null,
                    changedSha256: null,
                    changedBytes: null,
                    // The COLUMN defaults, so a row minted here matches one
                    // minted by the migration against existing data — which is
                    // the state the re-baseline branch has to handle (#3500).
                    hashBasis: 'bytes',
                    changeCount: 0,
                    notifiedAt: null,
                    ...data,
                } as Row;
                store.set(row.url, row);
                return row;
            },
            update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
                updates.push({ id: where.id, data });
                const row = [...store.values()].find((r) => r.id === where.id);
                if (!row) throw new Error(`no row ${where.id}`);
                // `{ increment: n }` is Prisma's atomic update, and a double
                // that assigned the object verbatim would store `{increment:1}`
                // where a number belongs — then every assertion about the
                // counter would be about the wrong type and pass or fail for
                // the wrong reason.
                for (const [k, v] of Object.entries(data)) {
                    if (v && typeof v === 'object' && 'increment' in (v as object)) {
                        const by = (v as { increment: number }).increment;
                        (row as unknown as Record<string, number>)[k] =
                            ((row as unknown as Record<string, number>)[k] ?? 0) + by;
                    } else {
                        (row as unknown as Record<string, unknown>)[k] = v;
                    }
                }
                return row;
            },
            count: async ({ where }: { where: { changedAt: { not: null } } }) => {
                expect(where.changedAt).toEqual({ not: null });
                return [...store.values()].filter((r) => r.changedAt !== null).length;
            },
        },
    },
}));

const cited = jest.fn();
jest.mock('@/lib/agro/calendar/load', () => ({
    citedSourceUrls: () => cited(),
}));

const warn = jest.fn();
const error = jest.fn();
const info = jest.fn();
jest.mock('@/lib/observability/logger', () => ({
    logger: {
        warn: (...a: unknown[]) => warn(...a),
        info: (...a: unknown[]) => info(...a),
        // `error` was absent until #3500 and the first failed-send test died
        // on `logger.error is not a function` rather than on its assertion. An
        // incomplete double is a double that cannot express the path it is
        // mocking.
        error: (...a: unknown[]) => error(...a),
    },
}));

import { createHash } from 'node:crypto';

import {
    runSourceDocumentWatch,
    seriesForCitation,
    SERIES_BY_CITATION_PREFIX,
} from '@/app-layer/jobs/source-document-watch';

const sha = (s: string) => createHash('sha256').update(Buffer.from(s)).digest('hex');

const OA = { key: 'mzh-oa-2026-09-02', publisher: 'МЗХ', url: 'https://www.mzh.government.bg/oa.pdf' };
const TK = { key: 'mzh-tk-wine-2026', publisher: 'МЗХ', url: 'https://www.mzh.government.bg/tk.pdf' };
const KWS = { key: 'kws-rapeseed-2024', publisher: 'KWS', url: 'https://mediamaster.kws.com/r.pdf' };

/** Serve named bodies per URL; a URL mapped to `null` is unreachable. */
function bodies(map: Record<string, string | null>, contentType = 'application/pdf') {
    return {
        fetchImpl: (async (url: string) => {
            const body = map[String(url)];
            if (body === null || body === undefined) throw new Error('ETIMEDOUT');
            const buf = Buffer.from(body);
            return {
                ok: true,
                status: 200,
                headers: new Headers({ 'content-type': contentType }),
                arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
            } as unknown as Response;
        }) as never,
    };
}

beforeEach(() => {
    store.clear();
    updates.length = 0;
    nextId = 0;
    cited.mockReset();
    warn.mockReset();
    info.mockReset();
    error.mockReset();
    // `mockReset`, not `clearAllMocks`: a test that installs a REJECTING
    // implementation would otherwise poison every later test in the file,
    // because clearing calls does not clear implementations.
    sendEmail.mockReset();
    sendEmail.mockResolvedValue(undefined);
    notifyEmail = 'watch@inflect.bg';
});

describe('seriesForCitation', () => {
    it('classifies from the citation key, and refuses to guess', () => {
        expect(seriesForCitation('mzh-oa-2026-09-02')).toBe('operativen-analiz');
        expect(seriesForCitation('mzh-tk-wine-2026')).toBe('technology-card');
        expect(seriesForCitation('mzh-ip-2024')).toBe('integrated-production');
        expect(seriesForCitation('kws-rapeseed-2024')).toBeNull();
        expect(seriesForCitation('mzh-something-new')).toBeNull();
    });

    it('covers every citation the REAL calendar dataset carries today', () => {
        // Derived from the dataset, not from a list here: a new МЗХ series
        // cited by the calendar shows up as an unclassified key rather than
        // being silently labelled. The real module is required directly
        // because this file mocks it for every other test.
        const actual = jest.requireActual<typeof import('@/lib/agro/calendar/load')>(
            '@/lib/agro/calendar/load',
        );
        const all = actual.citedSourceUrls();
        const unclassified = all.filter((c) => seriesForCitation(c.key) === null);

        // [source-document-watch] cited=13 classified=12 unclassified=1
        console.log(
            `[source-document-watch] cited=${all.length} classified=${all.length - unclassified.length} unclassified=${unclassified.map((c) => c.key).join(',') || 'none'}`,
        );

        expect(all.length).toBeGreaterThanOrEqual(13);
        // The single unclassified citation today is the non-МЗХ seed sheet.
        // A FLOOR on what is classified, so an extraction that stopped
        // matching fails instead of passing over nothing.
        expect(all.length - unclassified.length).toBeGreaterThanOrEqual(12);
        expect(unclassified.every((c) => c.publisher !== 'МЗХ')).toBe(true);
    });

    it('CONTROL — the prefix table is non-empty, so the classifier can classify', () => {
        // Without this, an emptied table makes every assertion above about
        // `null` pass for the wrong reason.
        expect(SERIES_BY_CITATION_PREFIX.length).toBeGreaterThanOrEqual(3);
    });
});

describe('runSourceDocumentWatch', () => {
    it('mints a baseline row per citation on the first run', async () => {
        cited.mockReturnValue([OA, KWS]);
        const r = await runSourceDocumentWatch(bodies({ [OA.url]: 'a', [KWS.url]: 'b' }));

        expect(r).toMatchObject({ verdict: 'clean', watched: 2, firstSeen: 2, unchanged: 0, changed: 0 });
        expect(store.get(OA.url)).toMatchObject({
            citation: OA.key,
            publisher: 'МЗХ',
            series: 'operativen-analiz',
            sha256: sha('a'),
            bytes: 1,
            lastStatus: 'ok',
            changedAt: null,
        });
        // The non-МЗХ citation is stored with a null series, never a guess.
        expect(store.get(KWS.url)!.series).toBeNull();
        expect(r.unclassified).toEqual([KWS.key]);
    });

    it('a second run over identical bytes reports `unchanged`, not a change', async () => {
        cited.mockReturnValue([OA]);
        const served = bodies({ [OA.url]: 'a' });
        await runSourceDocumentWatch(served);
        const r = await runSourceDocumentWatch(served);

        expect(r).toMatchObject({ verdict: 'clean', unchanged: 1, changed: 0, firstSeen: 0 });
    });

    it('FLAGS a changed document and LEAVES the baseline hash alone', async () => {
        cited.mockReturnValue([OA]);
        await runSourceDocumentWatch(bodies({ [OA.url]: 'a' }));
        updates.length = 0;

        const r = await runSourceDocumentWatch(bodies({ [OA.url]: 'revised' }));

        expect(r).toMatchObject({ verdict: 'changed', changed: 1, flaggedTotal: 1 });
        const row = store.get(OA.url)!;
        expect(row.sha256).toBe(sha('a')); // the baseline SURVIVES
        expect(row.changedSha256).toBe(sha('revised'));
        expect(row.changedBytes).toBe('revised'.length);
        expect(row.changedAt).toBeInstanceOf(Date);

        // The shape assertion: the flagging update must not carry `sha256` at
        // all. Asserting only the stored value would still pass if the code
        // wrote the SAME hash back, and would not survive a refactor that
        // started writing it.
        const flagging = updates.find((u) => 'changedSha256' in u.data)!;
        expect(flagging).toBeDefined();
        expect(Object.keys(flagging.data)).not.toContain('sha256');
        expect(Object.keys(flagging.data)).not.toContain('bytes');
    });

    it('a standing flag is NOT re-stamped by the next run over the same bytes', async () => {
        // Otherwise one revision reads as a fresh incident every day, and the
        // date a reviewer needs — when it FIRST changed — is lost.
        cited.mockReturnValue([OA]);
        await runSourceDocumentWatch(bodies({ [OA.url]: 'a' }));
        await runSourceDocumentWatch(bodies({ [OA.url]: 'revised' }));
        const firstFlaggedAt = store.get(OA.url)!.changedAt!;

        const r = await runSourceDocumentWatch(bodies({ [OA.url]: 'revised' }));

        expect(r).toMatchObject({ verdict: 'clean', alreadyFlagged: 1, changed: 0, flaggedTotal: 1 });
        expect(store.get(OA.url)!.changedAt!.getTime()).toBe(firstFlaggedAt.getTime());
    });

    // ── the hash basis, and the re-baseline it exists for (#3500) ─────────

    it('a row whose basis differs is RE-BASELINED, not reported as changed', async () => {
        // The deploy case. Every pre-existing row was hashed over BYTES; a
        // page now hashes over TEXT, so the stored hash cannot be compared
        // with the new one. Reporting that as a revision would have flagged
        // all nineteen cited documents on the first run after this shipped —
        // and the ABSENCE of exactly that artefact is what let the 0-of-14
        // PDFs against 5-of-5 HTML pages be read as a real signal.
        cited.mockReturnValue([OA]);
        await runSourceDocumentWatch(bodies({ [OA.url]: '<p>a</p>' }));
        // Force the pre-migration state: a byte-basis row, as the column
        // default gives every row that existed before this change.
        const row = store.get(OA.url)!;
        row.hashBasis = 'bytes';
        row.sha256 = sha('<p>a</p>');
        updates.length = 0;

        const r = await runSourceDocumentWatch(bodies({ [OA.url]: '<p>a</p>' }, 'text/html'));

        expect(r).toMatchObject({ rebaselined: 1, changed: 0 });
        const after = store.get(OA.url)!;
        expect(after.hashBasis).toBe('text');
        // The baseline MOVED, which is the one branch that is allowed to move
        // it: the old hash answers a question nobody is asking any more.
        expect(after.sha256).not.toBe(sha('<p>a</p>'));
        expect(after.lastStatus).toBe('rebaselined');
        // And the counter is untouched: nothing about the document changed,
        // only the question being asked of it.
        expect(after.changeCount).toBe(0);
    });

    it('a re-baseline CLEARS a flag computed on the old basis', async () => {
        // A standing flag was a byte-hash verdict. Under the new basis it says
        // nothing about the document, and leaving it set would hand a reviewer
        // an incident whose evidence is incomparable.
        cited.mockReturnValue([OA]);
        await runSourceDocumentWatch(bodies({ [OA.url]: '<p>a</p>' }));
        await runSourceDocumentWatch(bodies({ [OA.url]: '<p>revised</p>' }));
        expect(store.get(OA.url)!.changedAt).toBeInstanceOf(Date);
        store.get(OA.url)!.hashBasis = 'bytes';

        const r = await runSourceDocumentWatch(bodies({ [OA.url]: '<p>revised</p>' }, 'text/html'));

        expect(r).toMatchObject({ rebaselined: 1 });
        expect(store.get(OA.url)!.changedAt).toBeNull();
        expect(store.get(OA.url)!.changedSha256).toBeNull();
    });

    it('a basis change happens ONCE, then the row compares normally', async () => {
        // A persistently non-zero `rebaselined` would mean the basis is being
        // recomputed differently run to run, which is its own defect — so the
        // second run must be an ordinary `unchanged`.
        cited.mockReturnValue([OA]);
        await runSourceDocumentWatch(bodies({ [OA.url]: '<p>a</p>' }));
        store.get(OA.url)!.hashBasis = 'bytes';
        await runSourceDocumentWatch(bodies({ [OA.url]: '<p>a</p>' }, 'text/html'));

        const r = await runSourceDocumentWatch(bodies({ [OA.url]: '<p>a</p>' }, 'text/html'));

        expect(r).toMatchObject({ rebaselined: 0, unchanged: 1, changed: 0 });
    });

    it('`changeCount` counts repeat revisions, which `changedAt` deliberately cannot', async () => {
        // `changedAt` holds the FIRST change and is not re-stamped for a
        // change already flagged — right, and it is why a document changing on
        // every run looked identical in the table to one that changed once.
        // #3500 took three `curl`s to establish what this counter shows.
        cited.mockReturnValue([OA]);
        await runSourceDocumentWatch(bodies({ [OA.url]: 'a' }));
        await runSourceDocumentWatch(bodies({ [OA.url]: 'r1' }));
        await runSourceDocumentWatch(bodies({ [OA.url]: 'r2' }));
        await runSourceDocumentWatch(bodies({ [OA.url]: 'r3' }));

        expect(store.get(OA.url)!.changeCount).toBe(3);
        // A number, not Prisma's `{ increment: 1 }` object — the double honours
        // the atomic form, so this also asserts the double is faithful.
        expect(typeof store.get(OA.url)!.changeCount).toBe('number');
    });

    it('a repeat of an ALREADY-flagged change does not advance the counter', async () => {
        // Otherwise the counter measures runs rather than revisions, which is
        // the same conflation `changedAt` avoids.
        cited.mockReturnValue([OA]);
        await runSourceDocumentWatch(bodies({ [OA.url]: 'a' }));
        await runSourceDocumentWatch(bodies({ [OA.url]: 'revised' }));
        await runSourceDocumentWatch(bodies({ [OA.url]: 'revised' }));
        await runSourceDocumentWatch(bodies({ [OA.url]: 'revised' }));

        expect(store.get(OA.url)!.changeCount).toBe(1);
    });

    it('a SECOND distinct revision moves the flag forward', async () => {
        cited.mockReturnValue([OA]);
        await runSourceDocumentWatch(bodies({ [OA.url]: 'a' }));
        await runSourceDocumentWatch(bodies({ [OA.url]: 'revised' }));
        const r = await runSourceDocumentWatch(bodies({ [OA.url]: 'revised again' }));

        expect(r).toMatchObject({ verdict: 'changed', changed: 1 });
        expect(store.get(OA.url)!.changedSha256).toBe(sha('revised again'));
        expect(store.get(OA.url)!.sha256).toBe(sha('a'));
    });

    it('a document reverted to its baseline CLEARS the flag', async () => {
        cited.mockReturnValue([OA]);
        await runSourceDocumentWatch(bodies({ [OA.url]: 'a' }));
        await runSourceDocumentWatch(bodies({ [OA.url]: 'revised' }));
        expect(store.get(OA.url)!.changedAt).not.toBeNull();

        const r = await runSourceDocumentWatch(bodies({ [OA.url]: 'a' }));

        expect(r).toMatchObject({ verdict: 'clean', unchanged: 1, flaggedTotal: 0 });
        const row = store.get(OA.url)!;
        expect(row.changedAt).toBeNull();
        expect(row.changedSha256).toBeNull();
        expect(row.changedBytes).toBeNull();
    });

    it('`unreachable` when NOTHING could be read — never `clean`', async () => {
        // This is the verdict that exists so a total outage cannot read as
        // "every citation still holds".
        cited.mockReturnValue([OA, TK]);
        const r = await runSourceDocumentWatch(bodies({ [OA.url]: null, [TK.url]: null }));

        expect(r.verdict).toBe('unreachable');
        expect(r.changed).toBe(0);
        expect(r.failures).toHaveLength(2);
        expect(r.failures.map((f) => f.citation).sort()).toEqual([OA.key, TK.key].sort());
    });

    it('`partial` when some were read and some were not', async () => {
        cited.mockReturnValue([OA, TK]);
        const r = await runSourceDocumentWatch(bodies({ [OA.url]: 'a', [TK.url]: null }));

        expect(r).toMatchObject({ verdict: 'partial', firstSeen: 1 });
        expect(r.failures).toHaveLength(1);
    });

    it('a failure does NOT mint a row — a baseline must be bytes we read', async () => {
        // An invented baseline would make the next SUCCESSFUL run look like a
        // change, which is a false alarm manufactured by the watcher itself.
        cited.mockReturnValue([OA]);
        await runSourceDocumentWatch(bodies({ [OA.url]: null }));

        expect(store.size).toBe(0);
        expect(updates).toHaveLength(0);
    });

    it('a failure on an EXISTING row records the attempt without touching the hash', async () => {
        cited.mockReturnValue([OA]);
        await runSourceDocumentWatch(bodies({ [OA.url]: 'a' }));
        const r = await runSourceDocumentWatch(bodies({ [OA.url]: null }));

        expect(r.verdict).toBe('unreachable');
        const row = store.get(OA.url)!;
        expect(row.sha256).toBe(sha('a'));
        expect(row.lastStatus).toBe('unreachable');
        expect(row.lastCheckedAt).toBeInstanceOf(Date);
    });

    it('an EMPTY citation list is `no-citations`, not `clean`', async () => {
        // A count of zero over an empty population satisfies "nothing
        // changed" vacuously. The denominator is what separates them.
        cited.mockReturnValue([]);
        const r = await runSourceDocumentWatch(bodies({}));

        expect(r).toMatchObject({ verdict: 'no-citations', watched: 0, changed: 0 });
        expect(warn).toHaveBeenCalledWith(
            'source_document_watch.no_citations',
            expect.objectContaining({ watched: 0 }),
        );
    });

    it('the reading carries the DENOMINATOR beside every figure', async () => {
        cited.mockReturnValue([OA, TK]);
        await runSourceDocumentWatch(bodies({ [OA.url]: 'a', [TK.url]: 'b' }));

        expect(info).toHaveBeenCalledWith(
            'source_document_watch.reading',
            expect.objectContaining({
                component: 'source-document-watch',
                verdict: 'clean',
                watched: 2,
                firstSeen: 2,
                flaggedTotal: 0,
            }),
        );
    });

    it('a change logs at WARN, so it is not buried in an info stream', async () => {
        cited.mockReturnValue([OA]);
        await runSourceDocumentWatch(bodies({ [OA.url]: 'a' }));
        warn.mockReset();
        await runSourceDocumentWatch(bodies({ [OA.url]: 'revised' }));

        expect(warn).toHaveBeenCalledWith(
            'source_document_watch.reading',
            expect.objectContaining({ verdict: 'changed', changed: 1 }),
        );
        expect(info).not.toHaveBeenCalledWith(
            'source_document_watch.reading',
            expect.objectContaining({ verdict: 'changed' }),
        );
    });

    // ── the revision reaches a person (#3500) ─────────────────────────────

    it('EMAILS a newly flagged revision — the defect this closes', async () => {
        // For 23 days five documents were flagged as revised and nobody was
        // told. The row noticed; nothing read it.
        cited.mockReturnValue([OA]);
        await runSourceDocumentWatch(bodies({ [OA.url]: 'a' }));

        const r = await runSourceDocumentWatch(bodies({ [OA.url]: 'revised' }));

        expect(r).toMatchObject({ changed: 1, notified: 1, mail: 'sent' });
        expect(sendEmail).toHaveBeenCalledTimes(1);
        const msg = sendEmail.mock.calls[0]![0] as { to: string; text: string; purpose: string };
        expect(msg.to).toBe('watch@inflect.bg');
        // Its OWN purpose, not the discovery job's: a new publication is news,
        // a revised citation means a published figure may no longer be
        // supported. One purpose for both would make them indistinguishable in
        // the outbound log.
        expect(msg.purpose).toBe('mzh-watch');
        // The URL has to be IN the mail — an alert that says "something
        // changed" sends the reader back to the database.
        expect(msg.text).toContain(OA.url);
    });

    it('a flag is announced ONCE, not every day it stands', async () => {
        // The `alreadyFlagged` branch keeps the flag from being re-stamped;
        // this keeps it from being re-sent. Otherwise the alert becomes daily
        // noise about one revision — the cry-wolf ending, and the reason this
        // was built after the hash fix rather than before it.
        cited.mockReturnValue([OA]);
        await runSourceDocumentWatch(bodies({ [OA.url]: 'a' }));
        await runSourceDocumentWatch(bodies({ [OA.url]: 'revised' }));
        sendEmail.mockClear();

        const r = await runSourceDocumentWatch(bodies({ [OA.url]: 'revised' }));

        expect(r).toMatchObject({ alreadyFlagged: 1, notified: 0, mail: 'none' });
        expect(sendEmail).not.toHaveBeenCalled();
    });

    it('a FAILED send is retried on the next run, and nothing is stamped', async () => {
        // The whole reason `notifiedAt` exists. The `alreadyFlagged` branch
        // does not re-flag a standing change, so without a notification mark a
        // failed send would never be attempted again — and the revision would
        // sit flagged and silent, which is the defect this alert closes,
        // reintroduced one layer up.
        cited.mockReturnValue([OA]);
        await runSourceDocumentWatch(bodies({ [OA.url]: 'a' }));
        sendEmail.mockRejectedValueOnce(new Error('SMTP 421'));

        const first = await runSourceDocumentWatch(bodies({ [OA.url]: 'revised' }));
        expect(first).toMatchObject({ changed: 1, notified: 0, mail: 'failed' });
        expect(store.get(OA.url)!.notifiedAt).toBeNull();
        // And it is LOUD. A send that fails silently is the same silence this
        // alert exists to end, one layer out.
        expect(error).toHaveBeenCalledWith(
            'source-document-watch.send_failed',
            expect.objectContaining({ unannounced: 1 }),
        );

        // The next run finds it in the queue even though it was not flagged
        // again — the flag is standing, the notification is not.
        const second = await runSourceDocumentWatch(bodies({ [OA.url]: 'revised' }));
        expect(second).toMatchObject({ alreadyFlagged: 1, notified: 1, mail: 'sent' });
        expect(store.get(OA.url)!.notifiedAt).toBeInstanceOf(Date);
    });

    it('an UNSET address stamps nothing, and says `unconfigured` not `none`', async () => {
        // P5.8's rule. If the unconfigured branch marked rows notified, then
        // configuring the address correctly would silently skip every revision
        // that had accumulated beforehand.
        //
        // And the two verdicts must stay distinct: `unconfigured` is an
        // operator action outstanding, `none` is a healthy quiet day, and
        // collapsing them is how a missing address reads as "nothing to
        // report" for weeks.
        cited.mockReturnValue([OA]);
        await runSourceDocumentWatch(bodies({ [OA.url]: 'a' }));
        notifyEmail = undefined;

        const r = await runSourceDocumentWatch(bodies({ [OA.url]: 'revised' }));

        expect(r).toMatchObject({ changed: 1, notified: 0, mail: 'unconfigured' });
        expect(sendEmail).not.toHaveBeenCalled();
        expect(store.get(OA.url)!.notifiedAt).toBeNull();

        // Configuring it later announces the revision that accumulated.
        notifyEmail = 'watch@inflect.bg';
        const later = await runSourceDocumentWatch(bodies({ [OA.url]: 'revised' }));
        expect(later).toMatchObject({ notified: 1, mail: 'sent' });
    });

    it('a quiet run reports `none`, which is NOT the same as unconfigured', async () => {
        cited.mockReturnValue([OA]);
        await runSourceDocumentWatch(bodies({ [OA.url]: 'a' }));
        sendEmail.mockClear();

        const r = await runSourceDocumentWatch(bodies({ [OA.url]: 'a' }));

        expect(r).toMatchObject({ unchanged: 1, notified: 0, mail: 'none' });
        expect(sendEmail).not.toHaveBeenCalled();
    });

    it('a REVERTED document is announced again if it changes a second time', async () => {
        // `notifiedAt` is cleared with the flag, so a later revision of the
        // same document is news again rather than being treated as already
        // told. Without that clear, a document that was revised, reverted and
        // revised again would be announced once in its lifetime.
        cited.mockReturnValue([OA]);
        await runSourceDocumentWatch(bodies({ [OA.url]: 'a' }));
        await runSourceDocumentWatch(bodies({ [OA.url]: 'revised' }));
        await runSourceDocumentWatch(bodies({ [OA.url]: 'a' }));       // reverted
        expect(store.get(OA.url)!.notifiedAt).toBeNull();
        sendEmail.mockClear();

        const r = await runSourceDocumentWatch(bodies({ [OA.url]: 'revised-again' }));

        expect(r).toMatchObject({ changed: 1, notified: 1, mail: 'sent' });
        expect(sendEmail).toHaveBeenCalledTimes(1);
    });

    it('the mail names the publisher and the change COUNT, in Bulgarian', async () => {
        // The owner's language — `RECIPIENT_FALLBACK_LOCALE`, not
        // `DEFAULT_LOCALE`, which is `en` and documented for unauthenticated
        // surfaces. And the count is there because a document revised every
        // run reads very differently from one revised once.
        cited.mockReturnValue([OA]);
        await runSourceDocumentWatch(bodies({ [OA.url]: 'a' }));
        await runSourceDocumentWatch(bodies({ [OA.url]: 'r1' }));
        await runSourceDocumentWatch(bodies({ [OA.url]: 'r2' }));

        const last = sendEmail.mock.calls.at(-1)![0] as { subject: string; text: string };
        expect(last.text).toContain(OA.publisher);
        // Bulgarian copy, not a key path: `translateFor` returns the KEY when
        // it is missing, which is #2958's class — an Art 17 statement
        // delivered reading `statementOfReasons.action.CONTENT_AUTO_HIDDEN`.
        expect(last.subject).not.toContain('mzhWatch.');
        expect(last.text).not.toContain('mzhWatch.');
        expect(last.text).toMatch(/[\u0400-\u04FF]/);
    });

    it('reads every baseline in ONE query, not one per document', async () => {
        // The D1 N+1 the query-shape guardrail refuses. Thirteen round trips
        // for one indexed lookup is the shape this asserts against.
        cited.mockReturnValue([OA, TK, KWS]);
        const findMany = jest.spyOn(
            (await import('@/lib/prisma')).prisma.sourceDocumentWatch,
            'findMany',
        );
        await runSourceDocumentWatch(bodies({ [OA.url]: 'a', [TK.url]: 'b', [KWS.url]: 'c' }));

        // Counted BY SHAPE, not in total. #3500 added a second `findMany` —
        // the send queue, which asks a different question once per run — and
        // relaxing this to `toHaveBeenCalledTimes(2)` would admit an N+1 over
        // two documents, which is the thing being forbidden. So: exactly ONE
        // query selects baselines by URL, however many other queries the job
        // makes.
        const byUrl = findMany.mock.calls.filter(
            (c) => (c[0] as { where?: { url?: unknown } } | undefined)?.where?.url !== undefined,
        );
        expect(byUrl).toHaveLength(1);
        expect(byUrl[0]![0]).toMatchObject({
            where: { url: { in: [OA.url, TK.url, KWS.url] } },
        });
        // And the send queue is asked ONCE per run, not per document — the
        // same N+1 property, on the query this change introduced.
        const queueReads = findMany.mock.calls.filter(
            (c) => (c[0] as { where?: { notifiedAt?: unknown } } | undefined)?.where?.notifiedAt !== undefined,
        );
        expect(queueReads).toHaveLength(1);
        findMany.mockRestore();
    });
});
