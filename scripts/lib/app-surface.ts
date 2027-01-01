/**
 * What this app can DO, derived from `src/app`. Held once, for two consumers:
 *
 *   · `tests/guards/assistant-actions-complete.test.ts` — every write, every
 *     download and every page is in the action list or excluded with a reason.
 *   · `scripts/generate-assistant-actions.ts` — refuses to emit a list that
 *     names a route which is not there.
 *
 * ## Why not `scripts/lib/api-routes.ts`
 *
 * That one answers "does this PATH exist?" and stops at the file, because the
 * inventory it feeds is per path. The question here is per HANDLER: one file
 * that exports PATCH and DELETE is two different things a person can do, and
 * `DELETE` is the one nobody may offer as a card. It also walks all of
 * `src/app`, since a route handler can live outside `src/app/api` and one
 * that writes does today.
 *
 * ## Why the compiler and not a regex
 *
 * Every handler here is `export const POST = withApiErrorHandling(…)` or
 * `export async function POST`, and a regex for those two would pass today.
 * It would also silently miss `export { handler as POST }` and
 * `export { POST } from '…'`, which are both legal and both the shape a
 * route takes when somebody shares one handler between two paths. A handler
 * the scan cannot see is a gap the guard reports as "complete".
 */
import * as fs from 'node:fs';
import * as path from 'node:path';

import ts from 'typescript';

import { APP_REL, ROOT } from './page-routes';

/** The methods that change something. `GET` is only of interest as a download. */
export const WRITE_METHODS = ['POST', 'PUT', 'PATCH', 'DELETE'] as const;
export type WriteMethod = (typeof WRITE_METHODS)[number];

export interface Handler {
    /** `POST /api/t/[tenantSlug]/farm-tasks` — how an entry names it. */
    readonly key: string;
    readonly method: WriteMethod | 'GET';
    /** Repo-relative, for a failure message somebody can open. */
    readonly file: string;
    /** It reads `Idempotency-Key`, so sending the same request twice is safe. */
    readonly takesRepeatKey: boolean;
}

export interface AppHandlers {
    readonly writes: readonly Handler[];
    readonly downloads: readonly Handler[];
}

const ROUTE_FILE = /^route\.(ts|tsx|js|jsx)$/;

function routeFiles(dir: string): string[] {
    const out: string[] = [];
    const walk = (abs: string): void => {
        for (const e of fs.readdirSync(abs, { withFileTypes: true })) {
            const p = path.join(abs, e.name);
            // `_private` folders are opted out of routing by Next itself.
            if (e.isDirectory()) {
                if (!e.name.startsWith('_')) walk(p);
            } else if (ROUTE_FILE.test(e.name)) {
                out.push(p);
            }
        }
    };
    // Throws on a missing root, on purpose: a renamed `src/app` must not scan
    // to nothing and read as "everything is covered".
    walk(dir);
    return out.sort();
}

/** `src/app/api/t/[tenantSlug]/(x)/tasks/route.ts` → `/api/t/[tenantSlug]/tasks`. */
function urlOf(appDir: string, file: string): string {
    const segments = path
        .relative(appDir, path.dirname(file))
        .split(path.sep)
        .filter((s) => s !== '' && !(s.startsWith('(') && s.endsWith(')')) && !s.startsWith('@'));
    return '/' + segments.join('/');
}

function isExported(node: ts.Node): boolean {
    return (
        ts.canHaveModifiers(node)
        && (ts.getModifiers(node) ?? []).some((m) => m.kind === ts.SyntaxKind.ExportKeyword)
    );
}

function namesIn(binding: ts.BindingName): string[] {
    if (ts.isIdentifier(binding)) return [binding.text];
    return binding.elements.flatMap((e) => (ts.isBindingElement(e) ? namesIn(e.name) : []));
}

/** Every name this module exports, with the local node behind it when there is one. */
function exportsOf(source: ts.SourceFile): Map<string, ts.Node | null> {
    const locals = localsOf(source);
    const out = new Map<string, ts.Node | null>();
    for (const s of source.statements) {
        if (ts.isFunctionDeclaration(s) && s.name && isExported(s)) out.set(s.name.text, s);
        if (ts.isVariableStatement(s) && isExported(s)) {
            for (const d of s.declarationList.declarations) {
                for (const name of namesIn(d.name)) out.set(name, d.initializer ?? null);
            }
        }
        if (ts.isExportDeclaration(s) && !s.isTypeOnly) {
            if (!s.exportClause) {
                // What `export *` publishes is only known by loading the other
                // module, and guessing here would mean guessing "nothing".
                throw new Error(
                    `${source.fileName}: a route file re-exports with \`export *\`. Name the methods `
                        + 'instead (`export { POST } from …`), so the action list can see them.',
                );
            }
            if (ts.isNamedExports(s.exportClause)) {
                for (const e of s.exportClause.elements) {
                    const from = (e.propertyName ?? e.name).text;
                    out.set(e.name.text, s.moduleSpecifier ? null : locals.get(from) ?? null);
                }
            }
        }
    }
    return out;
}

function localsOf(source: ts.SourceFile): Map<string, ts.Node> {
    const out = new Map<string, ts.Node>();
    for (const s of source.statements) {
        if (ts.isFunctionDeclaration(s) && s.name) out.set(s.name.text, s);
        if (ts.isVariableStatement(s)) {
            for (const d of s.declarationList.declarations) {
                if (d.initializer) for (const n of namesIn(d.name)) out.set(n, d.initializer);
            }
        }
    }
    return out;
}

/**
 * Whether anything in this handler matches, reading into the functions the
 * same file keeps beside it. Several routes hold their response, or their
 * header read, in such a helper.
 */
function reaches(node: ts.Node, locals: Map<string, ts.Node>, matches: (n: ts.Node) => boolean): boolean {
    const seen = new Set<ts.Node>();
    let found = false;
    const visit = (n: ts.Node): void => {
        if (found) return;
        if (matches(n)) {
            found = true;
            return;
        }
        if (ts.isIdentifier(n)) {
            const local = locals.get(n.text);
            if (local && !seen.has(local)) {
                seen.add(local);
                visit(local);
            }
        }
        ts.forEachChild(n, visit);
    };
    visit(node);
    return found;
}

/**
 * A GET that hands back bytes instead of JSON.
 *
 * Two signs, either is enough: it builds a response around a body that is not
 * a fixed string, or it says how the browser should save it. A picture or a
 * map tile is caught as well: the scan does not judge, the exclusion list
 * does, with a reason.
 */
function sendsBytes(n: ts.Node): boolean {
    if (ts.isNewExpression(n) && /^(Next)?Response$/.test(n.expression.getText())) {
        const body = n.arguments?.[0];
        return !(
            !body
            || body.kind === ts.SyntaxKind.NullKeyword
            || ts.isStringLiteralLike(body)
            || body.getText() === 'undefined'
            || body.getText().startsWith('JSON.stringify')
        );
    }
    if (ts.isStringLiteralLike(n)) return /^content-disposition$/i.test(n.text);
    return ts.isIdentifier(n) && (n.text === 'rangedObjectResponse' || n.text === 'csvResponse');
}

/**
 * A handler that reads the client's `Idempotency-Key`. The tree is walked, not
 * the text, because the routes that do NOT read it often say so in a comment.
 */
function readsRepeatKey(n: ts.Node): boolean {
    return ts.isStringLiteralLike(n)
        ? /^idempotency-key$/i.test(n.text)
        : ts.isIdentifier(n) && n.text === 'readIdempotencyKey';
}

/** Every write and every download under `appDir`, sorted by key. */
export function appHandlers(appDir: string = path.join(ROOT, APP_REL)): AppHandlers {
    // A parameter only so the guard can point the scan at a fixture; the real
    // tree has no re-exported handler today, so it cannot prove that branch.
    const writes: Handler[] = [];
    const downloads: Handler[] = [];
    for (const file of routeFiles(appDir)) {
        const rel = path.relative(ROOT, file);
        const source = ts.createSourceFile(rel, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
        const url = urlOf(appDir, file);
        const exported = exportsOf(source);
        const locals = localsOf(source);
        const handler = (method: Handler['method']): Handler => {
            const node = exported.get(method);
            return {
                key: `${method} ${url}`,
                method,
                file: rel,
                takesRepeatKey: !!node && reaches(node, locals, readsRepeatKey),
            };
        };
        for (const method of WRITE_METHODS) {
            if (exported.has(method)) writes.push(handler(method));
        }
        // A GET this file only passes on (`export { GET } from …`) cannot be
        // read here, so it counts: asking once too often beats not seeing one.
        const get = exported.get('GET');
        if (exported.has('GET') && (!get || reaches(get, locals, sendsBytes))) {
            downloads.push(handler('GET'));
        }
    }
    const byKey = (a: Handler, b: Handler): number => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
    return { writes: writes.sort(byKey), downloads: downloads.sort(byKey) };
}
