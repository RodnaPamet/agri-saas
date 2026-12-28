/**
 * No audit call hands over the VALUE of a field that is encrypted at rest.
 *
 * The writers redact by key (`redactProtectedValues`), which covers a whole
 * object passed as `metadata`. What a key cannot cover is a value that has lost
 * its key: interpolated into `details`, or renamed (`reason: comment`). This
 * reads the call sites for that.
 *
 * The names come from the encryption manifests, so a newly declared field is
 * looked for the day it is declared. The calls come from the filesystem.
 *
 * What is NOT flagged: a presence test (`Boolean(x)`, `!x`, `x ? … : …`,
 * `x.length`, a comparison), because "there was a comment" is what the trail
 * should say; and a value passed through one of the functions in `REDUCERS`.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as ts from 'typescript';

import { blankNonCode } from '../helpers/blank-non-code';
import { collectSourceFiles, REPO_ROOT } from '../helpers/collect-files';
import { FREE_TEXT_NAMES } from '@/lib/audit-redact';
import { ENCRYPTED_FIELDS } from '@/lib/security/encrypted-fields';
import { PII_MANAGED_MODELS, _getPiiFieldMap } from '@/lib/security/pii-middleware';

/** The audit writers, and the local wrappers whose object argument reaches one. */
const WRITERS = new Set([
    'logEvent',
    'logEventStandalone',
    'appendAuditEntry',
    'appendOrgAuditEntry',
    'appendPlatformAuditEntry',
    'emitScimAudit',
    'safeOrgAudit',
]);

/** Writers whose WHOLE object argument is payload, rather than named keys of it. */
const PAYLOAD_IS_THE_ARGUMENT = new Set(['emitScimAudit']);

const PAYLOAD_KEYS = new Set(['details', 'detailsJson', 'metadata', 'metadataJson', 'diffJson']);

/**
 * Functions that turn a protected value into something that is not one.
 *
 * `hashEmailForLog` is deliberately NOT here (2026-12-22). It was, while the
 * auth audit rows carried its output; they now carry the user id only, because
 * a row outlives an erasure and the hash, even keyed, is still a stable stand-in
 * for the address. It is a LOG-line correlation value, so an audit call that
 * passes one is flagged like the address itself.
 */
const REDUCERS = new Set(['invitedDomainOf', 'Boolean']);

/**
 * Manifest names too common to look for by name alone. Each is still redacted
 * by KEY for the model that encrypts it.
 */
const AMBIGUOUS: Readonly<Record<string, string>> = {
    name: 'Encrypted on User and FarmDocument only; every catalogue, asset, parcel and location entry legitimately quotes its own `name`.',
    title: 'Free text on Evidence only; a task, journal, article or promotion entry quotes its own `title`. An Evidence entry is held by `namesOf`.',
    content: 'Free text on Evidence only; the word is used for many things that are nobody\'s name.',
    owner: 'Free text on Asset and Evidence only; elsewhere it is a relation or a role.',
};

/** Reviewed occurrences: `file:expression` with the reason it is not a disclosure. */
const REVIEWED: Readonly<Record<string, string>> = {
    'src/app-layer/ai/safety/advisor.ts:detail':
        'A parameter that shares its name with `ContentReport.detail`. Every caller passes a fixed sentence, never the question.',
    'src/app-layer/usecases/farm-record-drive-export.ts:fileName':
        'Built here by `driveFileName` from a record id and the date, not a name anybody typed.',
};

const PROTECTED = new Set(
    [
        ...Object.values(ENCRYPTED_FIELDS).flat(),
        ...PII_MANAGED_MODELS.flatMap((m) => (_getPiiFieldMap(m) ?? []).map((s) => s.plain)),
        // Free text that can be a person's name, and how an upload spells it.
        ...Object.values(FREE_TEXT_NAMES).flat(), 'filename',
        // The spellings an address travels under once it leaves its column.
        'userEmail', 'ownerEmail', 'normalizedEmail', 'displayName',
    ].filter((name) => !(name in AMBIGUOUS)),
);

/**
 * What one call may not read. An entry ABOUT a model in `FREE_TEXT_NAMES` may
 * not quote that model's own columns either, however common the name: `title`
 * is fine on a task's entry and a person's file name on an evidence's.
 */
function namesOf(payload: ts.ObjectLiteralExpression): ReadonlySet<string> {
    for (const prop of payload.properties) {
        if (!ts.isPropertyAssignment(prop) || !ts.isStringLiteralLike(prop.initializer)) continue;
        const key = prop.name.getText();
        if (key !== 'entity' && key !== 'entityType') continue;
        const own = FREE_TEXT_NAMES[prop.initializer.text];
        if (own) return new Set([...PROTECTED, ...own]);
    }
    return PROTECTED;
}

const COMPARISONS = new Set([
    ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken,
    ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken,
    ts.SyntaxKind.LessThanToken, ts.SyntaxKind.GreaterThanToken,
    ts.SyntaxKind.LessThanEqualsToken, ts.SyntaxKind.GreaterThanEqualsToken,
]);

interface Finding {
    line: number;
    expression: string;
}

/** Collect protected names read in VALUE position below `node`. */
function protectedReads(node: ts.Node, out: ts.Node[], names: ReadonlySet<string> = PROTECTED): void {
    if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken) return;
    if (ts.isBinaryExpression(node) && COMPARISONS.has(node.operatorToken.kind)) return;
    if (ts.isConditionalExpression(node)) {
        // The condition is a presence test; the arms are values.
        protectedReads(node.whenTrue, out, names);
        protectedReads(node.whenFalse, out, names);
        return;
    }
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && REDUCERS.has(node.expression.text)) return;
    if (ts.isPropertyAccessExpression(node)) {
        if (node.name.text === 'length') return;
        if (names.has(node.name.text)) {
            out.push(node);
            return;
        }
        // `comment.id` reads a RECORD that happens to be called `comment`;
        // `comment.trim()` is still the text.
        const called = ts.isCallExpression(node.parent) && node.parent.expression === node;
        if (ts.isIdentifier(node.expression) && !called) return;
        protectedReads(node.expression, out, names);
        return;
    }
    if (ts.isPropertyAssignment(node)) {
        protectedReads(node.initializer, out, names);
        return;
    }
    if (ts.isShorthandPropertyAssignment(node)) {
        if (names.has(node.name.text)) out.push(node.name);
        return;
    }
    if (ts.isIdentifier(node) && names.has(node.text)) {
        out.push(node);
        return;
    }
    ts.forEachChild(node, (child) => protectedReads(child, out, names));
}

function auditCalls(text: string, file = 'x.ts'): { calls: number; findings: Finding[] } {
    const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    let calls = 0;
    const findings: Finding[] = [];
    const visit = (node: ts.Node): void => {
        if (ts.isCallExpression(node)) {
            const callee = ts.isPropertyAccessExpression(node.expression)
                ? node.expression.name.text
                : node.expression.getText(sf);
            if (WRITERS.has(callee)) {
                calls++;
                const reads: ts.Node[] = [];
                for (const arg of node.arguments) {
                    if (!ts.isObjectLiteralExpression(arg)) continue;
                    if (PAYLOAD_IS_THE_ARGUMENT.has(callee)) {
                        protectedReads(arg, reads);
                        continue;
                    }
                    for (const prop of arg.properties) {
                        const name = prop.name && ts.isIdentifier(prop.name) ? prop.name.text : '';
                        if (PAYLOAD_KEYS.has(name)) protectedReads(prop, reads, namesOf(arg));
                    }
                }
                for (const read of reads) {
                    findings.push({
                        line: sf.getLineAndCharacterOfPosition(read.getStart(sf)).line + 1,
                        expression: read.getText(sf),
                    });
                }
            }
        }
        ts.forEachChild(node, visit);
    };
    visit(sf);
    return { calls, findings };
}

describe('audit calls carry no protected value', () => {
    const files = collectSourceFiles({ roots: ['src'], extensions: ['.ts', '.tsx'], floor: 1000 });
    let calls = 0;
    const findings: string[] = [];
    for (const file of files) {
        const text = blankNonCode(fs.readFileSync(file, 'utf8'));
        if (![...WRITERS].some((w) => text.includes(`${w}(`))) continue;
        const rel = path.relative(REPO_ROOT, file);
        const result = auditCalls(text, file);
        calls += result.calls;
        for (const f of result.findings) {
            if (`${rel}:${f.expression}` in REVIEWED) continue;
            findings.push(`${rel}:${f.line} — \`${f.expression}\``);
        }
    }

    it('reads the real call sites', () => {
        console.log(`[audit-call-values] ${calls} audit call(s) checked against ${PROTECTED.size} protected name(s)`);
        expect(calls).toBeGreaterThan(250);
        expect(PROTECTED.size).toBeGreaterThan(30);
    });

    it('none of them passes a protected value', () => {
        // Record an id, a field name, a boolean, or `invitedDomainOf(...)`.
        expect(findings).toEqual([]);
    });

    it('every exemption still names something', () => {
        for (const key of Object.keys(REVIEWED)) {
            const [file, expression] = key.split(':');
            expect(blankNonCode(fs.readFileSync(path.join(REPO_ROOT, file), 'utf8'))).toContain(expression);
        }
        for (const name of Object.keys(AMBIGUOUS)) {
            expect([...Object.values(ENCRYPTED_FIELDS).flat(), ...Object.values(FREE_TEXT_NAMES).flat(), 'name', 'email']).toContain(name);
        }
    });

    it.each([
        ['interpolated', 'logEvent(db, ctx, { details: `Paid ${lease.lessorName}` })'],
        ['optional chain', 'logEvent(db, ctx, { details: `x ${m.user?.email}` })'],
        ['renamed', "logEvent(db, ctx, { detailsJson: { category: 'custom', reason: comment || undefined } })"],
        ['shorthand', 'logEvent(db, ctx, { metadata: { status, resolution } })'],
        ['nested', 'appendAuditEntry({ detailsJson: { after: { owner: { v: o.fullName } } } })'],
        ['conditional arm', "logEvent(db, ctx, { details: comment ? `ok: ${comment}` : 'ok' })"],
        ['spread', 'appendAuditEntry({ metadataJson: { ...a.lessorName } })'],
        ['with no transaction', 'logEventStandalone(ctx, { details: `Paid ${lease.lessorName}` })'],
        ['transformed', 'logEvent(db, ctx, { details: comment.trim() })'],
        ['wrapper', 'emitScimAudit(t, a, id, { email, role })'],
        ['a counterparty', 'logEvent(db, ctx, { details: `Deleted contract: ${existing.counterparty}` })'],
        ['a file name', 'logEvent(db, ctx, { details: `Photo attached: ${originalName}` })'],
        ['an evidence title', "appendAuditEntry({ entity: 'Evidence', details: JSON.stringify({ title: ev.title }) })"],
    ])('control — finds a value that is %s', (_name, source) => {
        expect(auditCalls(source).findings).toHaveLength(1);
    });

    it.each([
        ['a boolean', 'logEvent(db, ctx, { metadata: { hasComment: Boolean(comment), had: !resolution } })'],
        ['a presence test', "logEvent(db, ctx, { details: comment ? 'with a comment' : 'no comment' })"],
        ['another field of a record', 'logEvent(db, ctx, { metadata: { commentId: comment.id } })'],
        ['a length', 'logEvent(db, ctx, { metadata: { chars: input.notes.length } })'],
        ['the domain', 'logEvent(db, ctx, { details: `at ${invitedDomainOf(invite.email)}` })'],
        ['a field name', "logEvent(db, ctx, { metadata: { changedFields: ['lessorName'] } })"],
        ['a reference', 'logEvent(db, ctx, { details: `Deleted ${contractRef(contract.id)}` })'],
        ['a title that is not a file name', "logEvent(db, ctx, { entityType: 'Task', details: `Created ${task.title}` })"],
        ['a value outside the payload', 'logEvent(db, ctx, { entityId: hashOf(invite.email) })'],
    ])('control — accepts %s', (_name, source) => {
        const { calls: seen, findings: found } = auditCalls(source);
        expect(seen).toBe(1);
        expect(found).toEqual([]);
    });
});
