import fs from 'fs';
import path from 'path';
import ts from 'typescript';
import { collectSourceFiles, REPO_ROOT } from '../helpers/collect-files';
import { blankNonCode } from '../helpers/blank-non-code';

/**
 * Every job context that builds a LITERAL `userId` is registered, with whether
 * that value may reach a foreign key — #2788.
 *
 * ## The hazard
 *
 * A job holds a `RequestContext` whose `userId` is a string that names no
 * `User` row. That is correct for what the context is used for — permissions
 * and the RLS `app.actor_user_id` session variable, neither of which is an FK,
 * and the audit actor, which IS one and which `appendAuditEntry` turns into
 * NULL when the id starts with `system` (#3880; the last case below) — and it
 * satisfies **none of the 43 NOT-NULL `*userId` columns in the schema**.
 *
 * Writing `ctx.userId` into a `createdByUserId` column is the obvious thing to
 * do with it. It typechecks (`String` to `String`), it passes every mocked
 * unit test because a Prisma double never consults an FK, and it fails only
 * against a real database. #2729 is the proof that the obvious thing gets
 * done: `retention-notifications` omitted the column behind a blanket
 * any-cast, which hid a second defect as well, and no test in the repo could
 * see either.
 *
 * ## Why a registry rather than a classifier
 *
 * The honest reason, and it is the same as `lookup-hash-call-sites-registered`
 * next door: whether a sentinel REACHES a write is a dataflow question, and a
 * regex guessing at it would guess in the direction of "fine", which is the
 * failure that reads as green. So the detector demands only that a site be
 * REGISTERED, and a human writes down which kind it is. A new job context
 * fails this guard until someone has looked.
 *
 * ## The population is 8, and the issue that prompted this said 5
 *
 * Worth recording, because the miss is instructive. #2788 counted
 * `userId: 'system'` — the bare literal — and missed three sites using a
 * NAMESPACED form, `userId: 'system:<job-name>'`, which is strictly more
 * informative (it says which job acted) and equally un-FK-able. The issue
 * grepped for the string it expected rather than for the SHAPE, so the
 * detector below matches any single-quoted literal and the case at the bottom
 * proves it sees both spellings.
 */

/** Jobs are the population: a request-scoped context carries a real user. */
const ROOTS = ['src/app-layer/jobs'];

type Kind = (typeof SAFE_KINDS)[number] | (typeof UNSAFE_KINDS)[number];

/** Kinds where the sentinel cannot reach a foreign key. */
const SAFE_KINDS = ['sentinel-not-written', 'sentinel-write-uses-row-value'] as const;

/**
 * Kinds that put a non-existent user id into an FK column.
 *
 * The conversion list. It is EMPTY: #2729 was the one realised instance and it
 * now resolves a real row through `resolveSystemUserId`. An entry appearing
 * here again is a regression, which the case below asserts.
 */
const UNSAFE_KINDS = ['sentinel-reaches-fk'] as const;

interface Registration {
    readonly kind: Kind;
    readonly note: string;
}

const REGISTERED: Readonly<Record<string, Registration>> = {
    'src/app-layer/jobs/snapshot.ts': {
        kind: 'sentinel-not-written',
        note: "Context carries `userId: 'system'` and no write takes it.",
    },
    'src/app-layer/jobs/art70-reminder.ts': {
        kind: 'sentinel-not-written',
        note: "Context carries `userId: 'system'` into the чл. 70 page's own read. The bell rows take each member's own id.",
    },
    'src/app-layer/jobs/law-reminder.ts': {
        kind: 'sentinel-not-written',
        note: "Context carries `userId: 'system'` into the count of unpaid contracts. The bell rows take each member's own id.",
    },
    'src/app-layer/jobs/push-send.ts': {
        kind: 'sentinel-not-written',
        note: "Context carries `userId: 'system'` alongside a real `recipientUserId` parameter. It performs no model create of its own.",
    },
    'src/app-layer/jobs/push-summary.ts': {
        kind: 'sentinel-not-written',
        note: "As push-send: sentinel for the context, real `recipientUserId` for the recipient, no create that takes either.",
    },
    'src/app-layer/jobs/embed-chunks.ts': {
        kind: 'sentinel-not-written',
        note: "Namespaced sentinel `'system:embed-chunks'`. Zero write calls — it reads chunks and calls the embedding provider.",
    },
    'src/app-layer/jobs/memory-extract.ts': {
        kind: 'sentinel-write-uses-row-value',
        note: "Namespaced sentinel `'system:memory-extract'`. Its facts are written with `userId: conv.userId` — the conversation's real owner — which is also the only correct value, since a memory point belongs to the person it is about.",
    },
};

/** Mask comments so a sentinel named only in prose does not register as code. */
function codeOf(source: string): string {
    return blankNonCode(source);
}

/**
 * Does this source build a context with a LITERAL string `userId`?
 *
 * Deliberately any single-quoted literal rather than the word `system`: the
 * namespaced spelling is already in use, and the next convention nobody has
 * invented yet should fail this guard rather than slip past it.
 */
export function buildsLiteralUserId(source: string): boolean {
    return /userId:\s*'[^']*'/.test(codeOf(source));
}

const FILES = collectSourceFiles({
    roots: ROOTS,
    // High enough that a broken selector fails rather than reporting a tidy
    // zero. There are ~45 job modules.
    floor: 30,
}).map((abs) => path.relative(REPO_ROOT, abs).split(path.sep).join('/'));

const SITES = FILES.filter((rel) =>
    buildsLiteralUserId(fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8')),
);

describe('the detector, before anything is asserted with it', () => {
    it('reports the population, so a zero would be visible', () => {
        expect(FILES.length).toBeGreaterThan(30);
        console.log(
            `[system-ctx] ${FILES.length} job modules scanned, ${SITES.length} build a literal userId, ` +
                `${Object.keys(REGISTERED).length} registered`,
        );
        // Pinned at the real figure rather than a number a broken selector
        // would also satisfy. A zero here means the collector or the pattern
        // broke, not that the repo is clean.
        // 7 since «Процеси» was retired (#3470) — `jobs/sla-monitor.ts` built a
        // literal `userId: 'system'` and went with the rule engine.
        // 6 since the P10.8 follow-up retired `jobs/classify-photo.ts`, which
        // built one too (owner ruling 2026-12-20). Measured on this branch.
        // 5 since 2026-12-24: `jobs/reindex-knowledge-article.ts` builds no
        // context any more. Its sentinel did reach a foreign key, through the
        // audit extension: `AuditLog.userId` is one, so every audited chunk
        // write lost its row.
        expect(SITES.length).toBeGreaterThanOrEqual(5);
    });

    it('matches BOTH spellings — the bare and the namespaced', () => {
        // #2788 counted only the bare form and missed three namespaced sites.
        // A detector keyed to `'system'` exactly would inherit that miss.
        expect(buildsLiteralUserId("const c = { userId: 'system' };")).toBe(true);
        expect(buildsLiteralUserId("const c = { userId: 'system:embed-chunks' };")).toBe(true);
        // And a spelling nobody has invented yet still registers.
        expect(buildsLiteralUserId("const c = { userId: 'job-runner' };")).toBe(true);
    });

    it('does NOT match a real id, nor a mention in prose', () => {
        expect(buildsLiteralUserId('const c = { userId: ctx.userId };')).toBe(false);
        expect(buildsLiteralUserId('const c = { userId: conv.userId };')).toBe(false);
        // A scar is not a wound: a comment describing the sentinel is not one.
        expect(buildsLiteralUserId("// once wrote userId: 'system' here\n")).toBe(false);
    });
});

describe('every job context with a literal userId is registered', () => {
    it('the detector and the registry agree on the count', () => {
        // A detector finding FEWER files than the registry lists would
        // otherwise read as "nothing left to classify".
        expect(SITES.length).toBe(Object.keys(REGISTERED).length);
    });

    it('no unregistered site', () => {
        const unregistered = SITES.filter((f) => !(f in REGISTERED));
        if (unregistered.length > 0) {
            throw new Error(
                `${unregistered.length} job module(s) build a literal \`userId\` and are not ` +
                    `registered in tests/guards/system-ctx-sites-registered.test.ts:\n  ` +
                    unregistered.join('\n  ') +
                    `\n\nWrite down whether that value can reach a NOT-NULL \`*userId\` column. ` +
                    `If it can, it needs \`resolveSystemUserId(tenantId)\` instead — a sentinel ` +
                    `names no User row and the FK will reject it at RUNTIME, where no mocked ` +
                    `test can see it (#2729).`,
            );
        }
    });

    it('no STALE entry — every registered file still builds one', () => {
        // The list can only shrink. An entry for a file that stopped matching
        // is cover for whatever is written there next.
        const stale = Object.keys(REGISTERED).filter((f) => !SITES.includes(f));
        expect(stale).toEqual([]);
    });

    it('every entry carries a real note', () => {
        for (const [file, reg] of Object.entries(REGISTERED)) {
            expect(SAFE_KINDS.concat(UNSAFE_KINDS as readonly string[] as never).includes(reg.kind as never)).toBe(true);
            // Long enough to be a reason rather than a label.
            expect(reg.note.length).toBeGreaterThan(40);
            expect(file.startsWith('src/app-layer/jobs/')).toBe(true);
        }
    });

    it('the UNSAFE list is EMPTY — #2729 was the one instance and it is retired', () => {
        /*
         * `retention-notifications` wrote a sentinel into `Task.createdByUserId`
         * behind an any-cast; it now resolves a real row through
         * `resolveSystemUserId`. An entry reappearing here is a regression,
         * and the failure it describes is invisible to every mocked suite.
         */
        const unsafe = Object.entries(REGISTERED).filter(([, r]) =>
            (UNSAFE_KINDS as readonly string[]).includes(r.kind),
        );
        expect(unsafe.map(([f]) => f)).toEqual([]);
    });
});

/**
 * `appendAuditEntry` recognises a made-up actor by its prefix. One spelled any
 * other way reaches `AuditLog.userId` and the row is refused by the database.
 */
describe('a made-up actor is spelled so the audit writer recognises it (#3880)', () => {
    const ACTOR_KEYS = new Set(['userId', 'actorUserId']);

    /**
     * Every string written into an actor key, however it is quoted, including a
     * fallback, a default and a constant of the same file. A constant imported
     * from another file is not followed. Parsed rather than matched: a pattern
     * for `'…'` alone reads every other spelling as nothing to report.
     */
    const literalActors = (source: string, fileName = 'x.ts'): string[] => {
        if (!/\b(?:userId|actorUserId)\b/.test(source)) return [];
        const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
        const defaults = new Map<string, ts.Expression[]>();
        const sites: ts.Expression[] = [];
        const nameOf = (n: ts.Node): string =>
            ts.isIdentifier(n) || ts.isStringLiteral(n) ? n.text
                : ts.isPropertyAccessExpression(n) ? n.name.text : '';
        const visit = (n: ts.Node): void => {
            if ((ts.isVariableDeclaration(n) || ts.isParameter(n) || ts.isBindingElement(n)) && n.initializer) {
                const name = nameOf(n.name);
                defaults.set(name, [...(defaults.get(name) ?? []), n.initializer]);
                if (ACTOR_KEYS.has(name)) sites.push(n.initializer);
            } else if (ts.isPropertyAssignment(n) && ACTOR_KEYS.has(nameOf(n.name))) {
                sites.push(n.initializer);
            } else if (
                ts.isBinaryExpression(n) && ACTOR_KEYS.has(nameOf(n.left)) &&
                n.operatorToken.kind === ts.SyntaxKind.EqualsToken
            ) {
                sites.push(n.right);
            }
            ts.forEachChild(n, visit);
        };
        visit(file);

        const found = new Set<ts.Node>();
        const seen = new Set<ts.Node>();
        const strings = (e: ts.Expression): void => {
            if (seen.has(e)) return;
            seen.add(e);
            if (ts.isStringLiteralLike(e) || ts.isTemplateExpression(e)) found.add(e);
            else if (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression(e) || ts.isNonNullExpression(e)) strings(e.expression);
            else if (ts.isConditionalExpression(e)) [e.whenTrue, e.whenFalse].forEach(strings);
            else if (ts.isBinaryExpression(e) && /^(\?\?|\|\||&&)$/.test(e.operatorToken.getText())) [e.left, e.right].forEach(strings);
            else if (ts.isIdentifier(e)) (defaults.get(e.text) ?? []).forEach(strings);
        };
        sites.forEach(strings);
        return [...found].map((n) => (ts.isTemplateExpression(n) ? `${n.head.text}\${…}` : (n as ts.StringLiteral).text));
    };

    it('everywhere in src, not only in jobs', () => {
        const actors = collectSourceFiles({ roots: ['src'], floor: 1000 }).flatMap((abs) =>
            literalActors(fs.readFileSync(abs, 'utf8'), abs).map(
                (id) => `${path.relative(REPO_ROOT, abs)}: ${id}`,
            ),
        );
        console.log(`[system-ctx] ${actors.length} literal actor id(s) in src`);
        // The registered jobs, and the usecases that build such a context.
        expect(actors.length).toBeGreaterThan(Object.keys(REGISTERED).length);
        expect(actors.filter((a) => !/: system(:|$)/.test(a))).toEqual([]);
    });

    it.each([
        ['single quotes', "run({ actorUserId: 'worker' })"],
        ['double quotes', 'run({ userId: "worker" })'],
        ['a plain template', 'run({ userId: `worker` })'],
        ['a template with a hole', 'run({ userId: `worker${n}` })'],
        ['a fallback', "run({ userId: payload.userId ?? 'worker' })"],
        ['an || fallback, cast', "run({ userId: (payload.userId || 'worker') as string })"],
        ['one arm of a conditional', "run({ userId: ok ? id : 'worker' })"],
        ['a constant', "const ACTOR = 'worker'; run({ userId: ACTOR })"],
        ['a shorthand', "const userId = 'worker'; run({ userId })"],
        ['a default parameter', "function f(userId = 'worker') { run({ userId }); }"],
        ['an assignment', "ctx.userId = 'worker';"],
    ])('sees one that is not, spelled with %s', (_name, source) => {
        expect(literalActors(source).map((a) => a.replace('${…}', ''))).toEqual(['worker']);
    });

    it('does not see a real id, a type, a comparison or prose', () => {
        expect(literalActors(`
            // userId: 'worker'
            type A = { userId: 'worker' };
            run({ userId: ctx.userId, actorUserId: kind === 'worker' ? a.id : b.id });
        `)).toEqual([]);
    });
});
