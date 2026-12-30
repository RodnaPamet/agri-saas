/**
 * Which tenant-scoped models SURVIVE `resetDatabase` is a ledger, not a
 * surprise — #2930.
 *
 * ## The defect this exists for
 *
 * `tests/helpers/db.ts` holds a hand-maintained seed list of tables to
 * `TRUNCATE … CASCADE`. The exchange shipped after that list was written and
 * nobody added its three tables, so a reused base database accumulated them:
 * measured 2026-11-09, 31 `ExchangeListing`, 17 `ExchangeThread` and 14
 * `ExchangeMessage` rows in `agri_saas_test_c1a111b87`.
 *
 * `market-prices-pull` then failed 6 of 8 with nothing wrong in the code. It
 * seeds three listings at 200/220/240 and asserts a published median of 220;
 * it got 215.38, because `runMarketPricesPull` reads EVERY ACTIVE listing for
 * the commodity. Deleting the 31 rows: 8 of 8.
 *
 * The list had already been wrong in the REMOVAL direction (it named
 * `Membership`, which was never a model here, plus `Risk` and 18 GRC tables,
 * every one swallowed by a `catch`). That half is fixed and now throws. This
 * is the ADDITION direction, and nothing detected it.
 *
 * ## Why the check is the completeness, not the list
 *
 * Deriving the list wholesale is WRONG and the helper's docblock says why:
 * `Tenant`, `User` and the fixture scaffolding must survive a reset, and
 * several suites depend on that. So the derived thing is which models a reset
 * LEAVES BEHIND, held against a committed ledger — the shape
 * `personal-data-registry-complete` uses one table over.
 *
 * ## The population is NOT "tenant-scoped and unlisted"
 *
 * `TRUNCATE … CASCADE` propagates transitively to every table with a foreign
 * key into the one being truncated, so the twelve listed names clear 52.
 * Reasoning from the list directly gets it backwards in the dangerous
 * direction — "my model is not listed, so its rows survive" is false for 40 of
 * them. The population here is the CLOSURE's complement among tenant-scoped
 * models.
 *
 * ## The instrument, and the two cross-checks that make it trustworthy
 *
 * The closure comes from `parseSchemaModels()` — the shared structured schema
 * parser the two index guardrails already stand on — so this guard needs no
 * database and runs in every shard. The FK direction is read off `isList`: in
 * Prisma the side declaring `@relation(fields: […])` is never the list side,
 * and that is the direction `TRUNCATE … CASCADE` follows.
 *
 * Prisma's DMMF was the obvious source and is unusable for it. Measured
 * 2026-12-11: `relationFromFields` and `isList` are `undefined` on EVERY
 * relation field of `Prisma.dmmf` under the installed Prisma 7, so a
 * DMMF-based closure returned the 12 seeds unchanged whatever it was asked. A
 * uniform answer across every input is the tell, and it is the same shape as
 * the `isRequired` probe #1597 was misled by.
 *
 * Three instruments were compared rather than one trusted, and all three agree
 * on 52 — the same 52 NAMES, not merely the same count:
 *
 *   - `parseSchemaModels()` + the `isList` rule (what ships here);
 *   - a hand-rolled parse of every `@relation(fields: […])` line;
 *   - the live database's own `pg_constraint` graph for this checkout
 *     (`agri_saas_test_cde5cee23`, 268 FK constraints).
 *
 * The helper's docblock records 54 from 293 constraints, measured on a
 * DIFFERENT checkout's database (`agri_saas_test_c1a111b87`, 183 tables
 * against this one's 178). Neither is wrong; the per-checkout hash is why they
 * differ. `agri_saas_test` itself — what `.env.test` configures — holds ZERO
 * tables, so a raw `pg` read of the configured URL answers about nothing.
 *
 * The hand-rolled parse is gone from this file for a second reason:
 * `file-collection-is-not-silently-empty` refuses a hand-rolled `readdirSync`
 * walk, and it caught this guard's first draft. Standing on the shared parser
 * satisfies that rule and removes a second place for the schema grammar to be
 * understood slightly differently.
 */
import fs from 'node:fs';
import path from 'node:path';

import { parseSchemaModels, type SchemaModel } from '../helpers/prisma-schema-models';

const ROOT = path.resolve(__dirname, '../..');
const HELPER = path.join(ROOT, 'tests/helpers/db.ts');

/**
 * Tenant-scoped models a reset LEAVES BEHIND, as a committed ledger.
 *
 * A SET rather than a count, because a count is satisfied by one model
 * arriving as another leaves. Most entries belong here — settings,
 * credentials, memberships and the knowledge base are fixture scaffolding that
 * suites depend on surviving. The ones to look at twice are the content-shaped
 * ones a suite might AGGREGATE over, which is the shape that bit:
 * `Contract`, `GrainDelivery`, `Item`, `Notification`, `Season`,
 * `CropType`, `UsageEvent`, `AiUsageEvent`, `ComplianceSnapshot`.
 *
 * When this fails, the question is not "how do I make it pass". It is: does a
 * suite assert on an aggregate over this model's rows? If yes, add the table
 * to `resetDatabase` — remembering that adding one adds its whole FK subtree.
 * If no, add it here.
 */
const SURVIVES_A_RESET: readonly string[] = [
    'AiUsageEvent', 'Art70Filing', 'AssetKeySequence', 'AssistantConversation', 'AssistantStageTiming',
    'AssistantTurn', 'BillingAccount', 'BillingEvent', 'ComplianceSnapshot',
    'Contract', 'CropType', 'CropVariety', 'CropYieldForecast', 'EpordNotice', 'FarmBrand', 'FarmMarker',
    'FarmClaimRegisterEntry', 'FarmIdentityClaim', 'FarmProfile', 'GoogleOAuthState', 'GrainDelivery',
    'IntegrationConnection', 'IntegrationExecution', 'IntegrationSyncMapping', 'IntegrationWebhookEvent',
    'Item', 'KnowledgeAcknowledgement', 'KnowledgeArticle', 'KnowledgeArticleVersion',
    'KnowledgeChunk', 'LandOwner', 'LandOwnerHeir', 'LandOwnerShare', 'LandProperty', 'NativeAuthCode', 'NativeRefreshToken', 'Notification',
    'NotificationOutbox', 'OwnerRentPayout', 'PushSubscription', 'RentProducePrice', 'ScimGroup', 'Season',
    'IdempotentRequest', 'TaskKeySequence', 'TaskTemplate', 'TenantApiKey', 'TenantCustomRole', 'TenantDocumentSettings',
    'TenantEntraGroupMapping', 'TenantIdentityProvider', 'TenantInvite', 'TenantMembership',
    'TenantModuleSettings', 'TenantNotificationSettings', 'TenantOnboarding', 'TenantScimToken',
    'TenantSecuritySettings', 'TreatmentCorrection', 'TreatmentGroup', 'UsageEvent',
    'UserIdentityLink', 'UserInterest', 'UserMfaEnrollment', 'UserNotificationPreference',
    'UserSession',
];

/**
 * child -> the models it holds a foreign key INTO.
 *
 * A NON-LIST relation field whose type is another model. The side declaring
 * `@relation(fields: […])` is never the list side in Prisma, and that is the
 * direction a cascade follows — so a list field is the BACK-reference and must
 * not be counted, or every parent would also look like a child and the closure
 * would swallow the schema.
 */
function fkParents(models: SchemaModel[]): Map<string, Set<string>> {
    const names = new Set(models.map((m) => m.name));
    const parentsOf = new Map<string, Set<string>>();
    for (const m of models) {
        const parents = new Set<string>();
        for (const f of m.fields) {
            // `names.has` also drops enum- and scalar-typed fields.
            if (!f.isList && names.has(f.type)) parents.add(f.type);
        }
        parentsOf.set(m.name, parents);
    }
    return parentsOf;
}

/** The seed list `resetDatabase` truncates, parsed from the helper. */
function seedTables(): string[] {
    const src = fs.readFileSync(HELPER, 'utf8');
    const block = src.match(/const tables = \[([\s\S]*?)\];/);
    expect(block).not.toBeNull();
    return [...block![1].matchAll(/'([A-Za-z0-9_]+)'/g)].map((m) => m[1]);
}

/** Every model reachable from `seeds` by following FKs downward. */
function truncateClosure(seeds: readonly string[], parentsOf: Map<string, Set<string>>): Set<string> {
    const closure = new Set(seeds);
    let grew = true;
    while (grew) {
        grew = false;
        for (const [child, parents] of parentsOf) {
            if (closure.has(child)) continue;
            for (const parent of parents) {
                if (closure.has(parent)) {
                    closure.add(child);
                    grew = true;
                    break;
                }
            }
        }
    }
    return closure;
}

describe('resetDatabase covers the tenant surface it claims to (#2930)', () => {
    const models = parseSchemaModels();
    const parentsOf = fkParents(models);
    const seeds = seedTables();
    const closure = truncateClosure(seeds, parentsOf);
    const tenantScoped = models.filter((m) => m.hasField('tenantId')).map((m) => m.name);
    const survivors = tenantScoped.filter((m) => !closure.has(m)).sort();
    const modelNames = new Set(models.map((m) => m.name));

    it('reports the population it covers', () => {
        console.log(
            `[reset-database-coverage] ${models.length} model(s), ${seeds.length} seed table(s) `
                + `clearing ${closure.size} by FK cascade; ${tenantScoped.length} tenant-scoped, `
                + `${tenantScoped.length - survivors.length} cleared, ${survivors.length} surviving`,
        );
        // Floors on the DETECTOR, not on the product. Zero models or zero
        // seeds means a parse stopped matching, which reads identically to a
        // schema where everything is cleared.
        expect(models.length).toBeGreaterThanOrEqual(150);
        expect(seeds.length).toBeGreaterThanOrEqual(10);
        expect(tenantScoped.length).toBeGreaterThanOrEqual(80);
    });

    it('every surviving tenant-scoped model is in the ledger, and every ledger entry still survives', () => {
        // Both directions. An unledgered survivor is the exchange defect
        // again; a ledger entry that no longer survives means the model was
        // dropped or is now cleared, and leaving it here would reserve a name
        // for whatever is created next — the stale-baseline shape that cost
        // #1285 four pre-approved paths.
        expect(survivors).toEqual([...SURVIVES_A_RESET].sort());
    });

    it('every seed table is still a model', () => {
        // The REMOVAL direction, which has already been wrong once: the list
        // named `Membership`, `Risk` and 18 GRC tables after they were gone.
        // `resetDatabase` throws on an unknown table now, but only when a
        // suite actually runs it against a database — this says so without one.
        const unknown = seeds.filter((t) => !modelNames.has(t));
        expect(unknown).toEqual([]);
    });

    it('CONTROL: the closure reaches models nobody listed', () => {
        // Without this, a closure that stopped expanding would report the 12
        // seeds and ~89 survivors, and the ledger would simply be longer —
        // green, and wrong in the direction that destroys a fixture. These
        // four are named in the helper's own docblock as cascade-reached.
        for (const model of ['Parcel', 'LogEntry', 'CostEntry', 'InventoryLot']) {
            expect({ model, cleared: closure.has(model) }).toEqual({ model, cleared: true });
        }
        expect(closure.size).toBeGreaterThan(seeds.length * 2);
    });

    it('CONTROL: the closure derivation follows FKs transitively, and only downward', () => {
        // Proved on a crafted graph rather than inferred from the real one.
        // `C` is two hops from the seed; `Parent` is on the OTHER side of
        // A's relation and must NOT be swallowed — a derivation that counted
        // relation fields without `fields:` would pull in every parent and
        // report almost everything as cleared.
        const crafted = new Map<string, Set<string>>([
            ['A', new Set(['Seed'])],
            ['B', new Set(['A'])],
            ['C', new Set(['B'])],
            ['Unrelated', new Set(['Elsewhere'])],
            ['Parent', new Set()],
        ]);
        const got = truncateClosure(['Seed'], crafted);
        expect([...got].sort()).toEqual(['A', 'B', 'C', 'Seed']);
    });

    it('CONTROL: a relation field without `fields:` is not read as a foreign key', () => {
        // The parse rule the control above asserts behaviourally, asserted on
        // the real schema: `FileRecord` declares `locationSpatialFiles
        // Location[]` — the back-reference to a relation `Location` owns — so
        // if that counted, `FileRecord` would be a child of `Location` and
        // the closure would run upward through the whole land surface.
        expect(parentsOf.get('FileRecord')?.has('Location')).toBe(false);
        expect(parentsOf.get('Location')?.has('FileRecord')).toBe(true);
    });
});
