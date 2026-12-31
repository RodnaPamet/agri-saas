/**
 * The assistant PREPARES; it never executes — #2578.
 *
 * ## The owner's constraint, held rather than stated
 *
 * "Asked to DO something it PREPARES it; a person confirms with one tap. The
 * assistant never executes."
 *
 * That is the most load-bearing sentence in the brief, and a comment saying so
 * is worth nothing the first time somebody adds a tool that writes — which is
 * an easy, well-meant change, because a tool that writes is a better demo. So
 * the constraint is checked on the IMPORTS of the assistant's own folder:
 *
 *   - no repository, and no Prisma client, in `tools.ts`
 *     (`assistant-tools-go-through-usecases` holds that half);
 *   - **every usecase it imports is on a list of READS** (`READ_USECASES`).
 *     `listTasks` is on it; a `createLogEntry` import is the assistant
 *     executing, and so is any name nobody has looked at yet.
 *
 * ## Why a list of reads and not a list of write verbs
 *
 * It was a prefix match on write verbs until 2026-12-24, and this docblock said
 * that failed CLOSED on an unfamiliar one. It did the opposite: a verb nobody
 * had listed was let through. `receiveStock`, `adjustStock`, `recordHarvestLot`,
 * `markOperationParcel`, `moveLot`, `blendLots`, `correctTreatment`,
 * `completeTask` and `reverseX` all passed. So did ANY verb behind
 * `await import(…)`, because only the static form was read — and the promotions
 * tool already uses the dynamic one.
 *
 * A list of reads refuses whatever it does not know, which is the direction a
 * safety rule has to fail. The cost is one line when a tool reads something
 * new: open the usecase, check it writes nothing, add it.
 *
 * ## What is NOT claimed
 *
 * That a draft is harmless. A draft is prose the model wrote from farm data,
 * so it goes through the egress scan like the answer — that is
 * `emit-answer.ts`'s job and `assistant-answer-goes-through-the-scan` holds
 * it. This guard is only about writes.
 *
 * Nor that a read usecase stays one: the list records what was checked when
 * the name was added. And `stage-timing-store.ts` writes its own timing rows
 * through Prisma; those are ours, not the farm's, and it imports no usecase.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';

import ts from 'typescript';

import { blankNonCode } from '../helpers/blank-non-code';
import { collectSourceFiles, REPO_ROOT } from '../helpers/collect-files';
import { routesOfKind } from '../helpers/proposal-kind-routes';

const PROPOSE = 'src/app-layer/ai/assistant/propose.ts';
const PAGE_FORM_DRAFT = 'src/app-layer/ai/assistant/page-form-draft.ts';

/**
 * The whole folder, not five named files: a new file in it is part of what the
 * model can reach the moment a tool imports it. `agrent-services.ts` reads two
 * usecases and was never on the hand-written list.
 */
function surfaceFiles(): string[] {
    return collectSourceFiles({ roots: ['src/app-layer/ai/assistant'], floor: 10 })
        .map((f) => path.relative(REPO_ROOT, path.resolve(REPO_ROOT, f)))
        .sort();
}

/**
 * Every usecase the assistant may import, as `module#name`. Each was opened and
 * writes nothing the farm owns. A CONSTANT is listed too, so that the rule has
 * no "looks harmless" branch.
 */
const READ_USECASES: ReadonlySet<string> = new Set([
    'assistant-conversation#neutraliseFence', // text in, text out
    'assistant-conversations-control#RECALL_MAX_EXCERPTS', // a constant
    'assistant-conversations-control#searchPastConversations',
    // Of the platform, not of a farm: `preparePageForm` asks for the platform farm first.
    'agri-events#listAgriEventsForConsole',
    'asset#listAssets',
    'catalog#listItems',
    'catalog#listUnits',
    'channels#listChannels',
    'contract#listContracts',
    'cost-entry#getCostEntry',
    'cost-entry#listCostEntries',
    'crop-planning#listCropPlans',
    'crop-planning#listCropTypes',
    'crop-planning#listSeasons',
    'diary-treatment#getDiaryTreatment',
    'diary-treatment#getDiaryTreatmentDefinition',
    'evidence#listEvidence',
    'exchange#listActiveListings',
    'exchange#listMyListings',
    'exchange-messaging#listExchangeThreads',
    'farm-activity-correction#getFarmActivityDefinition',
    'farm-documents#listFarmDocuments',
    'grain-bin#listBins',
    'grain-net-worth#getGrainNetWorth',
    'inbox#listInbox',
    'inventory#listLots',
    'journal#listLogEntriesPaginated',
    'farm-sector-statistics#getFarmSectorStatistics',
    'knowledge#getSoilSection',
    'land-owners#listLandOwners',
    'farm-task#listMyFarmTasks',
    'library#listBooks',
    'location#getLocation',
    'location#listLocationsPaginated',
    'modules#assertModuleEnabled', // a gate; counts the visit on a metric
    'modules#isModuleAvailable',
    'parcel#listParcelPlaceOptions',
    'parcel#listTenantCropTotals',
    'parcel-lease#listTenantLeases',
    'parcel-risk#HISTORY_DEFAULT_DAYS', // constants
    'parcel-risk#HISTORY_MAX_DAYS',
    'parcel-risk#HISTORY_MIN_DAYS',
    'parcel-risk#analyzeBlockRisk',
    // Keeps the satellite index means it just measured, so the next chart need
    // not fetch them again. A cache of a public image, not a farm's record.
    'parcel-risk#getParcelRiskHistory',
    'parcel-soil-analysis#listSoilAnalyses',
    'promotion-disclosure#promotionDisclosures',
    'promotion-admin#listAllPromotions', // platform farm only, as the events above
    'promotion-admin#listCompanies',
    'promotions#hasVisiblePromotions',
    'promotions#listActivePromotions',
    'promotions#listPromotionsForAssistant',
    'search#getUnifiedSearch',
    'task#getTask',
    'task#listTasks',
    'tenant-admin#listAssignableUsers',
    'trends#getPriceTrends',
    'yield-record#listYieldRecords',
    'usual-dose#unusualDose',
    'waiting-period#waitingPeriods',
    'field-conclusions#fieldConclusionsFor',
    'register-check#checkSprayInRegister',
    'register-products#listProductsAgainst',
]);

/**
 * A second look at the list itself: a name that opens with one of these is a
 * write in this repo, whoever added it and whatever they thought.
 */
const WRITE_VERBS =
    /^(add|adjust|append|apply|approve|archive|assign|blend|bulk|cancel|close|complete|correct|create|delete|duplicate|enqueue|import|mark|move|post|publish|receive|record|reject|remove|restore|retire|reverse|revoke|save|schedule|send|set|store|submit|sync|update|upsert|write)(?=[A-Z])/;

/** `module` when a specifier names a usecase module, else null. */
function usecaseModule(rel: string, specifier: string): string | null {
    const resolved = specifier.startsWith('.')
        ? path.posix.join(path.posix.dirname(rel), specifier)
        : specifier.replace(/^@\//, 'src/');
    return resolved.match(/^src\/app-layer\/usecases(?:\/(.+?))?(?:\.tsx?)?$/)
        ? (resolved.replace(/^src\/app-layer\/usecases\/?/, '').replace(/\.tsx?$/, '') || 'index')
        : null;
}

/**
 * Every usecase a file can call, as `module#exportedName` — read from the
 * syntax tree, so an alias, a relative path, a re-export and `await import(…)`
 * all count. `*` stands for "the whole module" (a namespace import, or a
 * dynamic one whose names cannot be read), which is never on the list. A type
 * is erased at build time and cannot write, so types are skipped.
 */
function usecasesReachedBy(rel: string, source: string): string[] {
    const file = ts.createSourceFile(rel, source, ts.ScriptTarget.Latest, true);
    const found: string[] = [];
    const add = (usecase: string, names: string[]) => found.push(...names.map((n) => `${usecase}#${n}`));
    /** The names taken off `await import(…)`, by destructuring or by `.name`. */
    const takenOff = (call: ts.CallExpression): string[] => {
        let node: ts.Node = call;
        while (ts.isAwaitExpression(node.parent) || ts.isParenthesizedExpression(node.parent)) node = node.parent;
        const parent = node.parent;
        if (ts.isPropertyAccessExpression(parent) && parent.expression === node) return [parent.name.text];
        if (ts.isVariableDeclaration(parent) && ts.isObjectBindingPattern(parent.name)) {
            return parent.name.elements.map((e) =>
                e.dotDotDotToken ? '*' : (e.propertyName ?? e.name).getText(file),
            );
        }
        return ['*'];
    };
    const visit = (node: ts.Node): void => {
        if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
            const usecase = usecaseModule(rel, node.moduleSpecifier.text);
            const clause = node.importClause;
            if (usecase && !clause?.isTypeOnly) {
                const bindings = clause?.namedBindings;
                if (!clause || clause.name || (bindings && ts.isNamespaceImport(bindings))) add(usecase, ['*']);
                if (bindings && ts.isNamedImports(bindings)) {
                    add(usecase, bindings.elements.filter((e) => !e.isTypeOnly).map((e) => (e.propertyName ?? e.name).text));
                }
            }
        }
        if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
            const usecase = usecaseModule(rel, node.moduleSpecifier.text);
            if (usecase && !node.isTypeOnly) {
                add(
                    usecase,
                    node.exportClause && ts.isNamedExports(node.exportClause)
                        ? node.exportClause.elements.filter((e) => !e.isTypeOnly).map((e) => (e.propertyName ?? e.name).text)
                        : ['*'],
                );
            }
        }
        if (ts.isCallExpression(node) && node.arguments.length > 0 && ts.isStringLiteralLike(node.arguments[0])) {
            const isImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
            const isRequire = ts.isIdentifier(node.expression) && node.expression.text === 'require';
            const usecase = isImport || isRequire ? usecaseModule(rel, node.arguments[0].text) : null;
            if (usecase) add(usecase, takenOff(node));
        }
        ts.forEachChild(node, visit);
    };
    visit(file);
    return found;
}

/** What `source` reaches that nobody has recorded as a read. */
function notKnownToBeReads(rel: string, source: string): string[] {
    return usecasesReachedBy(rel, source).filter((u) => !READ_USECASES.has(u));
}

/** Named imports in one file, grouped by the module they came from. */
function namedImportsOf(rel: string): { module: string; names: string[] }[] {
    const code = blankNonCode(readFileSync(path.join(REPO_ROOT, rel), 'utf8'));
    return [...code.matchAll(/import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*'([^']+)'/g)].map((m) => ({
        module: m[2],
        names: m[1]
            .split(',')
            .map((n) => n.replace(/^\s*type\s+/, '').trim())
            .filter(Boolean),
    }));
}

describe('the assistant proposes but never writes (#2578)', () => {
    const reached = surfaceFiles().map((rel) => ({
        rel,
        usecases: usecasesReachedBy(rel, readFileSync(path.join(REPO_ROOT, rel), 'utf8')),
    }));

    it('imports only usecases recorded as READS', () => {
        const offenders = reached.flatMap(({ rel, usecases }) =>
            usecases.filter((u) => !READ_USECASES.has(u)).map((u) => `${rel}: ${u}`),
        );
        // Something listed here is either a write, which the assistant may not
        // do, or a read nobody has recorded: open it, check, add it above.
        expect(offenders).toEqual([]);
    });

    it('records nothing the assistant has stopped importing', () => {
        // Also the control: a reader that found no imports would make the
        // assertion above pass, and every entry stale here.
        const used = new Set(reached.flatMap((r) => r.usecases));
        console.log(`[assistant-writes] ${reached.length} file(s), ${used.size} usecase import(s)`);
        expect([...READ_USECASES].filter((u) => !used.has(u))).toEqual([]);
    });

    it('has no write on the list of reads', () => {
        expect([...READ_USECASES].filter((u) => WRITE_VERBS.test(u.split('#')[1]))).toEqual([]);
    });

    describe('a planted write is caught', () => {
        const TOOLS = 'src/app-layer/ai/assistant/tools.ts';

        it.each([
            'receiveStock', 'adjustStock', 'recordHarvestLot', 'markOperationParcel', 'postEntry',
            'moveLot', 'blendLots', 'applyTreatment', 'correctTreatment', 'completeTask', 'reverseEntry',
            'createLogEntry',
        ])('%s, imported by name', (name) => {
            const src = `import { ${name} } from '@/app-layer/usecases/inventory';`;
            expect(notKnownToBeReads(TOOLS, src)).toEqual([`inventory#${name}`]);
            // …and it could not be talked onto the list either.
            expect(WRITE_VERBS.test(name)).toBe(true);
        });

        it.each([
            ['renamed to look like a read', `import { adjustStock as listStock } from '@/app-layer/usecases/inventory';`, 'inventory#adjustStock'],
            ['by a relative path', `import { adjustStock } from '../../usecases/inventory';`, 'inventory#adjustStock'],
            ['as a whole module', `import * as stock from '@/app-layer/usecases/inventory';`, 'inventory#*'],
            ['inside a tool', `async function run() { const { adjustStock: go } = await import('@/app-layer/usecases/inventory'); }`, 'inventory#adjustStock'],
            ['inside a tool, called at once', `async function run() { (await import('@/app-layer/usecases/inventory')).adjustStock(); }`, 'inventory#adjustStock'],
            ['inside a tool, kept whole', `async function run() { const m = await import('@/app-layer/usecases/inventory'); }`, 'inventory#*'],
            ['handed on', `export { adjustStock } from '@/app-layer/usecases/inventory';`, 'inventory#adjustStock'],
            ['under a name borrowed from another module', `import { listTasks } from '@/app-layer/usecases/inventory';`, 'inventory#listTasks'],
        ])('%s', (_how, src, expected) => {
            expect(notKnownToBeReads(TOOLS, src)).toEqual([expected]);
        });

        it('and a recorded read, or a type, is not', () => {
            const src = [
                `import { listTasks } from '@/app-layer/usecases/task';`,
                `import type { StockRow } from '@/app-layer/usecases/inventory';`,
                `import { type LotRow } from '@/app-layer/usecases/inventory';`,
            ].join('\n');
            expect(usecasesReachedBy(TOOLS, src)).toEqual(['task#listTasks']);
            expect(notKnownToBeReads(TOOLS, src)).toEqual([]);
        });
    });

    it('the propose module DERIVES its draft fields from production schemas', () => {
        // Rewritten by #2632. It asserted the import of `CreateLogEntrySchema`
        // by name, which was right about the principle and wrong about the
        // schema: no mounted create form posts that body on either client, and
        // a treatment draft cannot satisfy the whole production schema anyway
        // (`parcelIds`, `doseValue` and `doseUnitId` are required and all three
        // are the person's to supply).
        //
        // So the assertion is now about the DERIVATION rather than one name: a
        // production schema per kind, and the draft fields lifted off its
        // `.shape`. A hand-written copy of the field types would be a second
        // answer to "what may this body contain", and two answers diverge.
        // Comments blanked, strings INTACT: the subject here is the string
        // VALUES in `PROPOSAL_KINDS`, and `{ strings: true }` blanks exactly
        // what this reads — it reported "0 kind(s)" on the first run. The
        // helper's rule is `strings: true` when the subject is a call or a
        // structure, and plain when the subject is the text itself.
        const code = blankNonCode(readFileSync(path.join(REPO_ROOT, PROPOSE), 'utf8'));
        // Both homes of a production body schema (CLAUDE.md: shared ones in
        // `@/lib/schemas`, backend ones under `@/app-layer/schemas/`). The
        // `cost` kind (owner, 2026-11-20) derives from `CreateCostEntrySchema`,
        // which lives in the second; counting only the first made a properly
        // derived kind read as one with no production schema.
        // `page_form` has a file of its own: the web forms, a schema each.
        const fromSchemas = [PROPOSE, PAGE_FORM_DRAFT]
            .flatMap((file) => namedImportsOf(file))
            .filter((g) => g.module === '@/lib/schemas' || g.module.startsWith('@/app-layer/schemas/'))
            .flatMap((g) => g.names);
        const kinds = (code.match(/PROPOSAL_KINDS = \[([^\]]*)\]/)?.[1] ?? '')
            .split(',')
            .map((k) => k.trim())
            .filter(Boolean);

        console.log(
            `[assistant-propose] ${kinds.length} kind(s), ${fromSchemas.length} production ` +
                `schema(s): ${fromSchemas.join(', ') || 'none'}`,
        );
        // One production schema per kind, at least.
        expect(kinds.length).toBeGreaterThanOrEqual(1);
        expect(fromSchemas.length).toBeGreaterThanOrEqual(kinds.length);
        for (const name of fromSchemas) expect(name).toMatch(/Schema$/);
        // The derivation itself: fields come off a schema's shape.
        expect(code).toMatch(/\.shape\b/);
    });

    it('every proposal KIND names a body some MOUNTED create form posts (#2632)', () => {
        // The assertion that would have caught #2632, and the reason this file
        // exists in its new shape.
        //
        // A proposal kind is a CLAIM that a form will open filled. It was only
        // ever checked that the schema was real and that the server writes
        // nothing — never that a form consumes the draft. `journal-entry` was
        // validated against `POST /journal`'s body, and the only component
        // that posts that body is mounted exclusively for EDITING
        // (`journal/[id]/page.tsx`, always with an `initial.id`), because the
        // owner replaced the free-form create form on #1740.
        //
        // So: for each kind, the route it drafts for must be posted by a
        // component that some PAGE mounts. `existing-is-not-mounted`, applied
        // to a form rather than a route.
        /**
         * Kinds with NO web form, each with the reason — this repo can only
         * see the web, and the phone is a different repository.
         *
         * Recorded rather than exempted-by-weakening: the rule stays "a kind
         * must name a form that exists", and an entry here is a statement that
         * the form exists on the OTHER client. When the web grows the form,
         * this test fails as a stale entry and the line is deleted — which is
         * the direction that keeps the list honest.
         */
        const NO_WEB_FORM: Record<string, string> = {
            field_note: 'Phone-only. The web lists the comments of a parcel and has no box to write one in (measured 2026-12-24); agrent-ios posts them from the parcel screen.',
            'change.diary_record': 'Phone-only. The web shows a recorded treatment or activity and can delete it, but has no form that corrects one (measured 2026-12-24); agrent-ios has both, «Коригирай» on the record.',
            activity: 'Phone-only. No web component posts /journal/activities — measured 2026-11-01. agrent-ios has the form (its ActivityKind is PRUNE/CULTIVATE/HARVEST); the web shows such a proposal as text until it grows one.',
        };
        // Strings intact, for the reason the sibling test records.
        const code = blankNonCode(readFileSync(path.join(REPO_ROOT, PROPOSE), 'utf8'));
        const kinds = (code.match(/PROPOSAL_KINDS = \[([^\]]*)\]/)?.[1] ?? '')
            .split(',')
            .map((k) => k.trim().replace(/^'|'$/g, ''))
            .filter(Boolean);
        expect(kinds.length).toBeGreaterThanOrEqual(1);

        const clients = collectSourceFiles({ roots: ['src/app', 'src/components'], floor: 200 });
        // Each file read once, not once for every form: with forty of them that
        // was over a minute, and the audit of this guard's own selectors runs
        // it many times over.
        const once = (options: { strings: boolean }) => {
            const read = new Map<string, string>();
            return (file: string): string => {
                const known = read.get(file);
                if (known !== undefined) return known;
                const text = blankNonCode(readFileSync(file, 'utf8'), options);
                read.set(file, text);
                return text;
            };
        };
        const withStrings = once({ strings: false });
        const withoutStrings = once({ strings: true });
        const readings: string[] = [];
        // A kind with no recorded route is itself the failure: somebody added
        // one without saying which form opens it.
        expect(kinds.filter((k) => routesOfKind(k).length === 0)).toEqual([]);
        for (const [kind, route] of kinds.flatMap(routesOfKind)) {

            // Components that POST that route.
            // A `[segment]` is an interpolation in the client's code. The end
            // is anchored for these, or `…/comments` would match a longer path.
            const posted = new RegExp(
                route
                    .split(/\[[^\]]+\]/)
                    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
                    .join('\\$\\{[^}]+\\}'),
            );
            // The person's own routes are built in two steps: a constant for the
            // conversation, then its tail. Both halves in one file is a poster.
            const [head, tail] = route.split(/\[[^\]]+\]/);
            const inTwoSteps = (c: string) =>
                route.startsWith('/') && c.includes(`/api${head}\${`) && c.includes(`}${tail}\``);
            const posters = clients.filter((f) => {
                if (!/\.tsx$/.test(f)) return false;
                const c = withStrings(f);
                return posted.test(c) || inTwoSteps(c);
            });
            // …and of those, the ones some page MOUNTS, or that are a page.
            const mounted = posters.filter((f) => {
                const base = path.basename(f).replace(/\.tsx$/, '');
                if (/^page$/.test(base)) return true;
                const mount = new RegExp(`<${base}[\\s/>]`);
                return clients.some((other) => other !== f && mount.test(withoutStrings(other)));
            });
            const hasWebForm = mounted.length > 0;
            const declaredPhoneOnly = kind in NO_WEB_FORM;
            readings.push(
                `${kind} -> ${route}: ${posters.length} poster(s), ${mounted.length} mounted`
                    + (declaredPhoneOnly ? ' [declared phone-only]' : ''),
            );
            // A kind needs a form on SOME client: a mounted web one, or a
            // written statement that the phone has it.
            expect({ kind, servedByAForm: hasWebForm || declaredPhoneOnly }).toEqual({
                kind,
                servedByAForm: true,
            });
            // And no stale entry: a kind declared phone-only that the web now
            // serves should lose its line, or the asymmetry outlives the fact.
            expect({ kind, declaredPhoneOnlyButWebHasOne: declaredPhoneOnly && hasWebForm }).toEqual(
                { kind, declaredPhoneOnlyButWebHasOne: false },
            );
            // The reason has to be a real one.
            if (declaredPhoneOnly) expect(NO_WEB_FORM[kind].length).toBeGreaterThan(60);
        }
        console.log(`[assistant-propose] ${readings.join('\n  ')}`);
    });
});
