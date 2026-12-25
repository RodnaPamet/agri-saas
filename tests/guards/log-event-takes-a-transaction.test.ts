/**
 * `logEvent` is given a transaction, never the global client.
 *
 * It writes the row on the client it receives. The global client has no
 * transaction, so a best-effort row fails there (a SAVEPOINT needs one) and a
 * fail-closed row loses the chain's lock between statements. `logEventStandalone`
 * is for a caller without a transaction.
 *
 * Neither the type nor the run-time shape tells the two clients apart (Prisma
 * 7.10 leaves `$transaction` on a transaction client), so this reads the call
 * sites: the first argument may not be a name imported from `@/lib/prisma`, or
 * a local alias of one. It does not follow a client through a function
 * parameter.
 */
import * as fs from 'fs';
import * as ts from 'typescript';

import { blankNonCode } from '../helpers/blank-non-code';
import { collectSourceFiles, REPO_ROOT } from '../helpers/collect-files';

/** Strip `x as T`, `x!`, `(x)` and `<T>x`. */
function bare(node: ts.Expression): ts.Expression {
    while (ts.isAsExpression(node) || ts.isNonNullExpression(node) || ts.isParenthesizedExpression(node) || ts.isSatisfiesExpression(node)) {
        node = node.expression;
    }
    return node;
}

function scan(name: string, source: string): { calls: number; violations: string[] } {
    const sf = ts.createSourceFile(name, source, ts.ScriptTarget.Latest, true);
    const globals = new Set<string>();
    const violations: string[] = [];
    let calls = 0;

    /** Is this expression the global client, or `something ?? / || it`, or a member of its module? */
    const isGlobal = (raw: ts.Expression): boolean => {
        const node = bare(raw);
        if (ts.isIdentifier(node)) return globals.has(node.text);
        if (ts.isPropertyAccessExpression(node)) return isGlobal(node.expression);
        if (ts.isBinaryExpression(node)) return isGlobal(node.left) || isGlobal(node.right);
        if (ts.isConditionalExpression(node)) return isGlobal(node.whenTrue) || isGlobal(node.whenFalse);
        return false;
    };
    const visit = (node: ts.Node): void => {
        if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && /(^|\/)prisma$/.test(node.moduleSpecifier.text)) {
            const clause = node.importClause;
            if (clause?.name) globals.add(clause.name.text);
            const named = clause?.namedBindings;
            if (named && ts.isNamespaceImport(named)) globals.add(named.name.text);
            if (named && ts.isNamedImports(named)) for (const e of named.elements) globals.add(e.name.text);
        }
        if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && isGlobal(node.initializer)) {
            globals.add(node.name.text);
        }
        if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'logEvent') {
            calls++;
            if (node.arguments[0] && isGlobal(node.arguments[0])) {
                violations.push(`${name}:${sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1}`);
            }
        }
        ts.forEachChild(node, visit);
    };
    visit(sf);
    return { calls, violations };
}

describe('logEvent takes a transaction', () => {
    it('no call site in src/ passes the global client', () => {
        const files = collectSourceFiles({ roots: ['src'], extensions: ['.ts', '.tsx'], floor: 1000 });
        let calls = 0;
        const violations: string[] = [];
        for (const file of files) {
            // Strings kept: the import specifier is one.
            const source = blankNonCode(fs.readFileSync(file, 'utf8'), { strings: false });
            if (!source.includes('logEvent')) continue;
            const found = scan(file.slice(REPO_ROOT.length + 1), source);
            calls += found.calls;
            violations.push(...found.violations);
        }
        console.log(`[log-event-takes-a-transaction] ${calls} logEvent calls, ${violations.length} on the global client`);
        expect(calls).toBeGreaterThan(150);
        expect(violations).toEqual([]);
    });

    it.each([
        ['the named client', "import { prisma } from '@/lib/prisma'; logEvent(prisma, ctx, {});"],
        ['the default export', "import db from '@/lib/prisma'; logEvent(db, ctx, {});"],
        ['a renamed import', "import { prisma as client } from '../lib/prisma'; logEvent(client as never, ctx, {});"],
        ['the module namespace', "import * as p from '@/lib/prisma'; logEvent(p.prisma, ctx, {});"],
        ['a local alias', "import { prisma } from '@/lib/prisma'; const db = tx ?? prisma; logEvent(db, ctx, {});"],
    ])('CONTROL: catches %s', (_name, source) => {
        expect(scan('x.ts', source)).toEqual({ calls: 1, violations: ['x.ts:1'] });
    });

    it('CONTROL: a transaction beside the global client is fine', () => {
        const source =
            "import { prisma } from '@/lib/prisma';\nconst row = await prisma.x.findFirst();\nprisma.$transaction((tx) => logEvent(tx, ctx, {}));";
        expect(scan('x.ts', source)).toEqual({ calls: 1, violations: [] });
    });
});
