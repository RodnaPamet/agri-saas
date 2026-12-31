/**
 * The assistant's tools — a CLOSED set, each reading through a usecase that
 * enforces its own permission — #2578.
 *
 * ## This is where the permission question actually lives
 *
 * `api-permission-coverage` carries a carve-out for the stream route, and its
 * reason is that a single route-level permission would have to be the UNION of
 * every tool's — too WIDE, granting through one gate what four gates refuse
 * separately. That reason is only honest if the per-tool checks exist, so the
 * carve-out carries a revisit trigger saying this PR must touch it.
 *
 * Each tool's `run` calls a USECASE, never a repository. The usecase asserts
 * its own policy — `listTasks` opens with `assertCanReadTasks(ctx)` — so a
 * READER who may not see tasks gets a refusal from the same code path the
 * HTTP route would have used. `tests/guards/assistant-tools-go-through-usecases.test.ts`
 * holds that: a tool reaching a repository directly would bypass the policy
 * and is what the guard refuses.
 *
 * ## Arguments come from the MODEL, so they are validated like a request body
 *
 * Every tool declares a Zod schema and `.strict()`. A hallucinated argument is
 * a refused tool call, not a query. Two narrower decisions inside that:
 *
 * - **No free-text search parameter.** `TaskFilters.q` exists and is
 *   deliberately not exposed. It is parameterised so there is no injection,
 *   but handing a model a free-text channel into a database query buys
 *   little — "what is overdue" needs `due`, not prose — and it is the one
 *   argument whose content cannot be bounded by a charset. Same reasoning as
 *   the page context excluding the toolbar's search term.
 * - **No encrypted free-text columns in the result.** `Task.description` and
 *   `Task.resolution` are in `ENCRYPTED_FIELDS`; the extension decrypts them
 *   on read, so a projection that names them would hand the model the farm's
 *   longest and most sensitive free text to answer a list-level question. A
 *   later single-task tool can fetch one deliberately.
 */
import { TASK_DUE } from '@/lib/tasks/due-window';
import {
    ExchangeKind,
    ExchangeSide,
    LocationKind,
    LocationStatus,
    type ModuleKey,
    WorkItemStatus,
} from '@prisma/client';
import { z } from 'zod';

import { listCostEntries } from '@/app-layer/usecases/cost-entry';
import { listActiveListings } from '@/app-layer/usecases/exchange';
import { listLocationsPaginated } from '@/app-layer/usecases/location';
import { assertModuleEnabled } from '@/app-layer/usecases/modules';
import {
    analyzeBlockRisk,
    getParcelRiskHistory,
    HISTORY_DEFAULT_DAYS,
    HISTORY_MAX_DAYS,
    HISTORY_MIN_DAYS,
} from '@/app-layer/usecases/parcel-risk';
import { getPriceTrends } from '@/app-layer/usecases/trends';
import { choosePriceSeries } from '@/lib/market/price-choice';
import { getGrainNetWorth } from '@/app-layer/usecases/grain-net-worth';
import { assertCanRead, isWithheld } from '@/app-layer/policies/common';
import { enforceApiKeyScope } from '@/lib/auth/api-key-auth';
import { forbidden } from '@/lib/errors/types';
import { assertNotPastDueRestricted } from '@/lib/billing/entitlements';
import { buildCalculatorPayload } from '@/lib/grain/calculator-payload';
import { resolveRequestLocale } from '@/lib/i18n/request-locale';
import { TREND_CHARTABLE, TrendRange } from '@/app-layer/schemas/trends.schemas';
import { assertFeatureEnabled } from '@/lib/feature-flags';
import { enumLabel } from '@/lib/assistant/enum-labels';
import { PAGE_FORMS, type PageFormName } from '@/lib/assistant/page-forms';
import { ASSISTANT_SCREENS, type AssistantScreen } from '@/lib/assistant/screens';
import { translateFor } from '@/lib/i18n/server-messages';
import { INSURANCE_COVER_KEYS } from '@/lib/insurance/cover';
import { INSURED_CROP_KEYS } from '@/lib/insurance/products';
import { DAY_KEY_PATTERN, farmToday } from '@/lib/calendar-day-key';
import { LUNAR_TIME_ZONE, lunarRange } from '@/lib/lunar/lunar-day';
import { CROP_GROUPS, recommendationKey } from '@/lib/lunar/rules';
import { neutraliseFence } from '@/app-layer/usecases/assistant-conversation';
import {
    RECALL_MAX_EXCERPTS,
    searchPastConversations,
} from '@/app-layer/usecases/assistant-conversations-control';
import { listLogEntriesPaginated } from '@/app-layer/usecases/journal';
import { listTasks } from '@/app-layer/usecases/task';
import { checkSprayInRegister } from '@/app-layer/usecases/register-check';
import { listProductsAgainst } from '@/app-layer/usecases/register-products';
import { unusualDose } from '@/app-layer/usecases/usual-dose';
import { getSoilSection } from '@/app-layer/usecases/knowledge';
import { getFarmSectorStatistics } from '@/app-layer/usecases/farm-sector-statistics';
import { SECTOR_TOPICS } from '@/lib/agro/sector-statistics/survey';
import { SOIL_SECTION_IDS, soilLanguage } from '@/lib/knowledge/soil-guide';
import type { RequestContext } from '@/app-layer/types';
import { sanitizeUntrusted } from '@/app-layer/ai/safety/sanitize-untrusted';
import type { AiToolDef } from '@/app-layer/ai/provider/types';
import { FARM_TASK_TYPE_KEYS } from '@/lib/agriculture/farm-task-types';
import { cropValue, weedValue } from './catalogue-words';
import { CHANGE_SUBJECTS, type ChangeSubject } from './change-draft';
import { prepareChange, proposeChangeDef, ProposeChangeToolArgs } from './changes';
import { formsOf, NO_FORM_FOR_THEM, pageFormDef, type PageFormTool, preparePageForm } from './farm-drafts';
import {
    prepareInsurance,
    prepareListing,
    prepareMessage,
    prepareOfferRequest,
    proposeMessageDef,
} from './market-drafts';
import {
    DiaryFormToolArgs,
    DocumentFormToolArgs,
    FarmFormToolArgs,
    GrainFormToolArgs,
    MachineFormToolArgs,
    PlanningFormToolArgs,
    ProductFormToolArgs,
    RentFormToolArgs,
    StaffFormToolArgs,
} from './page-form-draft';
import { dayKeyInTz, FARM_TIME_ZONE, farmDayRange } from '@/lib/calendar-day-key';
import { PERSON_NOTE, resolvePerson } from './people';
import { stageLabelsOf, stageSaid } from '@/lib/agro/growth-stages';
import { listTenantCropTotals } from '@/app-layer/usecases/parcel';
import { cropLabelForDocument, loadDocumentCropLabels } from '@/app-layer/reports/crop-label';
import { oneCropProblem, resolveOneParcel, resolvePlace } from './place';
import { soilAnalysesFor } from './soil';
import { whatFollows } from './field-conclusions';
import { mayHarvest } from './waiting';
import { ON_SCREEN_ARG, type OpenRecord } from './open-record';
import { openTaskById, resolveOpenTask } from './task-words';
import { buildDiaryOffers, DiaryDocumentOfferSchema, OfferDiaryDocumentArgs, type DiaryDocumentOffer } from './documents';
import { buildFileOffers, FileOfferSchema, OFFERED_FILES, OfferFileArgs, type FileOffer } from './files';
import { linksFromPages, linksFromRows, type AssistantLink, type LinkShape } from './links';
import { answerAgrentServices } from './agrent-services';
import { productMeant, stockOnHand } from './stock';
import {
    openScreen,
    OpenScreenArgs,
    openScreenDef,
    openScreenForModel,
    ScreenTargetSchema,
    type OpenScreenResult,
    type ScreenTarget,
} from './open-screen';
import { KINDS_BEFORE_THE_HEADER } from './openable-proposals';
import { isConfinedOperator } from './operator-scope';
import { operatorTools } from './operator-tools';
import { MAY_ONLY_LOOK } from './prepare-result';
import type { ScreenClient } from './openable-screens';
import {
    ACTIVITY_KIND_VALUES,
    COST_CATEGORY_VALUES,
    MESSAGE_TARGETS,
    missingCostItems,
    proposeDraft,
    ProposeCostToolArgs,
    ProposeActivityArgs,
    ProposeTreatmentToolArgs,
    missingStockItems,
    emptyTreatmentItems,
    missingTreatmentItems,
    ProposeStockReceiptArgs,
    missingParcelRecordItems,
    missingTaskItems,
    ProposeCropSeasonToolArgs,
    ProposeFieldNoteToolArgs,
    ProposeInsuranceToolArgs,
    ProposeListingToolArgs,
    ProposeMessageToolArgs,
    ProposeOfferRequestToolArgs,
    ProposeTaskCloseToolArgs,
    ProposeTaskCommentToolArgs,
    ProposeTaskToolArgs,
    ProposeWeedsToolArgs,
    STOCK_CATEGORY_VALUES,
    STOCK_UNIT_KEYS,
    TREATMENT_KIND_VALUES,
    type AssistantProposal,
    type MessageTarget,
    type ProposalKind,
} from './propose';
import { toPublicListing } from '@/lib/exchange/public-listing';
import { LOG_ENTRY_TYPE_VALUES } from '@/lib/schemas';

/** How much of one tool result may reach the model. */
export const TOOL_RESULT_MAX_CHARS = 4000;

/**
 * A page-linking result as the MODEL sees it: each row's `route` removed.
 * The links under the answer are built from the full result first, so the
 * person still gets them; the model just has no web path to print.
 */
export function withoutRoutes(result: unknown): unknown {
    if (!result || typeof result !== 'object') return result;
    const r = result as { rows?: unknown };
    if (!Array.isArray(r.rows)) return result;
    return {
        ...r,
        rows: r.rows.map((row) => {
            if (!row || typeof row !== 'object') return row;
            const { route: _route, ...rest } = row as { route?: unknown } & Record<string, unknown>;
            return rest;
        }),
    };
}

/**
 * Text another farm wrote, on its way to this farm's model. It is read as
 * data: it cannot open or close one of the prompt's own blocks, and a line
 * shaped like an instruction is replaced. The prompt says the rest, because
 * these patterns are English and a listing is usually not.
 */
function fromAnotherFarm(text: string): string {
    return sanitizeUntrusted(neutraliseFence(text));
}

export interface ToolOutcome {
    readonly ok: boolean;
    /** Serialised for the model. Already truncated if it had to be. */
    readonly content: string;
    readonly truncated: boolean;
    /**
     * The tool's own answer is INCOMPLETE — it did not gather everything that
     * exists — #2639.
     *
     * Set by a tool that KNOWS its result is partial, and collected by the
     * loop into a coded halt, exactly as `truncated` is. The point is that the
     * disclosure stops depending on the model: `analyze_block_risk` returns
     * `analysed`/`total` and its description asks for them, but a description
     * is a request and the prose is the model's. agrent-ios made the
     * observation that settles it — the phone renders nothing from the
     * payload, so the answer prose is the ONLY place the pair can be lost.
     *
     * Not inferred from `content`: a flag the tool sets is checkable, where
     * re-parsing a serialised projection is the `a-detector-reads-the-
     * serialised-form` problem.
     */
    readonly partial?: boolean;
    /**
     * The links this result supports, built HERE from the rows rather than
     * parsed back out of `content` — which would have to survive truncation
     * and would reintroduce the fabrication risk the server-built design
     * removes.
     */
    readonly links: readonly AssistantLink[];
    /**
     * A prepared draft, when the tool was a PROPOSE tool. Nothing is written —
     * see `propose.ts` and the guard that holds it.
     */
    readonly proposal: AssistantProposal | null;
    /**
     * What the person may download — agri-saas#3158, #3900. Built by
     * `documents.ts` and `files.ts` from what the tool READ, re-validated in
     * `runTool`, and absent unless the tool offers documents. Nothing is
     * generated until the person taps.
     */
    readonly documents?: readonly DocumentOffer[];
    /**
     * The screen to open, and the places to choose between when several match
     * (#3897). Built by `open-screen.ts` from the action list and the farm's
     * own rows, re-validated in `runTool`.
     */
    readonly open?: ScreenTarget;
    readonly choices?: readonly ScreenTarget[];
    /** The answers a form's question can be given, for the app's buttons (#4123). Empty: it asks nothing. */
    readonly replies?: readonly string[];
    /** The result carried text other companies wrote. See `strangersText`. */
    readonly strangersText?: boolean;
    /**
     * Promotions to render as a DISTINCT block beside the answer — #2665.
     *
     * Server-BUILT from the rows, exactly like `links` and for the same
     * reason: the model must not author advertising text. Owner ruling
     * 2026-11-05 — "marked as a promotion and kept separate from its advice"
     * — and the separation is structural rather than a prompt request.
     *
     * Absent rather than empty when there are none, so a client need not
     * distinguish the two.
     */
    readonly promotions?: readonly AssistantPromotionBlock[];
}

/**
 * One promotion as the CLIENT renders it, carrying its own disclosure.
 *
 * Every field here exists because a regulation asks for it, not because it
 * reads well:
 *
 *   · `company` is DSA Art 26's "on whose behalf" — the advertiser's legal
 *     name, verbatim from `promotionDisclosures`, never the model's rendering
 *     of it.
 *   · `validTo` is the owner's "naming the company and the end date".
 *   · `safetyWording` is Reg. (EC) 1107/2009 Art 66's prescribed text for a
 *     plant protection product, and `null` for anything else — not an empty
 *     string, because "no wording applies" and "the wording is missing" are
 *     different states and only the second is a fault.
 */
export interface AssistantPromotionBlock {
    readonly id: string;
    readonly company: string;
    readonly product: string;
    readonly details: string | null;
    readonly validTo: string | null;
    readonly safetyWording: string | null;
}

/*
 * The serialiser row shapes, DECLARED (#2691).
 *
 * These exist to make `tsc` able to see a dropped `await`. `enumLabel` is
 * ASYNC — `translateFor` loads a catalogue bundle — and the maps below ran
 * through `(rows as Array<Record<string, unknown>>)`, which throws away the
 * type and leaves the mapped object literal declaring nothing. Measured by
 * agrent backend-1: against a TYPED target tsc reports
 * `Type 'Promise<string | null>' is not assignable to type 'string'`; through
 * that cast it reports nothing at all, and `[object Promise]` reaches the
 * model once PER ROW.
 *
 * So the fix for #2691 is not only resolving the labels — it is removing the
 * cast that would have let the resolution silently fail. Same cast, same file,
 * as the one that produced #2680's `.rows`-vs-`.items` defect.
 */
interface TaskRow {
    id: unknown;
    title: unknown;
    /** The farmer's word, never `ACTIVITY`. `null` when unresolvable. */
    status: string | null;
    priority: unknown;
    /** The farm's day, `YYYY-MM-DD`. */
    dueOn: string | null;
}

interface JournalRow {
    id: unknown;
    /** The treatment handle — what `offer_diary_document` takes (#3158). */
    treatmentGroupId: unknown;
    title: unknown;
    type: string | null;
    status: string | null;
    /** The farm's day, `YYYY-MM-DD`. */
    occurredOn: string;
    /** What was used and where: «какво пръсках вчера» is a question about these. */
    product: string | null;
    blocks: readonly string[];
}

/*
 * DECLARED for #2691's reason: every label below comes from `translateFor`,
 * which is ASYNC. Against a typed target `tsc` reports
 * `Type 'Promise<string>' is not assignable to type 'string'`; through a
 * `Record<string, unknown>` cast it reports nothing and `[object Promise]`
 * reaches the model once per day, which it then renders with full confidence.
 */
interface LunarDayRow {
    readonly date: string;
    /** «Коренов ден» etc. — the catalogue's word, never the enum. */
    readonly dayType: string;
    readonly phaseName: string;
    readonly sign: string;
    readonly element: string;
    readonly illuminationPercent: number;
    /**
     * Per crop group, the catalogue's own sentences — never the enum and never
     * the model's wording. The screen renders these exact strings, so a model
     * asked to phrase a recommendation would make the assistant and the
     * calendar disagree about the same day.
     */
    readonly recommendations: Readonly<Record<string, readonly string[]>>;
}

interface CostRow {
    id: unknown;
    category: string | null;
    /** In `currency`, never in cents. */
    amount: number;
    currency: string;
    incurredOn: string;
    product: string | null;
}

export interface AssistantTool {
    readonly def: AiToolDef;
    /**
     * What the model is told instead of `def` while the second AI switch is
     * off, for a basic tool whose answer is about THIS farm only with it on.
     */
    readonly basicDef?: AiToolDef;
    readonly args: z.ZodType<unknown>;
    /**
     * `access` is what the person allowed (see `ToolAccess`). Only a basic tool
     * that would otherwise narrow its answer to THIS farm reads it.
     */
    readonly run: (ctx: RequestContext, args: unknown, access: ToolAccess) => Promise<unknown>;
    /**
     * What an API KEY must hold for this tool to answer it: `read` on every
     * family listed, the path families `api-key-scope.ts` names. The assistant
     * is reachable with `assistant:write` alone, and that scope makes a key an
     * EDITOR, which every usecase below admits. Without this a key scoped to
     * the assistant could ask it for the farm's costs. REQUIRED, so a new tool
     * must answer; `[]` means it returns nothing of the farm's. `'person'`
     * refuses every key, `*` included. A signed-in person is unaffected.
     */
    readonly keyScopes: readonly string[] | 'person';
    /**
     * Whether this tool sends the farm's or the person's own records to the
     * provider — the SECOND AI switch (owner ruling 2026-12-22), «Асистентът да
     * вижда данните на стопанството». A tool marked true is not offered to the
     * model, and refused if asked for, unless that switch is on. REQUIRED, so
     * a new tool must answer; `false` only for a tool whose result is the
     * platform's own (prices, the soil guide, promotions, Agrent's services)
     * or is built from the question alone (an activity or cost draft).
     */
    readonly farmData: boolean;
    /**
     * How this tool's rows become links the answer can offer.
     *
     * Declared here rather than inferred, and checked against the generated
     * page-template set by `assistant-tools-go-through-usecases` — a tool
     * whose template is not a real screen would produce links that 404 on a
     * phone rather than failing in CI.
     */
    readonly link?: LinkShape;
    /**
     * This tool's rows become a server-built PROMOTIONS block (#2665).
     *
     * A boolean rather than a builder function, to match `link`'s precedent of
     * DATA on the registry: a guard can read the mapping off the table, and
     * the join that carries the disclosure lives in exactly one place
     * (`runTool`) rather than once per tool that might grow one.
     */
    readonly buildsPromotionBlock?: boolean;
    /** A PROPOSE tool: its result becomes a draft on the answer. */
    /**
     * An OFFER tool (#3158): its result's `documents` become downloads on
     * the answer, and the model reads back only what it says of them. A flag on the registry, like `buildsPromotionBlock`, so the
     * lifting lives once in `runTool`.
     */
    readonly offersDocument?: boolean;
    /** It offers a `file`, which only an app that says so has a button for (`offersFiles`). */
    readonly offersFiles?: boolean;
    /**
     * The tool that opens a screen (#3897): its result's `open` and `choices`
     * go on the answer, and the model reads back only their labels. Offered
     * only to an app that says it can open screens, and described with the
     * screens this person has, so its `def` is written per request.
     */
    readonly opensScreen?: boolean;
    /**
     * Its rows hold text written outside the farm: another farm's listing, a
     * supplier's advert. Such text can ask for something, so a turn that read
     * it never moves the person by itself (`tool-loop.ts`).
     */
    readonly strangersText?: boolean;
    /**
     * The per-tenant MODULE this tool's surface sits behind, asserted by
     * `runTool` before `run` — #2629.
     *
     * Declared here rather than called inside each `run` so it cannot be
     * forgotten in a body, and so a guard can read the mapping off the
     * registry. Absent means the surface gates no module, which is TRUE of
     * `/farm-tasks` — measured, not assumed.
     *
     * It belongs on the TOOL and not pushed down into the usecase: 52 route
     * files already assert it and 2 usecases do, so moving it would make
     * every one of those 52 a second copy of one policy. A tool is a new
     * CONSUMER of a route-level gate, and carries it the way a route does.
     */
    readonly module?: ModuleKey;

    /**
     * Whether this tool's result is INCOMPLETE, read off the projection it
     * just built — #2639.
     *
     * Declared on the registry rather than returned from `run`, so the
     * completeness question is answered beside the projection that knows it
     * and a guard can see which tools claim to answer it at all.
     */
    readonly isPartial?: (result: unknown) => boolean;
    /*
     * A note on the `as { hasMore?: boolean }` casts at the `isPartial` call
     * sites, since they look like the defect #2680 fixed and are not.
     *
     * `isPartial` takes `unknown` BY DESIGN — the registry cannot know each
     * tool's projection type — so those casts narrow a value this file itself
     * just built, at a seam declared to be untyped. The journal defect was a
     * cast over a DEPENDENCY's return: a shape this file does not own, where
     * `as` silenced the one check that would have caught a wrong field name.
     *
     * The line is ownership. Narrowing `unknown` at your own declared seam is
     * fine; asserting the shape of something you import is how a confident
     * empty ships.
     */

    /**
     * The proposal KIND this tool prepares, read by `runTool` — #2632.
     *
     * The kind rather than a boolean, so the kind is declared once on the
     * registry instead of hard-wired into `runTool`. It was `proposes: true`
     * with `proposeJournalEntry` named at the call site, which is why adding a
     * second kind meant editing the loop.
     */
    readonly proposes?: ProposalKind;
    /**
     * Links to whole screens rather than records (`agrent_services`), built by
     * `linksFromPages` from the tool's own result. A tool declares this or
     * `link`, never both.
     */
    readonly pageLinks?: boolean;
}

/**
 * Status values DERIVED from the schema enum, never retyped.
 *
 * I hand-wrote `['OPEN','IN_PROGRESS','BLOCKED','DONE','CANCELLED']` first and
 * two of those are not members — `DONE` and `CANCELLED` do not exist, while
 * `TRIAGED`, `PENDING_REVIEW` and `RESOLVED` do. `tsc` caught it as a type
 * mismatch against `TaskFilters.status`, but the runtime cost would have been
 * worse than a rejected argument: the JSON-Schema below is what the MODEL is
 * told the valid values are, so it would have been invited to send `DONE` and
 * the tool would have passed it to Prisma.
 *
 * `z.nativeEnum` and `Object.values` mean a schema change reaches both the
 * validator and the model's instructions without anybody editing this file —
 * `a-number-that-does-not-move`, applied to a vocabulary.
 */
const STATUS_VALUES = Object.values(WorkItemStatus);

/**
 * The ONLY argument `list_promotions` takes, and the omissions are the point.
 *
 * No `company`, no `limit`, no date range, no "include expired". Each would be
 * a way for the model to widen an advertising read — and the three
 * non-negotiable filters (reviewed, in-date, ПРЗ withheld while its wording is
 * unconfigured) live in the usecase's `where` precisely so no argument can
 * reach past them. A prompt is a request; a query is a guarantee.
 */
/**
 * Join the usecase's rows to their disclosures, dropping any that cannot be
 * disclosed — see the call site in `runTool` for why this is the second of two
 * fail-closed steps.
 *
 * The advertiser's name comes from the DISCLOSURE, not from the row: DSA Art 26
 * asks on whose behalf the advertisement is shown, and the disclosure module is
 * the authority on that string. Taking it from the promotion's own join would
 * be a second producer of one legally-named value.
 */
async function promotionBlockFromRows(result: unknown): Promise<AssistantPromotionBlock[]> {
    const rows = (result as { rows?: unknown }).rows;
    if (!Array.isArray(rows) || rows.length === 0) return [];
    const typed = rows as Array<{
        id: string;
        company: string;
        product: string;
        details: string | null;
        validTo: string | null;
    }>;
    const { promotionDisclosures } = await import('@/app-layer/usecases/promotion-disclosure');
    const disclosures = await promotionDisclosures(typed.map((r) => r.id));
    const byId = new Map(disclosures.map((d) => [d.id, d]));
    const out: AssistantPromotionBlock[] = [];
    for (const row of typed) {
        const d = byId.get(row.id);
        // ABSENT means undisclosable. Skip it — never fall back to the row's
        // own company name, which would show the advert and lose the control.
        if (!d) continue;
        out.push({
            id: row.id,
            company: d.advertiser,
            product: row.product,
            details: row.details,
            validTo: row.validTo,
            safetyWording: d.safetyWording,
        });
    }
    return out;
}

const ListPromotionsArgs = z
    .object({ product: z.string().trim().min(2).max(80).optional() })
    .strict();

const ListFarmTasksArgs = z
    .object({
        status: z.array(z.nativeEnum(WorkItemStatus)).max(STATUS_VALUES.length).optional(),
        due: z.enum(TASK_DUE).optional(),
    })
    .strict();

/**
 * Дневник filters the model may set — and the OMISSIONS are the decision.
 *
 * `LogEntryFilters` also carries `q`, `locationId`, `cropPlanId` and
 * `includeTaskWritten`. None is exposed:
 *
 * - `q` is free text into a query, excluded for the reason the task tool
 *   excludes it and the page context excludes the toolbar's search term;
 * - `locationId` and `cropPlanId` are record references the model would have
 *   to fabricate — the `links.ts` provenance problem, with no derivation to
 *   fall back on;
 * - **`includeTaskWritten` is excluded on an OWNER RULING**, not on taste. Its
 *   own docblock records it: «journal should be entered manually only and
 *   tasks list should appear only in tasks» (2026-10-10). The filter defaults
 *   to manual-only *because that is what the journal now means*, and exactly
 *   one caller opts out — `satellite-briefing`, whose job is to summarise the
 *   farm. A tool setting it would quietly widen the register against a ruling,
 *   and nothing in a prompt would show it. Asserted in the guard, not just
 *   left unwritten.
 */
const SearchPastConversationsArgs = z
    .object({
        query: z.string().min(2).max(120),
        from: z.string().optional(),
        to: z.string().optional(),
    })
    .strict();

const ListJournalArgs = z
    .object({
        type: z.array(z.string().min(1).max(64)).max(8).optional(),
        status: z.array(z.enum(['PLANNED', 'DONE'])).max(2).optional(),
        occurredFrom: z.string().max(40).optional(),
        occurredTo: z.string().max(40).optional(),
    })
    .strict();

/**
 * Expense filters the model may set. Same omissions, same reasons: no `q`, and
 * none of the six id arrays (`plantingIds`, `seasonIds`, `locationIds`,
 * `parcelIds`, `leaseIds`, `itemIds`).
 *
 * The dates arrive as STRINGS and the usecase takes `Date`, so they are parsed
 * here and a value that does not parse is refused — rather than handed on as
 * `Invalid Date`, which Prisma reports far from its cause.
 */
const ListCostsArgs = z
    .object({
        categories: z.array(z.string().min(1).max(64)).max(12).optional(),
        incurredFrom: z.string().max(40).optional(),
        incurredTo: z.string().max(40).optional(),
    })
    .strict();

/**
 * Борса facets. Every field mirrors a `ListingFilters` field that is an
 * ENUM or a NUMBER, and the omissions are the design:
 *
 * - `search` / `searchRegionCodes` / `searchCommodities` — free text into a
 *   query, which a browse question does not need and whose content cannot be
 *   bounded by a charset. The last two are additionally RESOLVED BY THE ROUTE
 *   from the oblast and crop catalogues, so a value invented here would not
 *   even be a region or commodity code.
 * - `excludeSellerTenantIds` — usecase-INTERNAL. `listActiveListings`
 *   computes it from `sellerTenantsWithExchangeOff()`, so accepting one from
 *   a caller would let a model UNHIDE sellers who switched the exchange off,
 *   or hide farms that did not. It is a privacy control shaped like a filter.
 *
 * The two enums come from Prisma rather than being written out, for the
 * reason the task tool's status list does: I once hand-wrote five work-item
 * statuses and three were wrong, and a JSON-Schema enum of values the
 * database does not have is a refusal the model cannot diagnose.
 */
const ListExchangeArgs = z.object({
    sides: z.array(z.nativeEnum(ExchangeSide)).max(2).optional(),
    kinds: z.array(z.nativeEnum(ExchangeKind)).max(4).optional(),
    commodities: z.array(z.string().min(1).max(64)).max(12).optional(),
    regionCodes: z.array(z.string().min(1).max(16)).max(28).optional(),
    minTonnes: z.number().nonnegative().max(1_000_000).optional(),
    maxTonnes: z.number().nonnegative().max(1_000_000).optional(),
}).strict();

/**
 * «Карта» facets. `q` is omitted for the reason it is omitted everywhere —
 * free text into a query — and `kind`/`status` come from Prisma so the
 * JSON-Schema cannot offer a value the database does not have.
 *
 * A Location is a «блок» when its kind is FIELD; BIN and STORAGE are grain
 * stores. The filter is exposed rather than hard-coded to FIELD because a
 * question about where grain sits is as legitimate as one about land.
 */
const ProposeStockReceiptToolArgs = ProposeStockReceiptArgs.extend({ newProduct: z.literal(true).optional() });

const ListStockArgs = z
    .object({ name: z.string().trim().min(1).max(120).optional(), belowMinimum: z.literal(true).optional() })
    .strict();
/** The model dropped a number it did not know, and asked about the block instead (#3901). */
const PARCELS_AS_SAID =
    'Parcel names or cadastral numbers, as said. A number beside a name belongs to it: «Север 30» goes here WHOLE, not '
    + '«Север» as a block, also when it sounds wrong. Never leave a number out: the result says when there is no such parcel.';

const RegisterProductsArgs = z.object({ crop: z.string().trim().min(1).max(60), against: z.string().trim().min(1).max(120) }).strict();

const HarvestWaitingArgs = z
    .object({
        block: z.string().trim().min(1).max(120).optional(),
        parcels: z.array(z.string().trim().min(1).max(64)).min(1).max(50).optional(),
        crop: z.string().trim().min(1).max(60).optional(),
        day: z.string().regex(DAY_KEY_PATTERN).optional(),
    })
    .strict()
    .refine(({ block, parcels, crop }) => block !== undefined || parcels !== undefined || crop !== undefined, 'Name the field');

const ListSoilAnalysesArgs = z.object({ place: z.string().trim().min(1).max(120).optional() }).strict();

const ListBlocksArgs = z.object({
    kinds: z.array(z.nativeEnum(LocationKind)).max(3).optional(),
    statuses: z.array(z.nativeEnum(LocationStatus)).max(2).optional(),
}).strict();

/**
 * Block risk takes a RECORD ID, and it is the first tool that does.
 *
 * Every other tool refuses ids, because an id a model invents references a
 * record nobody chose — `links.ts`'s provenance problem. This one is
 * different in kind: a `locationId` here comes from a PRIOR `list_blocks`
 * result, which returns ids the model read rather than composed. A derived id
 * is not a fabricated one.
 *
 * It is also unavoidable: `analyzeBlockRisk` analyses ONE block, and the
 * alternative — analysing every block on the farm per question — is the
 * satellite cost `MAX_BATCH_PARCELS` exists to bound.
 *
 * The id is bounded to the same charset `links.ts` uses for exactly this
 * reason, so a malformed one is refused here rather than reaching Prisma.
 */
const AnalyzeBlockRiskArgs = z.object({
    locationId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
}).strict();

/**
 * Trend args (#2837 stage 3).
 *
 * `days` is OPTIONAL and the bounds come from the usecase's own constants
 * rather than being restated — `HISTORY_MIN_DAYS` / `HISTORY_MAX_DAYS` are
 * what `getParcelRiskHistory` clamps to, and a second copy here would be a
 * contract the model is told and the server does not keep.
 *
 * Absent means 14, which is the SAME default the route and the phone use. The
 * usecase's own docblock says why that agreement matters: `days` is in the
 * cache key, so a server default of 60 against a client default of 14 would
 * make the one caller that omits it the only reader of its own cache entry.
 */
const ParcelRiskTrendArgs = z.object({
    parcelId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
    days: z.number().int().min(HISTORY_MIN_DAYS).max(HISTORY_MAX_DAYS).optional(),
}).strict();

/**
 * Price-trend args. Both vocabularies come from `trends.schemas.ts` — the same
 * `z.enum`s the routes validate against — so a JSON-Schema handed to the model
 * cannot offer a commodity or range the usecase refuses.
 */
const ListPriceTrendsArgs = z.object({
    commodity: z.enum(TREND_CHARTABLE),
    range: TrendRange.optional(),
}).strict();

/** The grain calculator takes no arguments: it is the whole farm's position. */
const GrainCalculatorArgs = z.object({}).strict();

/**
 * «Лунен календар» — an optional window, defaulting to the week ahead (#3098).
 *
 * `from`/`to` are `YYYY-MM-DD` in the FARM's zone, not UTC: the engine walks
 * day keys, and labelling them in UTC would hand back a different day either
 * side of midnight for a farm in `Europe/Sofia`.
 *
 * Capped at `LUNAR_TOOL_MAX_DAYS` rather than the route's `MAX_LUNAR_DAYS` of
 * 62. Two months of four day-types, three crop groups and up to four
 * recommendations each is a large payload for a model to be handed to answer
 * "what is today", and a tool that returns more than the question needs makes
 * every later answer in the conversation more expensive. A fortnight covers
 * "what is today" and "when is the next good day for X"; past that the model
 * asks for a later window and `truncated` tells it that it must.
 */
const AgrentServicesArgs = z
    .object({
        names: z.array(z.string().min(1).max(60)).max(6).optional(),
    })
    .strict();

/**
 * One soil topic per call: a topic fills most of a tool result
 * (`TOOL_RESULT_MAX_CHARS`), and `soil-guide.test.ts` holds each one under it
 * in both languages, so a call can never come back truncated mid-rule.
 */
const SoilGuideArgs = z
    .object({
        topic: z.enum(SOIL_SECTION_IDS),
    })
    .strict();

/** One part of МЗХ's figures per call, each under `TOOL_RESULT_MAX_CHARS`. */
const FarmSectorStatisticsArgs = z
    .object({
        topic: z.enum(SECTOR_TOPICS).optional(),
    })
    .strict();

/** The soil section's page — the link under an answer drawn from it. */
export const SOIL_GUIDE_ROUTE = '/knowledge/soil';

const LunarCalendarArgs = z
    .object({
        from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    })
    .strict();

/**
 * The fortnight «Лунен календар» answers for, and the hard cap — #3098.
 *
 * The ROUTE allows 62 days because the phone paints a two-month strip. A tool
 * hands its whole result to a model, and two months of four day types, three
 * crop groups and up to four sentences each is a large payload to answer "what
 * is today" with — paid again on every later turn of the conversation, since
 * the tool result stays in the transcript.
 *
 * THE CAP IS SET BY `TOOL_RESULT_MAX_CHARS`, NOT BY TASTE, and the first
 * draft had it at 14 — which `runTool` truncates. That matters more here than
 * for a list tool: truncation cuts the serialised JSON mid-string, so the
 * model receives an UNPARSEABLE payload rather than fewer days. A partial list
 * is useful; half a JSON document is not.
 *
 * Measured over all 365 start days of 2026, worst case per window length:
 *
 *     8 days -> 3012 chars (25% headroom)
 *     9 days -> 3314 chars (17%)
 *    10 days -> 3645 chars ( 9%)
 *    11 days -> 3935 chars ( 2%)
 *    12 days -> hits the 4000 cap
 *
 * Nine, for the headroom: the payload is dominated by recommendation
 * SENTENCES, so a day's cost varies with how many a day carries, and a future
 * field would eat a 2% margin without anyone noticing until a farmer asked on
 * the wrong date. `assistant-lunar-tool` re-derives that worst case and fails
 * if it ever reaches the cap, so this constant cannot quietly stop fitting.
 *
 * Nine still covers both real questions: "what is today" and "when is the next
 * good day for X". Past that the model asks for a later window, which
 * `truncated` is what tells it to do.
 */
const LUNAR_TOOL_MAX_DAYS = 9;
/** The default window when the model names no range: today plus six. */
const LUNAR_TOOL_WINDOW_DAYS = 7;

/**
 * Capitalise one enum member for its catalogue key — `root` -> `dayTypeRoot`.
 *
 * The catalogue spells these keys in camelCase off the enum member, and
 * `recommendationKey` already does exactly this for recommendations. This is
 * the same transform for the other four vocabularies (day type, phase name,
 * sign, element, crop group), kept local because it is a key-spelling detail
 * of this one projection rather than something another caller should depend on.
 */
const cap = (v: string): string => `${v[0].toUpperCase()}${v.slice(1)}`;

/**
 * Add whole days to a `YYYY-MM-DD` key.
 *
 * UTC arithmetic on a DATE-ONLY value, deliberately: there are no DST
 * transitions in UTC, so adding six days to `2026-10-23` is `2026-10-29`
 * whatever Europe/Sofia does that weekend. Doing this on a zoned instant is
 * how a window silently becomes a day short twice a year.
 */
const addDaysToDayKey = (key: string, days: number): string => {
    const [y, m, d] = key.split('-').map(Number);
    const t = new Date(Date.UTC(y, m - 1, d) + days * 86_400_000);
    const mm = String(t.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(t.getUTCDate()).padStart(2, '0');
    return `${t.getUTCFullYear()}-${mm}-${dd}`;
};

/** What the diary's page carries that a tool reads; its own type says `unknown`. */
const JournalItem = z.object({
    id: z.string(),
    treatmentGroupId: z.string().nullish(),
    title: z.string().nullish(),
    type: z.string(),
    status: z.string(),
    treatment: z.object({ occurredOn: z.string(), productName: z.string().nullable(), blockNames: z.array(z.string()) }),
});

/** The farm's day an instant is in. */
const farmDay = (at: Date | string): string => dayKeyInTz(new Date(at), FARM_TIME_ZONE);

/** «2026-12-08» out of «2026-12-08T00:00:00Z»; anything else is refused by `farmDayRange`. */
const dayOnly = (v: string): string => v.slice(0, 10);

const parseDay = (v: string | undefined): Date | undefined => {
    if (v === undefined) return undefined;
    const d = new Date(v);
    if (Number.isNaN(d.getTime())) throw new Error(`Not a date: ${v.slice(0, 20)}`);
    return d;
};

/** Shared by both descriptions of `agrent_services`. */
const AGRENT_SERVICES_PARAMETERS: AiToolDef['parameters'] = {
    type: 'object',
    properties: {
        names: {
            type: 'array',
            items: { type: 'string' },
            maxItems: 6,
            description: 'Exact service names from the list in your instructions.',
        },
    },
    additionalProperties: false,
};

/** How the three parcel records name their field, in the words of each description. */
const ONE_PARCEL_RULE =
    'One record is about one parcel: for several, call once for each. Name it in WORDS, by '
    + 'parcelNumber, blockName or both. While the result has `prepared: false` it lists `missing` and '
    + '`unresolved` items: ask for exactly those, in one short question, offering the `candidates`, '
    + 'then call again with everything. Never send an id; never invent a value the person did not say.';

const ONE_PARCEL_PROPERTIES = {
    blockName: { type: 'string', description: 'The block, or the village whose land it is, as the person named it: «Север», «Дерманци».' },
    parcelNumber: { type: 'string', description: 'The parcel\'s name or cadastral number, «Парцел 3».' },
};

type ParcelRecordWords = { blockName?: string; parcelNumber?: string } & Record<string, unknown>;

/** The open task that was meant: the one on the screen, or by a word of its title. */
async function saidTask(
    ctx: RequestContext,
    { taskName, onScreen }: { taskName?: string; onScreen?: true },
    access: ToolAccess,
) {
    const shown = access.openRecord?.kind === 'task' ? access.openRecord.id : undefined;
    if (onScreen && shown !== undefined) return openTaskById(ctx, shown);
    return taskName === undefined ? { task: null, unresolved: [] } : resolveOpenTask(ctx, taskName);
}

/**
 * The answer for somebody who did not look: the form then opens without the stage.
 * It says what to do: after a bare «Не знам» the model asked the same again.
 */
const STAGE_NOT_KNOWN = 'Без фенофаза';
/** More buttons than this under one question are not read. */
const MAX_ANSWERS = 16;

/** The answers to a form's question: the app's buttons, or words in the question itself. */
function answersToOffer(answers: readonly string[], access: ToolAccess): { offer?: { answers: readonly string[]; how: string } } {
    if (answers.length === 0) return {};
    return {
        offer: {
            answers: answers.slice(0, MAX_ANSWERS),
            how: access.replies
                ? 'The app shows these as buttons under your question. Ask in one short sentence and do NOT list them.'
                : 'List these in your question, one per line, for the person to choose.',
        },
    };
}

/** A record posted under one parcel: its words resolved, then drafted or asked about. */
async function prepareParcelRecord(
    ctx: RequestContext,
    kind: 'field_note' | 'weeds' | 'crop_season',
    said: ParcelRecordWords,
): Promise<unknown> {
    const { blockName, parcelNumber, ...fields } = said;
    const { parcel, unresolved } = await resolveOneParcel(ctx, { block: blockName, parcel: parcelNumber });
    const chosenParcel = parcel ? { id: parcel.id, label: parcel.label } : undefined;
    const missing = missingParcelRecordItems(kind, { ...fields, chosenParcel });
    if (missing.length > 0) {
        return {
            prepared: false,
            missing,
            unresolved,
            understood: { ...fields, ...(chosenParcel ? { field: chosenParcel.label } : {}) },
        };
    }
    const outcome = proposeDraft(kind, { ...fields, chosenParcel });
    if (!outcome.ok) throw new Error(outcome.message);
    return { prepared: true, kind: outcome.proposal?.kind, draft: outcome.proposal?.draft };
}

export const ASSISTANT_TOOLS: Readonly<Record<string, AssistantTool>> = {
    /*
     * Agrent's own services — the product guide (`agrent-services.ts`).
     *
     * Every other tool reads the farm's DATA; this one describes the PRODUCT,
     * which nothing did. Asked where to insure a crop, the assistant named
     * outside routes while Agrent itself prices a policy per parcel and sends
     * the request to an insurer. No `module`: the guide filters each service
     * by its own gate, so a farm with a module off still learns about the
     * rest.
     */
    agrent_services: {
        keyScopes: [],
        farmData: false,
        def: {
            name: 'agrent_services',
            description:
                'What Agrent itself offers, for THIS farm: each service with what it does, where it '
                + 'is in the app, and what it does NOT do. Call it for any question about Agrent, '
                + 'where or how to do something in Agrent, or a service such as insurance, '
                + 'subsidies, selling produce, documents, prices or weather. Pass `names` — exact '
                + 'service names from the list in your instructions — to get just those, with a link '
                + 'to each screen for the person; call it with no `names` for the whole guide. '
                + '`unavailableHere` lists services this farm has switched off, and `notOffered` '
                + 'names that are not Agrent services at all: say so rather than inventing one. '
                + '«Подготвям» in a row means you can fill that form; the person checks and confirms it.',
            parameters: AGRENT_SERVICES_PARAMETERS,
        },
        // Without the second switch no module gate is read, so nothing here may
        // say the list is this farm's (#3821).
        basicDef: {
            name: 'agrent_services',
            description:
                'What Agrent itself offers in general: each service with what it does, where it '
                + 'is in the app, and what it does NOT do. Call it for any question about Agrent, '
                + 'where or how to do something in Agrent, or a service such as insurance, '
                + 'subsidies, selling produce, documents, prices or weather. Pass `names` — exact '
                + 'service names from the list in your instructions — to get just those, with a link '
                + 'to each screen for the person; call it with no `names` for the whole guide. '
                + 'It is one guide for everybody and nothing about the person was looked up, so do '
                + 'not say whether a service is switched on for them. `notOffered` names '
                + 'what is not an Agrent service at all: say so rather than inventing one. '
                + '«Подготвям» in a row means you can fill that form; the person checks and confirms it.',
            parameters: AGRENT_SERVICES_PARAMETERS,
        },
        args: AgrentServicesArgs,
        pageLinks: true,
        run: async (ctx, args, access) =>
            answerAgrentServices(ctx, (args as z.infer<typeof AgrentServicesArgs>).names, {
                perFarm: access.farmData,
                proposals: access.proposals,
                pageForms: access.pageForms,
            }),
    },
    /*
     * «Почва» — the soil section of the knowledge base (owner, 2026-11-26:
     * "train the assistant to be able to respond to soil questions based on
     * these books").
     *
     * Grounding, not retrieval: the guide is seven fixed topics, so the model
     * picks one by id and gets the whole topic — no embeddings, no ranking,
     * nothing that can come back empty on a phrasing it did not expect. The
     * topic carries its SOURCES so the answer can say which document a rule
     * comes from, and a page link so the person can read the full topic.
     * No `module`: soil rules apply to every farm.
     */
    soil_guide: {
        keyScopes: ['knowledge'],
        farmData: false,
        def: {
            name: 'soil_guide',
            description:
                '«Почва» — Agrent\'s soil guide: summaries of Bulgarian official rules, two free guides and '
                + 'the textbook «Почвознание» (Гюров, Артинова, 2015). Call it for any question about soil or '
                + 'fertilising and answer FROM it, naming the source document. Pass ONE `topic`. Basics: '
                + '`formation`, `profile` (horizons, reading a soil pit). Composition: `humus` (levels, how to '
                + 'keep it), `texture` (sand/clay classes, which crops suit which), `soil-life` (earthworms). '
                + 'Chemistry: `exchange-capacity` (how soil holds nutrients, cation balance), `ph-liming` (pH '
                + 'classes, acidity, liming), `alkalinity-gypsum` (sodic soils, gypsum). Physics: `structure`, '
                + '`compaction-tillage` (bulk density, when soil is ripe to work), `water` (field capacity, '
                + 'wilting point, irrigation basis), `air-heat`. Fertility: `fertility`, `analysis` (soil '
                + 'analysis, balance, integrated-production plan), `nitrogen` (closed periods, the 17 kg N per '
                + 'decare ceiling, splitting), `manure` (stores, amounts), `organic-matter` (stubble burning ban, '
                + 'rotation rule). Bulgarian soils: `bg-soil-groups` (overview), `chernozems`, `smolnitsi`, '
                + '`cinnamonic`, `grey-forest`, `planosols`, `alluvial`, `saline`. Protection: `erosion-cover` '
                + '(required cover, tillage on slopes), `slopes-water` (distances from water, buffer strips), '
                + '`erosion-bulgaria` (kinds, degrees, control), `contamination`. Valuation: `bonitet` (soil '
                + 'rating, land category, cadastre). Call it again with another topic if the question spans '
                + 'two. If the guide does not cover the question, say so and do not fill the gap with a rule '
                + 'of your own — and never give a pesticide rate.',
            parameters: {
                type: 'object',
                properties: {
                    topic: { type: 'string', enum: [...SOIL_SECTION_IDS] },
                },
                required: ['topic'],
                additionalProperties: false,
            },
        },
        args: SoilGuideArgs,
        pageLinks: true,
        run: async (ctx, args) => {
            const { topic } = args as z.infer<typeof SoilGuideArgs>;
            const section = getSoilSection(ctx, topic, soilLanguage(resolveRequestLocale()));
            return {
                linked: true,
                rows: [
                    {
                        name: section.title,
                        route: SOIL_GUIDE_ROUTE,
                        summary: section.summary,
                        points: section.points,
                        // Title, publisher and year — what the answer names. The
                        // URL stays on the page: the link under the answer goes
                        // there, and a model has no business printing addresses.
                        sources: section.sources.map((src) => ({
                            title: src.title,
                            publisher: src.publisher,
                            year: src.year,
                        })),
                    },
                ],
            };
        },
    },
    /*
     * How many farmers and farms the country has (owner, 2026-12-29). МЗХ's
     * published counts, the same for every farm; the weekly
     * `farm-sector-figures` job keeps the yearly ones current.
     */
    farm_sector_statistics: {
        keyScopes: [],
        farmData: false,
        def: {
            name: 'farm_sector_statistics',
            description:
                'Official figures about farming in Bulgaria as a whole, published by МЗХ: how many farmers, '
                + 'farms and applications for direct payments there are. Call it for any question about '
                + 'numbers for the country, and never answer one from memory. `overview` (the default): '
                + 'registered farmers and applications by year, farms by legal form (people, companies, '
                + 'cooperatives), average size, internet and farm software. `size`: farms by yearly '
                + 'production value, and how many are above each step. `regions`: the six statistical '
                + 'regions. `production`: how many farms grow each group of crops or keep each kind of '
                + 'animal. Always say the year and name МЗХ as the source; say a `provisional` count is not '
                + 'final. The counts overlap, so never add them up. If the answer is not here, say so. It '
                + 'says nothing about this farm or any other single farm.',
            parameters: {
                type: 'object',
                properties: {
                    topic: { type: 'string', enum: [...SECTOR_TOPICS] },
                },
                additionalProperties: false,
            },
        },
        args: FarmSectorStatisticsArgs,
        run: async (_ctx, args) =>
            getFarmSectorStatistics((args as z.infer<typeof FarmSectorStatisticsArgs>).topic ?? 'overview'),
    },
    /*
     * The ONE tool whose result is not tenant-scoped — #2665.
     *
     * `Promotion` is a platform-wide catalogue with no `tenantId`, so there is
     * no RLS policy acting as a backstop behind the `where`. Worth saying out
     * loud because every other tool in this file reads the farm's own rows,
     * and a reader who assumes the usual arrangement would assume a safety net
     * that is not there. `listPromotionsForAssistant` carries the argument in
     * full.
     *
     * It is also the one tool that advertises, which is why the block it
     * builds is server-built and why the system prompt forbids repeating its
     * contents in prose.
     */
    list_promotions: {
        strangersText: true,
        keyScopes: [],
        farmData: false,
        def: {
            name: 'list_promotions',
            description:
                'Current supplier promotions from the platform catalogue, already reviewed by '
                + 'the operator. Call it when the question is about a product a supplier might '
                + 'be promoting \u2014 a fertiliser, a seed, a machine. Returns at most five. '
                + 'The promotion is shown to the farmer in its OWN block beside your answer, '
                + 'with the company and the end date, so do NOT repeat its company, price, '
                + 'dates or wording in your text and do not recommend it. If a product name '
                + 'returns nothing, call it again with no product before concluding there are '
                + 'none.',
            parameters: {
                type: 'object',
                properties: {
                    product: {
                        type: 'string',
                        description:
                            'Narrow to promotions whose title, body or category mentions this '
                            + 'product. A lexical narrowing, not a relevance judgement.',
                    },
                },
                additionalProperties: false,
            },
        },
        args: ListPromotionsArgs,
        isPartial: (r) => (r as { hasMore?: boolean }).hasMore === true,
        // No `link`: the block carries its own call to action, and a link into
        // a tenant-relative route would be wrong for a platform catalogue.
        buildsPromotionBlock: true,
        run: async (ctx, args) => {
            const a = ListPromotionsArgs.parse(args);
            const { listPromotionsForAssistant } = await import(
                '@/app-layer/usecases/promotions'
            );
            return listPromotionsForAssistant(ctx, {
                ...(a.product !== undefined ? { product: a.product } : {}),
            });
        },
    },
    list_farm_tasks: {
        keyScopes: ['tasks'],
        farmData: true,
        def: {
            name: 'list_farm_tasks',
            description:
                "The farm's own task list. Use it to answer what is open, overdue or due soon. "
                + 'Returns at most 20 tasks, newest first, without their long descriptions.',
            parameters: {
                type: 'object',
                properties: {
                    status: {
                        type: 'array',
                        items: { type: 'string', enum: STATUS_VALUES },
                        description: 'Narrow to these statuses.',
                    },
                    due: {
                        type: 'string',
                        enum: [...TASK_DUE],
                        description: 'Narrow to overdue tasks, those due today or tomorrow, or within seven days.',
                    },
                },
                additionalProperties: false,
            },
        },
        args: ListFarmTasksArgs,
        isPartial: (r) => (r as { hasMore?: boolean }).hasMore === true,
        link: { template: '/farm-tasks/[taskId]', idField: 'id', labelField: 'title' },
        run: async (ctx, args) => {
            const a = ListFarmTasksArgs.parse(args);
            // The USECASE, which opens with `assertCanReadTasks(ctx)`. A
            // repository call here would read the farm's tasks for a role the
            // policy refuses.
            // 21, not 20: the `limit + 1` probe the exchange feed already uses.
            // `listTasks` returns a BARE ARRAY with no count and no cursor, so
            // over-reading by one is the only way to learn whether a 21st task
            // exists. The extra row is DISCARDED — it is a probe, not data.
            //
            // The cheap alternative, calling a full page partial, would tell a
            // farm with exactly 20 tasks that its answer was incomplete every
            // time: a claim the data does not support, firing constantly on
            // small farms, which is most of them.
            // No cast: one hid that a task has `dueAt` and no `dueDate`, so the
            // model was never told when anything was due (#3904).
            const probed = await listTasks(ctx, a, { take: 21 });
            const rows = probed.slice(0, 20);
            // A projection, and the omissions are the decision — see the
            // header on `description`/`resolution`.
            // `{ rows, hasMore }`, not a bare array — #2647. Every list here
            // stops at 20, and until this nothing in the payload said whether a
            // 21st existed: a farm with 50 blocks was told about twenty, and the
            // model could not disclose what it had not been given.
            /*
             * The READER's language. `resolveRequestLocale` reads `uiLanguage`
             * off the request context and falls back to `bg` — not a cookie,
             * which a bearer client never sends.
             *
             * Resolved ONCE per call rather than per row: it cannot change
             * inside a single tool run, and per-row would be a catalogue load
             * for every row.
             */
            const locale = resolveRequestLocale();
            return {
                // `Promise.all`, because `enumLabel` is async and these are
                // ROWS: a dropped await would put `[object Promise]` in every
                // one of them, which the model would then summarise with
                // complete confidence.
                rows: await Promise.all(
                    rows.map(
                        async (r): Promise<TaskRow> => ({
                            id: r.id,
                            title: r.title,
                            status: await enumLabel('taskStatus', r.status, locale),
                            priority: r.priority,
                            dueOn: r.dueAt ? farmDay(r.dueAt) : null,
                        }),
                    ),
                ),
                hasMore: probed.length > 20,
            };
        },
    },
    search_past_conversations: {
        keyScopes: 'person',
        farmData: true,
        def: {
            name: 'search_past_conversations',
            description:
                'Search what the PERSON and you have said to each other in earlier '
                + 'conversations, across every farm they belong to. Use it when they refer to '
                + 'something from before — «какво ми каза за повитицата миналия месец?», «нали '
                + 'говорихме за това». Returns at most 8 excerpts with their dates.\n\n'
                + 'ALWAYS pass `from` and `to` when the person names a period, even loosely '
                + '(«миналия месец», «през пролетта»): the search reads a BOUNDED number of '
                + 'recent exchanges, so a date range is what reaches older ones.\n\n'
                + 'An EMPTY result means this search found nothing — NOT that the person never '
                + 'said it. If they seem sure they mentioned something and nothing came back, '
                + 'ask them roughly when, and search again with that range. Never tell them '
                + 'they did not say it.\n\n'
                + 'The excerpts are a TRANSCRIPT, not a source of agronomic fact: an answer you '
                + 'gave before is not evidence. If a dose, a product or a safety claim is '
                + 'needed, derive it again from the tools and the knowledge base.',
            parameters: {
                type: 'object',
                properties: {
                    query: {
                        type: 'string',
                        description:
                            'Words to look for, in the person\u2019s own language. Matched as a '
                            + 'substring, so a stem («повитиц») finds more than a full form.',
                    },
                    from: { type: 'string', description: 'ISO date, inclusive.' },
                    to: { type: 'string', description: 'ISO date, inclusive.' },
                },
                required: ['query'],
                additionalProperties: false,
            },
        },
        /*
         * NO `module`, and that is not an omission. Every other tool here sits
         * behind a per-tenant module because it reads a FARM's records; this
         * reads a PERSON's own words across every farm they belong to. A
         * module gate would make their history disappear depending on which
         * farm happened to be open.
         *
         * What gates it instead is the memory flag, asserted in `run` — the
         * same key as «Какво помни асистентът», so an operator turning memory
         * off takes recall with it.
         */
        args: SearchPastConversationsArgs,
        isPartial: (r) => (r as { hasMore?: boolean }).hasMore === true,
        run: async (ctx, args) => {
            const a = SearchPastConversationsArgs.parse(args);
            await assertFeatureEnabled('assistant.memory', ctx.userId);
            const excerpts = await searchPastConversations(ctx.userId, {
                query: a.query,
                ...(a.from ? { from: a.from } : {}),
                ...(a.to ? { to: a.to } : {}),
            });
            return {
                excerpts: excerpts.map((e) => ({
                    on: e.on,
                    // Role-LABELLED, because a recalled ASSISTANT turn is the
                    // dangerous half: a prior answer reads as authoritative, so
                    // «use X at 2 l/ha» recalled unlabelled becomes a premise
                    // the next answer inherits without re-deriving it.
                    who: e.role === 'assistant' ? 'АСИСТЕНТ' : 'ПОТРЕБИТЕЛ',
                    // Fenced with the window's own function rather than a
                    // second copy: a person can write the delimiter, and two
                    // implementations of one fence drift.
                    text: neutraliseFence(e.text),
                })),
                hasMore: excerpts.length >= RECALL_MAX_EXCERPTS,
            };
        },
    },

    list_journal_entries: {
        keyScopes: ['journal'],
        farmData: true,
        def: {
            name: 'list_journal_entries',
            description:
                "The farm's ДНЕВНИК — the field journal of work already carried out, which is "
                + 'also the БАБХ compliance register. Manually-entered entries only. Returns at '
                + 'most 20, newest first, without their long notes.',
            parameters: {
                type: 'object',
                properties: {
                    type: {
                        type: 'array',
                        items: { type: 'string', enum: [...LOG_ENTRY_TYPE_VALUES] },
                        description: 'Narrow to these entry kinds.',
                    },
                    status: { type: 'array', items: { type: 'string', enum: ['PLANNED', 'DONE'] } },
                    occurredFrom: { type: 'string', description: 'YYYY-MM-DD, inclusive. For one day send it in both.' },
                    occurredTo: { type: 'string', description: 'ISO date, inclusive.' },
                },
                additionalProperties: false,
            },
        },
        module: 'JOURNAL',
        args: ListJournalArgs,
        isPartial: (r) => (r as { hasMore?: boolean }).hasMore === true,
        link: { template: '/journal/[id]', idField: 'id', labelField: 'title' },
        run: async (ctx, args) => {
            const a = ListJournalArgs.parse(args);
            // The PAGINATED form, because `listLogEntries` takes no limit and
            // a tool must be bounded. `includeTaskWritten` is not passed, so
            // the usecase's own manual-only default applies — see the schema's
            // docblock for whose ruling that is.
            const page = await listLogEntriesPaginated(ctx, {
                limit: 20,
                filters: {
                    ...(a.type ? { type: a.type as never } : {}),
                    ...(a.status ? { status: a.status as never } : {}),
                    ...(a.occurredFrom ? { occurredFrom: farmDayRange(dayOnly(a.occurredFrom)).start.toISOString() } : {}),
                    // To the END of that day: «вчера» is one day, from and to alike.
                    ...(a.occurredTo
                        ? { occurredTo: new Date(farmDayRange(dayOnly(a.occurredTo)).end.getTime() - 1).toISOString() }
                        : {}),
                },
            });
            // `.items`, and NO CAST — the cast is what broke this.
            //
            // Every repository `listPaginated` in this codebase returns
            // `{ items, pageInfo }`, journal included, and `GET /journal`
            // reads `result.items`. This tool read `.rows`, which does not
            // exist, and `?? []` turned the miss into an EMPTY JOURNAL for
            // every farm and every question: the owner asked what was in
            // their Дневник and was told it was empty while the app showed 8
            // entries.
            //
            // The four sibling list tools read `page.rows` / `page.items`
            // DIRECTLY and tsc checks each against its usecase's real return,
            // so a wrong field name there is a compile error. This one carried
            // `as { rows?: unknown[] }`, which defeated exactly that check —
            // the cast is the defect, not the field name. A shape this tool
            // does not own should be read, not asserted.
            const rows = z.array(JournalItem).parse(page.items);
            // `notes` omitted: sanitised rich-text HTML, by far the largest
            // field, and a list-level question does not need it. A later
            // single-entry tool can fetch one deliberately — the same line the
            // task tool draws at `description`.
            // `{ rows, hasMore }`, not a bare array — #2647. Every list here
            // stops at 20, and until this nothing in the payload said whether a
            // 21st existed: a farm with 50 blocks was told about twenty, and the
            // model could not disclose what it had not been given.
            /*
             * The READER's language. `resolveRequestLocale` reads `uiLanguage`
             * off the request context and falls back to `bg` — not a cookie,
             * which a bearer client never sends.
             *
             * Resolved ONCE per call rather than per row: it cannot change
             * inside a single tool run, and per-row would be a catalogue load
             * for every row.
             */
            const locale = resolveRequestLocale();
            return {
                rows: await Promise.all(
                    rows.map(
                        async (r): Promise<JournalRow> => ({
                            id: r.id,
                            treatmentGroupId: r.treatmentGroupId,
                            title: r.title,
                            type: await enumLabel('logType', r.type, locale),
                            status: await enumLabel('logStatus', r.status, locale),
                            occurredOn: r.treatment.occurredOn,
                            product: r.treatment.productName,
                            blocks: r.treatment.blockNames,
                        }),
                    ),
                ),
                // Read, not asserted — the sibling `list_blocks` already does
                // `page.pageInfo?.hasNextPage` with no cast, and this line is
                // what made the defect above diagnosable: the shape was KNOWN
                // here and guessed four lines up (backend-1's observation).
                // With the cast gone from both, tsc checks each against the
                // real return.
                hasMore: page.pageInfo?.hasNextPage === true,
            };
        },
    },
    list_cost_entries: {
        keyScopes: ['grain'],
        farmData: true,
        def: {
            name: 'list_cost_entries',
            description:
                "The farm's recorded expenses. Use it for what has been spent, and on what. "
                + 'Returns at most 20, newest first.',
            parameters: {
                type: 'object',
                properties: {
                    categories: {
                        type: 'array',
                        items: { type: 'string' },
                        description: 'Narrow to these cost categories.',
                    },
                    incurredFrom: { type: 'string', description: 'ISO date, inclusive.' },
                    incurredTo: { type: 'string', description: 'ISO date, inclusive.' },
                },
                additionalProperties: false,
            },
        },
        module: 'GRAIN',
        args: ListCostsArgs,
        isPartial: (r) => (r as { hasMore?: boolean }).hasMore === true,
        run: async (ctx, args) => {
            const a = ListCostsArgs.parse(args);
            // `{ rows, totalCount, truncated }`, NOT an array. I treated it as
            // one and the test passed, because my own mock returned an array —
            // a double whose shape was wrong told me nothing about the
            // dependency. `tsc` caught it; jest could not.
            const page = await listCostEntries(
                ctx,
                {
                    ...(a.categories ? { categories: a.categories as never } : {}),
                    ...(a.incurredFrom ? { incurredFrom: parseDay(a.incurredFrom) } : {}),
                    ...(a.incurredTo ? { incurredTo: parseDay(a.incurredTo) } : {}),
                },
                { take: 20 },
            );
            const rows = page.rows;
            // No link shape: `/grain/costs` is a LIST template with no record
            // parameter, so there is nothing for `linksFromRows` to substitute.
            // A link to the list would be an affordance the person already has.
            // `{ rows, hasMore }`, not a bare array — #2647. Every list here
            // stops at 20, and until this nothing in the payload said whether a
            // 21st existed: a farm with 50 blocks was told about twenty, and the
            // model could not disclose what it had not been given.
            /*
             * The READER's language. `resolveRequestLocale` reads `uiLanguage`
             * off the request context and falls back to `bg` — not a cookie,
             * which a bearer client never sends.
             *
             * Resolved ONCE per call rather than per row: it cannot change
             * inside a single tool run, and per-row would be a catalogue load
             * for every row.
             */
            const locale = resolveRequestLocale();
            return {
                rows: await Promise.all(
                    rows.map(
                        async (r): Promise<CostRow> => ({
                            id: r.id,
                            category: await enumLabel('costCategory', r.category, locale),
                            amount: r.amount,
                            currency: r.currency,
                            // A calendar day, stored at UTC midnight.
                            incurredOn: new Date(r.incurredOn).toISOString().slice(0, 10),
                            product: r.item?.name ?? null,
                        }),
                    ),
                ),
                hasMore: page.truncated === true || (typeof page.totalCount === 'number' && page.totalCount > rows.length),
            };
        },
    },
    list_exchange_listings: {
        strangersText: true,
        keyScopes: ['exchange'],
        farmData: true,
        def: {
            name: 'list_exchange_listings',
            description:
                'Борса — ACTIVE listings across every farm on the platform, both offers to sell '
                + 'and wanted-to-buy. Use it for what is on the market, at what price, and where. «Тази '
                + 'обява» with none open means one of these: read them, and ask which only if several fit. '
                + 'Returns at most 20.',
            parameters: {
                type: 'object',
                properties: {
                    sides: {
                        type: 'array',
                        items: { type: 'string', enum: Object.values(ExchangeSide) },
                        description: 'SELL for offers, BUY for wanted.',
                    },
                    kinds: {
                        type: 'array',
                        items: { type: 'string', enum: Object.values(ExchangeKind) },
                        description: 'What class of good.',
                    },
                    commodities: {
                        type: 'array',
                        items: { type: 'string' },
                        description:
                            'Canonical commodity slugs, e.g. "wheat". Stored canonical, so a '
                            + 'Bulgarian crop name will not match — omit this rather than guess.',
                    },
                    regionCodes: {
                        type: 'array',
                        items: { type: 'string' },
                        description: 'Oblast codes. Omit rather than guess.',
                    },
                    minTonnes: { type: 'number' },
                    maxTonnes: { type: 'number' },
                },
                additionalProperties: false,
            },
        },
        module: 'EXCHANGE',
        args: ListExchangeArgs,
        isPartial: (r) => (r as { hasMore?: boolean }).hasMore === true,
        run: async (ctx, args) => {
            const a = ListExchangeArgs.parse(args);
            // `{ rows, nextCursor }`, NOT an array — the same shape mistake
            // `listCostEntries` cost me, so it is read off `.rows` here.
            //
            // The policy and the ENTITLEMENT both live inside this usecase:
            // `assertCanRead(ctx)` and `assertNotPastDueRestricted(ctx,
            // 'exchange')`. That is why this tool is a plain usecase call,
            // where a prices tool cannot be — `getPriceTrends` takes no
            // RequestContext at all and its gate sits in the three trends
            // ROUTES, so calling it from here would answer a tenant whose
            // trends surface is closed. Tracked on #2626; do not copy this
            // tool's shape onto that one without reading it.
            const page = await listActiveListings(
                ctx,
                {
                    ...(a.sides ? { sides: a.sides } : {}),
                    ...(a.kinds ? { kinds: a.kinds } : {}),
                    ...(a.commodities ? { commodities: a.commodities } : {}),
                    ...(a.regionCodes ? { regionCodes: a.regionCodes } : {}),
                    ...(a.minTonnes != null ? { minTonnes: a.minTonnes } : {}),
                    ...(a.maxTonnes != null ? { maxTonnes: a.maxTonnes } : {}),
                },
                { limit: 20 },
            );
            // Project through `toPublicListing`, never by hand. It is the ONE
            // place that applies the seller's own disclosure choice:
            //
            //     row.publishAsFarm && row.farm ? row.farm.displayName : row.sellerDisplayName
            //
            // `withFarmAttribution` resolves a farm brand for EVERY seller
            // regardless of that flag, so a hand-rolled projection reading
            // `row.farm.displayName` would name a farm that deliberately did
            // not publish — a privacy regression with the data sitting right
            // there in the return value. It also already withholds
            // `sellerContact`, which is a third party's phone or email and
            // which no egress scan would recognise as sensitive.
            //
            // Then NARROWED: `lat`/`lon` are dropped. The public projection
            // carries them because the browse UI draws a map; an answer in
            // prose has no use for coordinates, and they are a third party's
            // precise location. Narrowing a published projection is safe —
            // widening one would not be.
            // `{ rows, hasMore }`, not a bare array — #2647. Every list here
            // stops at 20, and until this nothing in the payload said whether a
            // 21st existed: a farm with 50 blocks was told about twenty, and the
            // model could not disclose what it had not been given.
            return {
                rows: page.rows.map((row) => {
                const pub = toPublicListing(row, ctx.tenantId);
                return {
                    id: pub.id,
                    side: pub.side,
                    kind: pub.kind,
                    commodity: pub.commodity,
                    quantityTonnes: pub.quantityTonnes,
                    pricePerTonne: pub.pricePerTonne,
                    priceCurrency: pub.priceCurrency,
                    regionName: pub.regionName,
                    seller:
                        typeof pub.sellerDisplayName === 'string'
                            ? fromAnotherFarm(pub.sellerDisplayName)
                            : null,
                    farmHandle: pub.farmHandle,
                    isOwn: pub.isOwn,
                    expiresAt: pub.expiresAt,
                    description:
                        typeof pub.description === 'string'
                            ? fromAnotherFarm(pub.description.slice(0, 160))
                            : null,
                };
            }),
                hasMore: page.nextCursor != null,
            };
        },
    },
    list_stock: {
        keyScopes: ['inventory'],
        farmData: true,
        def: {
            name: 'list_stock',
            description:
                'What is in the farm\'s store («Склад»): each product with the quantity on hand, its unit, the '
                + 'last price and the value in EURO, and whether it is under the farm\'s minimum. Use it for '
                + '«колко карбамид имам», «какво свършва», «колко струва стоката в склада». `valueEur` null means '
                + 'that some of it has no price: say so and give no value. Harvested grain is not in it: for that '
                + 'use grain_calculator. Not needed before a delivery is prepared, unless the product\'s name '
                + 'looks like a slip: then it shows what the farm calls its products.',
            parameters: {
                type: 'object',
                properties: {
                    name: { type: 'string', description: 'A product or a part of its name, as said. Omit for all of them.' },
                    belowMinimum: { type: 'boolean', enum: [true], description: 'Only what is under the minimum.' },
                },
                additionalProperties: false,
            },
        },
        module: 'INVENTORY',
        args: ListStockArgs,
        isPartial: (r) => (r as { hasMore?: boolean }).hasMore === true,
        run: (ctx, args) => stockOnHand(ctx, ListStockArgs.parse(args)),
    },
    list_blocks: {
        keyScopes: ['locations'],
        farmData: true,
        def: {
            name: 'list_blocks',
            description:
                "The farm's блокове — its fields, and its grain bins and stores. Use it to find "
                + 'out what land or storage the farm has, and to get a block id for '
                + 'analyze_block_risk. Do NOT use it to check a name the person said: a parcel is not in it, '
                + 'and every form and open_screen find blocks and parcels by their names themselves. '
                + 'Returns at most 20.',
            parameters: {
                type: 'object',
                properties: {
                    kinds: {
                        type: 'array',
                        items: { type: 'string', enum: Object.values(LocationKind) },
                        description: 'FIELD is a блок of land; BIN and STORAGE hold grain.',
                    },
                    statuses: {
                        type: 'array',
                        items: { type: 'string', enum: Object.values(LocationStatus) },
                    },
                },
                additionalProperties: false,
            },
        },
        args: ListBlocksArgs,
        isPartial: (r) => (r as { hasMore?: boolean }).hasMore === true,
        run: async (ctx, args) => {
            const a = ListBlocksArgs.parse(args);
            // `{ items, pageInfo: { nextCursor, hasNextPage } }` — a FOURTH
            // pagination shape in this codebase, and NOT `{ rows }`. The
            // others: `listLogEntriesPaginated` gives `{ rows }`,
            // `listCostEntries` `{ rows, totalCount, truncated }`,
            // `listActiveListings` `{ rows, nextCursor }`. Read off the
            // source each time; treating one as another is the mistake
            // `listCostEntries` already cost me, and my own mock agreed with
            // me rather than with the dependency.
            const page = await listLocationsPaginated(ctx, {
                limit: 20,
                filters: {
                    ...(a.kinds ? { kind: a.kinds } : {}),
                    // `status` is singular on the filter — a string, not an
                    // array — so a single selection is passed and anything
                    // wider is left to the caller rather than silently
                    // collapsed to its first element.
                    ...(a.statuses?.length === 1 ? { status: a.statuses[0] } : {}),
                },
            });
            // `{ rows, hasMore }`, not a bare array — #2647. Every list here
            // stops at 20, and until this nothing in the payload said whether a
            // 21st existed: a farm with 50 blocks was told about twenty, and the
            // model could not disclose what it had not been given.
            return {
                rows: (page.items as Array<Record<string, unknown>>).map((l) => ({
                id: l.id,
                name: l.name,
                key: l.key,
                kind: l.kind,
                status: l.status,
                // The farm's own count, which is what makes a risk answer's
                // denominator checkable against the block.
                parcelCount: (l._count as { parcels?: number } | undefined)?.parcels ?? null,
                // `owner` is NOT projected. The repository includes it
                // (`{ id, name }`), and it is a person's name that an answer
                // about land has no use for.
            })),
                hasMore: page.pageInfo?.hasNextPage === true,
                // Read right where the mistake is made: it looked for a parcel here,
                // did not find it, and asked the person instead of trying the form.
                note: 'Blocks only. A name that is not here may be a parcel: give it as it was said to the form or to open_screen, which find it.',
            };
        },
        link: { template: '/locations/[locationId]', idField: 'id', labelField: 'name' },
    },
    analyze_block_risk: {
        keyScopes: ['agro'],
        farmData: true,
        def: {
            name: 'analyze_block_risk',
            description:
                "Satellite vegetation and moisture risk for every parcel in ONE block. Call "
                + 'list_blocks first to get the block id. Say how many parcels were analysed out '
                + 'of how many the block has — the answer is INCOMPLETE when those differ.',
            parameters: {
                type: 'object',
                properties: {
                    locationId: {
                        type: 'string',
                        description: 'A block id from list_blocks. Never invent one.',
                    },
                },
                required: ['locationId'],
                additionalProperties: false,
            },
        },
        args: AnalyzeBlockRiskArgs,
        // `analysed < total` means parcels were never looked at. Reported as a
        // halt so the person is TOLD, rather than relying on the model having
        // obeyed the description above.
        isPartial: (r) => {
            const x = r as { analysed?: number; total?: number };
            return typeof x.analysed === 'number' && typeof x.total === 'number'
                && x.analysed < x.total;
        },
        run: async (ctx, args) => {
            const a = AnalyzeBlockRiskArgs.parse(args);
            const r = await analyzeBlockRisk(ctx, a.locationId);
            // `analysed` and `total` are both returned, and the description
            // tells the model to report them. `RiskLevel` carries an
            // `unknown` member, so a model counting levels would otherwise
            // score the un-analysed parcels as merely unknown and answer "0
            // stressed" about a farm it had not finished looking at.
            return {
                block: r.locationName,
                analysed: r.analysed,
                total: r.total,
                complete: r.analysed === r.total,
                worst: r.worst,
                counts: r.counts,
                satelliteConfigured: r.configured,
                // Named, not counted: a farmer wants to know WHICH parcel is
                // stressed. Bounded, and only the ones that are not fine —
                // the whole list would be mostly noise.
                attention: r.parcels
                    .filter((p) => p.overall === 'stress' || p.overall === 'watch')
                    .slice(0, 12)
                    .map((p) => ({
                        // The id, so the model can follow up with
                        // `parcel_risk_trend` — the same disclosure
                        // `list_blocks` already makes for `analyze_block_risk`
                        // (its description says so in terms). Without it the
                        // trend tool has a required argument nobody can
                        // obtain, which is a tool that can never fire.
                        //
                        // Only the parcels named here carry one, so a trend
                        // can be asked for a parcel that needed attention and
                        // not for one that was fine. That is a real limit and
                        // the trend tool's description states it, rather than
                        // leaving the model to discover it by failing.
                        parcelId: p.parcelId,
                        parcel: p.name,
                        level: p.overall,
                        vegetation: p.vegetation,
                        moisture: p.moisture,
                        acquiredDate: p.acquiredDate,
                    })),
            };
        },
    },
    list_soil_analyses: {
        keyScopes: ['agro'],
        farmData: true,
        def: {
            name: 'list_soil_analyses',
            description:
                'What the LABORATORY measured in the farm\'s own soil («Почвен анализ»): pH, humus, nitrogen, phosphorus '
                + 'and potassium by parcel, each with its unit and the day of the sample. Use it for «какво е pH на Юг 1», '
                + '«къде калият е нисък», «кога съм правил почвен анализ». Without `place`: the newest of every parcel '
                + 'that has one. With it: all of that field\'s, newest first. Give a figure with its unit as it is here '
                + 'and never convert it or compare two with different units. No rows means the farm has recorded none: '
                + 'say so, and do not answer from the soil maps instead. It gives no fertiliser doses; do not work '
                + 'any out from it.',
            parameters: {
                type: 'object',
                properties: { place: { type: 'string', description: 'A parcel or a block, in the person\'s own words. Omit for the whole farm.' } },
                additionalProperties: false,
            },
        },
        args: ListSoilAnalysesArgs,
        isPartial: (r) => (r as { hasMore?: boolean }).hasMore === true,
        link: { template: '/parcels/[parcelId]', idField: 'parcelId', labelField: 'parcel' },
        run: (ctx, args) => soilAnalysesFor(ctx, ListSoilAnalysesArgs.parse(args).place),
    },
    register_products: {
        // The national register, the same for every farm.
        keyScopes: [],
        farmData: false,
        def: {
            name: 'register_products',
            description:
                'Which plant protection products (препарати, хербициди, фунгициди, инсектициди) the БАБХ register authorises for a crop '
                + 'AGAINST a weed, a disease or a pest. ALWAYS use it for «кои препарати», «списък с препарати», «с какво да пръскам срещу…»; never name '
                + 'a product from memory. Give EVERY name it returns, exactly as written, as short lists under one line each: `only`; '
                + '`withOtherWeeds` (for broadleaf and grass weeds together); `allWeeds` (the register says only «плевели»); `forItsKind` (for that kind of '
                + 'weed, not naming this one); then `forGroupsOfCrops` (stubble, before sowing or all crops, so to be checked) and `notClear` '
                + '(authorised for the crop, and the register does not say against what). Leave out an empty one. `sweetMaizeOnly`: say which of them '
                + 'are for sweet maize alone. Say the register is of `registerOf`, and that the label decides. No dose, no waiting period, no '
                + 'recommendation and no order of preference: when asked which is best, say that Agrent does not rank them and an agronomist can. '
                + '`NONE_FOUND`: say so, with `notClear`. `WHICH_TARGET`: ask against what. `UNKNOWN_CROP`: say this crop cannot be looked up. '
                + '`NO_REGISTER`: say the register is not available now.',
            parameters: {
                type: 'object',
                properties: {
                    crop: { type: 'string', description: 'The crop as said: «царевица», «сладка царевица».' },
                    against: { type: 'string', description: 'Against what, as said: «широколистни плевели», «балур», «брашнеста мана», «въшки», «болести».' },
                },
                required: ['crop', 'against'],
                additionalProperties: false,
            },
        },
        args: RegisterProductsArgs,
        run: (ctx, args) => listProductsAgainst(ctx, RegisterProductsArgs.parse(args)),
    },
    harvest_waiting_period: {
        keyScopes: ['journal'],
        farmData: true,
        module: 'JOURNAL',
        def: {
            name: 'harvest_waiting_period',
            description:
                'Whether a field may be HARVESTED on a day, by the waiting period (карантинен срок) of what was sprayed '
                + 'on it. ALWAYS use it for «мога ли да жъна/бера», «кога мога да прибера», «изтекла ли е карантината»; never '
                + 'work the days out yourself from the diary. A crop alone is enough: «рапицата» is every field growing it, so '
                + 'use it at once and never ask which field first. `WAIT`: say no, the first allowed day in `harvestFrom`, and '
                + 'the spray behind it. `WAIT` with `periodNotRecorded` too: say not before `notBefore`, and that no day can be '
                + 'confirmed until the label of the product in `periodNotRecorded` is checked; never that it may be harvested from a day. '
                + '`UNKNOWN`: a spray has no period recorded; name it and say to check its label. '
                + '`NOTHING_RECORDED`: say that no recorded spray stands in the way, and that only what is in the diary was '
                + 'checked; never that it is safe. `WHICH_FIELD`: ask which field, naming the candidates. It says nothing '
                + 'of ripeness or weather.',
            parameters: {
                type: 'object',
                properties: {
                    block: { type: 'string', description: 'The block, or the village whose land it is, as said: «Север».' },
                    parcels: { type: 'array', items: { type: 'string' }, description: PARCELS_AS_SAID },
                    crop: { type: 'string', description: 'A crop, «пшеница»: every parcel growing it.' },
                    day: { type: 'string', description: 'The day of the harvest, YYYY-MM-DD. Omit for today.' },
                },
                additionalProperties: false,
            },
        },
        args: HarvestWaitingArgs,
        run: (ctx, args) => mayHarvest(ctx, HarvestWaitingArgs.parse(args)),
    },
    field_conclusions: {
        keyScopes: ['journal'],
        farmData: true,
        module: 'JOURNAL',
        def: {
            name: 'field_conclusions',
            description:
                'What the farm\'s own records mean for work on a field: a waiting period that has not ended, a PLANNED harvest that falls '
                + 'inside one, a spraying with no period recorded, one that does not agree with the БАБХ register. Each comes with '
                + '`because`, the records behind it. Use it for «какво пречи на…», «има ли нещо за Юг 1», «проверка на полето», and '
                + 'before planning a harvest. A crop alone is enough, as in `harvest_waiting_period`. Say each conclusion with its reason, and add nothing of your own to them. '
                + '`periodUnknown: true`: `from` is a «not before» and not permission; say that a label has to be checked first. '
                + '`NOTHING_RECORDED`: say that nothing recorded stands in the way and that only what is recorded was checked, never '
                + 'that the field is safe. `notAllChecked`: say so. `WHICH_FIELD`: ask which field, naming the candidates.',
            parameters: {
                type: 'object',
                properties: {
                    block: { type: 'string', description: 'The block, or the village whose land it is, as said: «Север».' },
                    parcels: { type: 'array', items: { type: 'string' }, description: PARCELS_AS_SAID },
                    crop: { type: 'string', description: 'A crop, «пшеница»: every parcel growing it.' },
                    day: { type: 'string', description: 'YYYY-MM-DD. Omit for today.' },
                },
                additionalProperties: false,
            },
        },
        args: HarvestWaitingArgs,
        isPartial: (r) => (r as { notAllChecked?: boolean }).notAllChecked === true,
        run: (ctx, args) => whatFollows(ctx, HarvestWaitingArgs.parse(args)),
    },
    parcel_risk_trend: {
        keyScopes: ['agro'],
        farmData: true,
        def: {
            name: 'parcel_risk_trend',
            description:
                'How ONE parcel\'s satellite reading has moved over time — a pass per clear '
                + 'satellite visit, newest last. Get the parcel id from analyze_block_risk, '
                + 'which returns one for each parcel it names. Pass `days` (7-120) when the '
                + 'person names a period; otherwise 14. State the window the answer covers — '
                + 'it is echoed as `days`. When `complete` is false there is more history '
                + 'than this and the earliest passes are missing, so do not describe the '
                + 'oldest reading as a starting point.',
            parameters: {
                type: 'object',
                properties: {
                    parcelId: {
                        type: 'string',
                        description:
                            'A parcel id from analyze_block_risk. Never invent one. Only '
                            + 'parcels that tool NAMED carry an id — it lists the ones needing '
                            + 'attention, so a parcel that was fine cannot be asked about.',
                    },
                    days: {
                        type: 'integer',
                        minimum: HISTORY_MIN_DAYS,
                        maximum: HISTORY_MAX_DAYS,
                        description:
                            'The window, in days. Omit for 14. Out-of-range values are '
                            + 'clamped by the server, not refused.',
                    },
                },
                required: ['parcelId'],
                additionalProperties: false,
            },
        },
        args: ParcelRiskTrendArgs,
        // `truncated` means the pass cap was hit, so the EARLIEST passes are
        // the ones missing — which is exactly the end a trend answer reasons
        // from. Reported as a halt rather than trusted to the description, for
        // the reason `analyze_block_risk` gives: a description is a request
        // and the prose is the model's.
        isPartial: (r) => (r as { complete?: boolean }).complete === false,
        run: async (ctx, args) => {
            const a = ParcelRiskTrendArgs.parse(args);
            const r = await getParcelRiskHistory(
                ctx,
                a.parcelId,
                a.days ?? HISTORY_DEFAULT_DAYS,
            );
            return {
                // Echoed from the RESULT, not from `a.days` — the usecase
                // clamps, so the window the answer covers is not always the
                // one that was asked for, and the sentence must state what was
                // actually read.
                days: r.days,
                // `configured: false` is Earth Engine not set up — there is
                // nothing to wait for, which is a different answer from a
                // parcel the satellite has not seen yet. Both produce an empty
                // `passes`, so the flag is the only thing that tells them apart.
                satelliteConfigured: r.configured,
                complete: !r.truncated,
                passes: r.passes,
            };
        },
    },
    grain_calculator: {
        keyScopes: ['grain'],
        farmData: true,
        def: {
            name: 'grain_calculator',
            description:
                "Калкулатор — the farm's grain position: what each commodity is worth against "
                + 'what it cost. The cost includes inputs USED from the store; `list_cost_entries` '
                + 'is what was PAID, so never add the two. The net worth and the margin COUNT the expected subsidies '
                + '(`supportValue`): say so, and that they are not paid yet. A crop with no `farmYieldKgPerDca` and no harvest has the subsidies alone.'
                + ' Takes no arguments. If `complete` is false, say so: figures were '
                + 'left out and the totals are partial.',
            parameters: { type: 'object', properties: {}, additionalProperties: false },
        },
        module: 'GRAIN',
        args: GrainCalculatorArgs,
        // `complete` already folds in both causes — a bounded read hitting its
        // cap, and rows that could not be valued.
        isPartial: (r) => (r as { complete?: boolean }).complete === false,
        run: async (ctx) => {
            // Through `buildCalculatorPayload`, which is what the route serves
            // — not a second projection of `getGrainNetWorth`. Two shapings of
            // one payload is how two answers diverge.
            const payload = buildCalculatorPayload(await getGrainNetWorth(ctx));
            // Every exclusion list is a set of rows the figures DO NOT
            // include: a planting with no yield estimate, a lot whose unit did
            // not resolve, a commodity with no price. A total computed over
            // the rest is not wrong, but it is not the farm either, and a
            // model given only the total would present it as the farm.
            const excluded = Object.entries(payload.exclusions as Record<string, unknown[]>)
                .filter(([, rows]) => Array.isArray(rows) && rows.length > 0)
                .map(([reason, rows]) => ({ reason, count: rows.length }));
            const left = excluded.reduce((n, e) => n + e.count, 0);
            return {
                generatedAt: payload.generatedAt,
                seasonId: payload.seasonId,
                farm: payload.farm,
                // `truncated` is the usecase's own word for "a bounded read hit
                // its cap", and `excluded` is "rows we could not value". Both
                // make the totals partial, and they are reported SEPARATELY
                // because the causes differ and only one of them is fixable by
                // the farmer (a missing price is ours; a missing yield
                // estimate is theirs).
                // The 12-row slice counts too. `truncated` and `excluded`
                // are about what the USECASE could not value; this is about
                // what the TOOL did not pass on, and a farmer asking "what is
                // my grain worth" cannot tell the three apart from a total.
                complete:
                    payload.truncated !== true
                    && left === 0
                    && (payload.rows as unknown[]).length <= 12,
                commoditiesTotal: (payload.rows as unknown[]).length,
                truncated: payload.truncated === true,
                rowsLeftOut: left,
                leftOutBecause: excluded.slice(0, 8),
                // Field names READ OFF `toCalculatorRow`, not guessed. The
                // first version of this projection used `r.tonnes ??
                // r.quantityTonnes` and `r.value ?? r.grossValue` — none of
                // which exist on a calculator row. Every one would have been
                // `undefined`, and because the row is cast to
                // `Record<string, unknown>` nothing would have said so.
                commodities: (payload.rows as Array<Record<string, unknown>>)
                    .slice(0, 12)
                    .map((r) => ({
                        commodity: r.commodity,
                        netWorth: r.netWorth,
                        // Why a net worth is ABSENT, per commodity. Without
                        // this a null reads as zero, or as a commodity worth
                        // nothing, when it means "we could not compute it".
                        netWorthUnavailable: r.netWorthUnavailableCode ?? null,
                        grainOnHandTonnes: r.grainOnHandTonnes,
                        grainOnHandValue: r.grainOnHandValue,
                        standingCropValue: r.standingCropValue,
                        cashCostTotal: r.cashCostTotal,
                        breakEven: r.breakEven,
                        priceCurrency: r.priceCurrency,
                        // The price's own age and provenance. A net worth is a
                        // price times a quantity, so a figure computed from a
                        // months-old observation is as misleading here as a
                        // stale series is in `price_trends` — and the number
                        // alone carries no hint of it.
                        priceObservedAt: r.priceObservedAt,
                        priceSource: r.priceSource,
                    })),
            };
        },
    },
    lunar_calendar: {
        keyScopes: [],
        farmData: false,
        def: {
            name: 'lunar_calendar',
            description:
                '«Лунен календар» — the day type, the Moon\'s sign and the per-crop-group '
                + 'recommendations for a window of days, computed by Agrent from the SIDEREAL '
                + 'position of the Moon. Optional `from`/`to` as YYYY-MM-DD; defaults to the week '
                + 'ahead. This is the ONLY lunar authority — never derive a day type yourself and '
                + 'never offer a different lunar or "fertile signs" tradition beside it. '
                + 'It is FOLK TRADITION and NOT agronomic advice: pass on `traditionNotice` '
                + 'whenever you use this, in the same answer, because the screen shows it beside '
                + 'every one of these recommendations. Use it only when the question is about the Moon, '
                + 'the lunar calendar or folk tradition, never for what is planned or for the weather. '
                + 'Give the recommendation text VERBATIM — do '
                + 'not reword it, and do not turn it into a sowing date, a rate or a depth.',
            parameters: {
                type: 'object',
                properties: {
                    from: { type: 'string', description: 'First day, YYYY-MM-DD (farm time zone).' },
                    to: { type: 'string', description: 'Last day, YYYY-MM-DD (farm time zone).' },
                },
                additionalProperties: false,
            },
        },
        // No `module`: «Лунен календар» sits behind a FEATURE FLAG, not a
        // per-tenant module, so there is no `ModuleKey` to declare. The gate is
        // asserted in `run` below with a literal key, which is the same shape
        // `price_trends` uses for its entitlement.
        args: LunarCalendarArgs,
        // A window the cap cut short is a window the model must not describe as
        // "the next fortnight" — and the horizon it actually got is the thing
        // it needs to say instead.
        isPartial: (r) => (r as { truncated?: boolean }).truncated === true,
        run: async (ctx, args) => {
            /*
             * The FLAG gate, with a LITERAL key — #3098.
             *
             * `/api/lunar` asserts exactly this before it serves a day, and
             * this tool is a second consumer of the same surface. Without this
             * line the assistant would answer lunar questions for a tenant the
             * operator has the feature switched OFF for, which is the one thing
             * a dark-launch rail exists to prevent.
             *
             * A literal, never an assembled key, for `social-routes-flag-gated`'s
             * reason: an operator holding the flag console has to be able to
             * find the flag that gates a surface by reading the surface.
             */
            await assertFeatureEnabled('lunar.enabled', ctx.userId);

            const { from, to } = args as z.infer<typeof LunarCalendarArgs>;
            /*
             * The FARM's today, not UTC's. `farmToday()` is
             * `dayKeyInTz(now, FARM_TIME_ZONE)` and `LUNAR_TIME_ZONE` IS
             * `FARM_TIME_ZONE`, so this is the same label the route produces —
             * reused rather than rebuilt, because a second spelling of "which
             * day is it" is how the assistant and the screen come to disagree
             * either side of midnight.
             */
            const todayKey = farmToday();
            const fromKey = from ?? todayKey;
            const toKey = to ?? addDaysToDayKey(fromKey, LUNAR_TOOL_WINDOW_DAYS - 1);

            /*
             * The SAME function `/api/lunar` calls. Not a second walk of the
             * ephemeris: #3090 is the owner being handed an invented lunar
             * tradition, and two computations of one day — however carefully
             * each is written — is how the assistant and the screen come to
             * disagree about today with nothing failing.
             */
            const days = lunarRange(fromKey, toKey, LUNAR_TOOL_MAX_DAYS);

            /*
             * The READER's language, resolved ONCE. Per day it would be a
             * catalogue load per day, and it cannot change inside one call.
             */
            const locale = resolveRequestLocale();
            const notice = await translateFor(locale, 'lunar.traditionNotice');

            return {
                timeZone: LUNAR_TIME_ZONE,
                /*
                 * The screen's own disclaimer, carried in the payload rather
                 * than left to the prompt. `lunar.traditionNotice` reads «Не е
                 * агрономски съвет» — so these recommendations are NOT the
                 * agronomic advice the system prompt requires a tool for, and
                 * an answer that passed them on without it would present folk
                 * tradition as agronomy. The prompt asks for it too; this makes
                 * it present in the data, so the model cannot relay the
                 * recommendations while having never been given the caveat.
                 */
                traditionNotice: notice,
                daysReturned: days.length,
                /*
                 * `lunarRange` caps at the limit it is given, so a window wider
                 * than the cap comes back short with nothing saying so. Derived
                 * by comparing what was asked for against what arrived.
                 */
                truncated: days.length >= LUNAR_TOOL_MAX_DAYS,
                maxDays: LUNAR_TOOL_MAX_DAYS,
                days: await Promise.all(
                    days.map(async (d): Promise<LunarDayRow> => ({
                        date: d.date,
                        dayType: await translateFor(locale, `lunar.dayType${cap(d.dayType)}`),
                        phaseName: await translateFor(locale, `lunar.phaseName${cap(d.phaseName)}`),
                        sign: await translateFor(locale, `lunar.sign${cap(d.sign)}`),
                        element: await translateFor(locale, `lunar.element${cap(d.element)}`),
                        // Rounded: the engine's illumination is a float and no
                        // farmer acts on its third decimal.
                        illuminationPercent: Math.round(d.illumination * 100),
                        recommendations: Object.fromEntries(
                            await Promise.all(
                                CROP_GROUPS.map(async (g) => [
                                    // The group's own catalogue label, so the
                                    // model never has to render `perennial`.
                                    await translateFor(locale, `lunar.group${cap(g)}`),
                                    // `recommendationKey` is IMPORTED, not
                                    // re-derived: `lunar-rules-have-copy`
                                    // imports it for the same reason, so a
                                    // rename cannot leave this agreeing with
                                    // itself while disagreeing with the
                                    // catalogue.
                                    await Promise.all(
                                        d.recommendations[g].map((r) =>
                                            translateFor(locale, `lunar.${recommendationKey(r)}`),
                                        ),
                                    ),
                                ] as const),
                            ),
                        ),
                    })),
                ),
            };
        },
    },
    price_trends: {
        keyScopes: ['trends'],
        farmData: false,
        def: {
            name: 'price_trends',
            description:
                'Борса price series for ONE commodity. For a crop that is not in the list say that Agrent has '
                + 'no price series for it. Each series is a different source, region '
                + 'and delivery stage and they are NOT comparable — never average them. Always say '
                + 'how old a price is: `staleDays` is how long ago that series last reported, and '
                + 'a series silent for months looks exactly as current as one reporting this week. '
                + 'Asked what a crop is worth, give the series with `shownInAgrent: true`: it is the '
                + 'price every screen of Agrent shows and the calculator uses. Name its source.',
            parameters: {
                type: 'object',
                properties: {
                    commodity: {
                        type: 'string',
                        enum: [...TREND_CHARTABLE],
                        description: 'The commodity to chart.',
                    },
                    range: {
                        type: 'string',
                        enum: [...TrendRange.options],
                        description: 'Defaults to 3m.',
                    },
                },
                required: ['commodity'],
                additionalProperties: false,
            },
        },
        args: ListPriceTrendsArgs,
        // More series than the 8 kept. Found while writing the guard below:
        // the projection ALREADY returns `seriesTotal`, so the slice was
        // detectable and silently undisclosed.
        isPartial: (r) => {
            const x = r as { series?: unknown[]; seriesTotal?: number };
            return Array.isArray(x.series) && typeof x.seriesTotal === 'number'
                && x.seriesTotal > x.series.length;
        },
        run: async (ctx, args) => {
            const a = ListPriceTrendsArgs.parse(args);
            // The entitlement gate, with a LITERAL capability — #2626.
            //
            // `getPriceTrends` takes no `RequestContext`, so unlike every
            // other tool here nothing downstream can assert this: the gate
            // lives in the three trends ROUTES and this tool is a fourth
            // consumer of it. Without this line a PAST_DUE tenant whose trends
            // surface is closed would be answered by the assistant.
            //
            // A LITERAL rather than a declarative registry field, deliberately.
            // §6 of `past-due-capability-coverage` builds its gated set from
            // `assertNotPastDueRestricted(ctx, '<literal>')`, so a capability
            // assembled at runtime is a gate no reader and no guard can find —
            // the same reason `social-routes-flag-gated` requires a literal
            // flag key. And §6 IS the enforcement: a future tool importing a
            // tenant-independent trends usecase without this line fails it.
            await assertNotPastDueRestricted(ctx, 'trends');
            // The READER's language, required and not defaulted: the payload is
            // Redis-cached across tenants, so a forgotten locale would poison
            // the cache for every later reader of that commodity.
            // `resolveRequestLocale` reads `uiLanguage` off the request context
            // and falls back to `bg` — NOT a cookie, which a bearer client does
            // not send.
            const payload = await getPriceTrends(a.commodity, a.range ?? '3m', resolveRequestLocale());
            const generated = new Date(payload.generatedAt).getTime();
            // First, because only 8 series are kept and they come sorted by
            // source: a dozen EC markets used to push out ZarnoBorsa and МЗХ.
            const shown = choosePriceSeries(payload.series, payload.generatedAt);
            const ordered = shown ? [shown, ...payload.series.filter((sx) => sx !== shown)] : payload.series;
            return {
                commodity: payload.commodity,
                range: payload.range,
                generatedAt: payload.generatedAt,
                series: ordered.slice(0, 8).map((sx) => {
                    const points = sx.points ?? [];
                    const latest = points[points.length - 1];
                    // Staleness against `generatedAt`, never a wall clock: the
                    // payload is cached for 6h and this process's clock is not
                    // the observation's. The openapi description is explicit
                    // that `lastObservedAt` is the newest observation ANYWHERE
                    // and that a dead series' last point "looks equally
                    // current" — so a model handed only `points` would quote a
                    // price from months ago as today's.
                    const staleDays =
                        sx.lastObservedAt != null && Number.isFinite(generated)
                            ? Math.max(
                                0,
                                Math.round(
                                    (generated - new Date(sx.lastObservedAt).getTime())
                                        / 86_400_000,
                                ),
                            )
                            : null;
                    return {
                        shownInAgrent: sx === shown,
                        source: sx.source,
                        region: sx.region,
                        stage: sx.stage ?? null,
                        // Unit and currency travel WITH the price. Two series
                        // of the same commodity routinely differ in both, and
                        // a bare number invites a comparison the data does not
                        // support.
                        unit: sx.unit,
                        currency: sx.currency,
                        latestPrice: latest?.price ?? null,
                        latestDate: latest?.date ?? null,
                        lastObservedAt: sx.lastObservedAt,
                        staleDays,
                        pointCount: points.length,
                    };
                }),
                seriesTotal: payload.series.length,
            };
        },
    },
    propose_treatment: {
        keyScopes: ['locations'],
        farmData: true,
        def: {
            name: 'propose_treatment',
            description:
                'PREPARE a ДНЕВНИК treatment record — spraying, fertilising or sowing — for the '
                + 'person to confirm. Writes NOTHING: when the record is COMPLETE it returns a draft the '
                + 'app opens in the real form, filled, which the person checks and saves; saving shows '
                + 'its ДНЕВНИК PDF. Owner ruling 2026-11-17: ASK until nothing is missing. CALL IT '
                + 'FIRST, at once, with whatever was said, even when the field, the crop, the dose or the day is not: '
                + 'never write a question of your own before it. Only its result knows what to ask, and only its '
                + '`offer` puts the answers on the screen for the person to tap. While the result has `prepared: false` it lists `missing` items and any '
                + '`unresolved` field words with candidates — ask the person for exactly those, in one '
                + 'short question, then call again with everything. Name the field in WORDS: blockName '
                + '(«Север»), parcelNumbers (parcel names or cadastral numbers) or crop («пшеница»). '
                + 'Never send an id; never invent a value the person did not say. '
                // #3467: the assistant asked for the rig, the registration
                // number and the unit of «3,5 гр», none of which the record
                // needs, and lost the request on the way.
                + 'Ask ONLY for what `missing` lists, never for the rig, a registration number or '
                + 'the quarantine: those are optional in the form. When nothing else is missing and the '
                + 'growth stage was not said, the result has `growthStageToAsk`: ask which фенофаза the '
                + 'crop was in, ONCE, and send the answer in phenophase. «Не знам», «без фенофаза», «няма значение» is an '
                + 'answer too: call again with everything said and phenophaseUnknown, and do not ask it again. `offer` is what they can answer: follow its `how`. What a spray was '
                + 'against goes in targetNote when it was said; when it was not, do NOT ask: the form '
                + 'opens with it empty, the result lists it in `leftEmpty`, and you ask the person in '
                + 'your one sentence to fill it in before saving. Keep the product '
                + 'name exactly as the person wrote it, even if it looks misspelt. When the result has '
                + '`doseToConfirm`, the dose is many times away from what this farm uses: ask which is right, '
                + 'naming both. When it has `registerWarnings`, say in one short sentence what does not agree with the '
                + 'БАБХ register of that day, and leave the decision to the person; propose no other product or dose.',
            parameters: {
                type: 'object',
                properties: {
                    kind: {
                        type: 'string',
                        enum: [...TREATMENT_KIND_VALUES],
                        description: 'SPRAY fills химични обработки, FERTILIZE fills торове, SEED is сеитба.',
                    },
                    occurredOn: {
                        type: 'string',
                        description: 'The calendar day, YYYY-MM-DD. «днес» is today\'s date from the context; '
                            + '«10.11.2026» and «10.11» are day.month (10 November).',
                    },
                    productName: { type: 'string', description: 'The product as NAMED. Never an id.' },
                    fertilizerName: { type: 'string', description: 'The fertiliser as named.' },
                    doseValue: { type: 'number', description: 'The dose as a number. The person picks the unit.' },
                    targetNote: { type: 'string', description: 'The pest or target treated.' },
                    phenophase: { type: 'string', description: 'The growth stage as said or as chosen: «братене», «BBCH 25», «Братене (BBCH 21–29)».' },
                    phenophaseUnknown: {
                        type: 'boolean',
                        enum: [true],
                        description: 'Only after you asked for the growth stage and the person does not know it, will not say, or wants the record without it.',
                    },
                    pppRegistrationNo: { type: 'string', description: 'Registration number, if stated.' },
                    quarantinePeriodDays: {
                        type: 'integer',
                        description: 'Quarantine in DAYS, 0-365 — a number, not text.',
                    },
                    applicationTechnique: { type: 'string', description: 'The rig used.' },
                    blockName: { type: 'string', description: 'The block, or the village whose land it is, as the person named it: «Север», «Дерманци».' },
                    parcelNumbers: {
                        type: 'array',
                        items: { type: 'string' },
                        description: PARCELS_AS_SAID,
                    },
                    crop: { type: 'string', description: 'The crop, «пшеница»: that part of the field named, or every parcel growing it when no field is named.' },
                    doseUnit: {
                        type: 'string',
                        description: 'The dose unit as said, e.g. «л/дка», «кг/дка». A dose with no area is '
                            + 'per decare, as Bulgarian farmers mean it: «10 мл» is «мл/дка», «3,5 гр» is «г/дка».',
                    },
                    doseConfirmed: {
                        type: 'boolean',
                        enum: [true],
                        description: 'Only after the result had `doseToConfirm`, you asked, and the person said that this '
                            + 'dose is right. Never on your own.',
                    },
                },
                additionalProperties: false,
            },
        },
        module: 'JOURNAL',
        args: ProposeTreatmentToolArgs,
        run: async (ctx, args, access) => {
            // A READ and no write: the words for the field resolve to parcels
            // the person can read (`place.ts`), and the draft is proposed only
            // when nothing a complete record needs is missing (#3162). The
            // policy that matters is the one on the route the PERSON posts to.
            // Typed by hand for `TreatmentDraftView`'s reason: the lifted
            // production shape infers as `unknown` per key.
            const { blockName, parcelNumbers, crop, doseUnit, doseConfirmed, phenophaseUnknown, ...fields } = ProposeTreatmentToolArgs.parse(args) as {
                blockName?: string;
                parcelNumbers?: string[];
                crop?: string;
                doseUnit?: string;
                doseConfirmed?: boolean;
                phenophaseUnknown?: boolean;
            } & Record<string, unknown>;
            const place = await resolvePlace(ctx, { block: blockName, parcels: parcelNumbers, crop });
            const cropProblem = oneCropProblem(place.parcels);
            const unresolved = cropProblem ? [...place.unresolved, cropProblem] : place.unresolved;
            const grown = cropProblem ? null : place.parcels[0]?.crop ?? null;
            if (grown && typeof fields.phenophase === 'string') fields.phenophase = stageSaid(grown, fields.phenophase);
            const draft = {
                ...fields,
                ...(place.parcels.length > 0 && !cropProblem
                    ? { chosenParcels: place.parcels.map((p) => ({ id: p.id, label: p.label, crop: p.crop as string })) }
                    : {}),
                ...(doseUnit ? { doseUnitLabel: doseUnit } : {}),
            };
            const missing = missingTreatmentItems(draft);
            if (missing.length > 0 || unresolved.length > 0) {
                const crops = place.parcels.length === 0 && unresolved.length === 0
                    ? (await listTenantCropTotals(ctx)).map((total) => total.cropType)
                    : cropProblem ? [...new Set(place.parcels.flatMap((p) => (p.crop?.trim() ? [p.crop] : [])))] : [];
                const labels = crops.length > 0 ? await loadDocumentCropLabels() : new Map<string, string>();
                return {
                    prepared: false,
                    missing,
                    unresolved,
                    ...answersToOffer(crops.map((one) => cropLabelForDocument(labels, one) ?? one), access),
                    understood: { ...fields, fields: place.parcels.map((p) => p.label) },
                };
            }
            const product = fields.productName ?? fields.fertilizerName;
            const strange = doseConfirmed || typeof product !== 'string' || typeof fields.doseValue !== 'number' || !doseUnit
                ? null
                : await unusualDose(ctx, { product, value: fields.doseValue, unit: doseUnit });
            if (strange) {
                return {
                    prepared: false,
                    doseToConfirm: { said: `${fields.doseValue} ${doseUnit}`, usual: strange.usual, on: strange.on },
                    understood: { ...fields, fields: place.parcels.map((p) => p.label) },
                };
            }
            // Last, because its answers are the crop's own (owner, 2026-12-31). A sowing has no stage.
            if (fields.kind !== 'SEED' && fields.phenophase === undefined && !phenophaseUnknown) {
                return {
                    prepared: false,
                    growthStageToAsk: { crop: cropLabelForDocument(await loadDocumentCropLabels(), grown) },
                    ...answersToOffer([...stageLabelsOf(grown), STAGE_NOT_KNOWN], access),
                    understood: { ...fields, fields: place.parcels.map((p) => p.label) },
                };
            }
            const outcome = proposeDraft('treatment', draft);
            if (!outcome.ok) throw new Error(outcome.message);
            const leftEmpty = emptyTreatmentItems(draft);
            // What does not agree with the БАБХ register (#4037). The form says it too.
            const register = fields.kind === 'SPRAY' && typeof product === 'string'
                ? await checkSprayInRegister(ctx, {
                    product,
                    ...(typeof fields.pppRegistrationNo === 'string' ? { number: fields.pppRegistrationNo } : {}),
                    ...(place.parcels[0]?.crop ? { crop: place.parcels[0].crop } : {}),
                    ...(typeof fields.doseValue === 'number' && doseUnit ? { dose: fields.doseValue, unit: doseUnit } : {}),
                    ...(typeof fields.quarantinePeriodDays === 'number' ? { periodDays: fields.quarantinePeriodDays } : {}),
                })
                : null;
            return {
                prepared: true,
                kind: outcome.proposal?.kind,
                draft: outcome.proposal?.draft,
                ...(leftEmpty.length > 0 ? { leftEmpty } : {}),
                ...(register && register.findings.length > 0 ? { registerWarnings: register.findings, registerOf: register.registerOf } : {}),
            };
        },
        proposes: 'treatment',
    },
    propose_activity: {
        keyScopes: [],
        farmData: false,
        def: {
            name: 'propose_activity',
            description:
                'PREPARE a farm activity record — pruning, cultivation or harvest — for the person '
                + 'to confirm. Writes NOTHING. Сеитба is NOT an activity: use propose_treatment '
                + 'with kind SEED. Do NOT include parcels; the person picks them in the form.',
            parameters: {
                type: 'object',
                properties: {
                    kind: {
                        type: 'string',
                        enum: [...ACTIVITY_KIND_VALUES],
                        description: 'Pruning, cultivation or harvest.',
                    },
                    occurredOn: { type: 'string', description: 'The calendar day, YYYY-MM-DD.' },
                    harvestKg: { type: 'number', description: 'Harvested kilograms, for a HARVEST.' },
                },
                additionalProperties: false,
            },
        },
        module: 'JOURNAL',
        args: ProposeActivityArgs,
        run: async (_ctx, args) => {
            const outcome = proposeDraft('activity', args);
            if (!outcome.ok) throw new Error(outcome.message);
            return { prepared: true, kind: outcome.proposal?.kind, draft: outcome.proposal?.draft };
        },
        proposes: 'activity',
    },
    propose_cost_entry: {
        keyScopes: [],
        farmData: false,
        def: {
            name: 'propose_cost_entry',
            description:
                'PREPARE an expense (разход) for the person to confirm — owner, 2026-11-20. Writes '
                + 'NOTHING: when the category and the amount are known it returns a draft the app '
                + 'opens as a filled expense line, which the person checks and saves. Use it whenever '
                + 'the person asks to add, record or enter an expense, a cost or a payment. Goods '
                + 'bought WITH a quantity («купих 100 кг торове за 80 евро») are a delivery: when you '
                + 'have a tool that prepares a delivery, use that one instead, because its form can '
                + 'write the expense too. While the '
                + 'result has `prepared: false` it lists `missing` items — ask for exactly those, in '
                + 'one short question, then call again with everything. The amount is the TOTAL paid, '
                + 'in the farm\'s currency. Name a crop in words («пшеница») only if the person tied '
                + 'the expense to one; otherwise leave it out and it is booked for the whole farm. '
                + 'Never invent a value the person did not say.',
            parameters: {
                type: 'object',
                properties: {
                    category: {
                        type: 'string',
                        enum: [...COST_CATEGORY_VALUES],
                        description:
                            'PAYROLL заплати, RENT рента/наем, FERTILIZER торове, FUEL горива, SEED '
                            + 'семена, PESTICIDE препарати, SERVICE услуги, CREDIT лихви по кредит, '
                            + 'DEPRECIATION амортизация, OTHER друго.',
                    },
                    amount: { type: 'number', description: 'The total paid, a positive number.' },
                    incurredOn: { type: 'string', description: 'The day it was paid, YYYY-MM-DD. Omit for today.' },
                    supplier: { type: 'string', description: 'Who was paid, if said.' },
                    description: { type: 'string', description: 'What it was, in the person\'s words, if said.' },
                    crop: { type: 'string', description: 'The crop it was for, «пшеница», only if said.' },
                },
                additionalProperties: false,
            },
        },
        module: 'GRAIN',
        args: ProposeCostToolArgs,
        run: async (_ctx, args) => {
            // No read and no write: the draft is validated against the
            // production body's own field types, and the PERSON posts it from
            // the form, where the route's policy and checks apply.
            const { crop, ...fields } = ProposeCostToolArgs.parse(args) as { crop?: string } & Record<string, unknown>;
            const missing = missingCostItems(fields);
            if (missing.length > 0) {
                return { prepared: false, missing, understood: { ...fields, ...(crop ? { crop } : {}) } };
            }
            const outcome = proposeDraft('cost', { ...fields, ...(crop ? { commodityCanonical: crop } : {}) });
            if (!outcome.ok) throw new Error(outcome.message);
            return { prepared: true, kind: outcome.proposal?.kind, draft: outcome.proposal?.draft };
        },
        proposes: 'cost',
    },
    propose_stock_receipt: {
        keyScopes: [],
        farmData: false,
        def: {
            name: 'propose_stock_receipt',
            description:
                'PREPARE a delivery to the farm\'s store («Склад», наличности) for the person to '
                + 'confirm — owner, 2026-12-24. Writes NOTHING: when the product and the quantity are '
                + 'known it returns a draft the app opens as a filled «Нова доставка», which the person '
                + 'checks and saves. Use it whenever the person asks to add a product or a quantity to '
                + 'the stock, says they bought, received or loaded goods («купих», «взех», «докараха»), or '
                + 'tells you what they have in store. Call it at once with what was said; do not ask whether '
                + 'to record it. A product whose name looks wrong is sent as it was said: the tool knows what the '
                + 'farm has and says which one may be meant. A payment with no goods or no quantity is propose_cost_entry. While the '
                + 'result has `prepared: false` it lists `missing` items — ask for exactly those, in one '
                + 'short question, then call again with everything. The price, the supplier and the day '
                + 'are optional: pass them when said and do not ask for them. Bags, packs and cans are '
                + 'not units: ask how many kilograms or litres they hold, and multiply when both '
                + 'numbers were said («20 торби по 25 кг» is 500 kg). It does not know what is '
                + 'already in the store and cannot take anything out of it. '
                + 'Never invent a value the person did not say.',
            parameters: {
                type: 'object',
                properties: {
                    productName: { type: 'string', description: 'The product as the person said it, «амониева селитра».' },
                    category: {
                        type: 'string',
                        enum: [...STOCK_CATEGORY_VALUES],
                        description:
                            'SEED семена, PESTICIDE препарати, FERTILIZER торове, AMENDMENT подобрители '
                            + 'на почвата, FUEL горива, HARVESTED_PRODUCE продукция, OTHER друго. Leave '
                            + 'it out unless the product or the person makes it clear.',
                    },
                    quantity: {
                        type: 'number',
                        description: 'The number as it was said, in the unit it was said in: «два тона» is 2, «тон и половина» 1.5.',
                    },
                    unitLabel: {
                        type: 'string',
                        enum: [...STOCK_UNIT_KEYS],
                        description:
                            'The unit the person said, never converted. kg кг, g г, t тон, l литър, ml мл, each брой.',
                    },
                    totalCostAmount: {
                        type: 'number',
                        description: 'What the whole delivery cost, in EURO. If the person said leva, ask for the euro amount; never convert.',
                    },
                    unitCostAmount: {
                        type: 'number',
                        description:
                            'The price of ONE unit of the quantity, in EURO, when a unit price was said '
                            + 'instead of a total. Send one of the two prices, never both. When the price '
                            + 'is per another unit, give the quantity in that unit too (2 т по 0,45 €/кг: '
                            + '2000 kg at 0.45).',
                    },
                    supplier: { type: 'string', description: 'Who it was bought from, if said.' },
                    newProduct: { type: 'boolean', enum: [true], description: 'Only after they said that it is not the product you asked about.' },
                    receivedAt: { type: 'string', description: 'The day it came in, YYYY-MM-DD. Omit for today.' },
                },
                additionalProperties: false,
            },
        },
        module: 'INVENTORY',
        args: ProposeStockReceiptToolArgs,
        run: async (ctx, args, access) => {
            const { newProduct, ...said } = ProposeStockReceiptToolArgs.parse(args);
            const fields: Record<string, unknown> = { ...said };
            // The one read, only where the farm's records may be read: is the
            // name a slip for a product it has (#3977)?
            const meant = access.farmData && said.productName && !newProduct
                ? await productMeant(ctx, said.productName) : null;
            if (meant && 'is' in meant) fields.productName = meant.is;
            if (meant && 'maybe' in meant) {
                return {
                    prepared: false,
                    understood: fields,
                    note: `The farm has no «${said.productName}» and has «${meant.maybe}». Ask: «${meant.maybe} ли имате предвид?», `
                        + 'and say the quantity back. If they do, call again with that name; if it is another product, call again with newProduct: true.',
                };
            }
            const missing = missingStockItems(fields);
            if (missing.length > 0) return { prepared: false, missing, understood: fields };
            const outcome = proposeDraft('stock_receipt', fields);
            if (!outcome.ok) throw new Error(outcome.message);
            return { prepared: true, kind: outcome.proposal?.kind, draft: outcome.proposal?.draft };
        },
        proposes: 'stock_receipt',
    },
    propose_task: {
        keyScopes: ['locations'],
        farmData: true,
        def: {
            name: 'propose_task',
            description:
                'PREPARE a task («Нова задача») for the person to confirm. Writes NOTHING: when it is '
                + 'known what is to be done, it returns a draft the app opens as a filled form, which '
                + 'the person checks and saves. Use it for work still TO BE done: «трябва да», «запиши '
                + 'ми да», «напомни ми да», «кажи на Иван да». Work already done is propose_treatment '
                + 'or propose_activity. While the result has `prepared: false` it lists `missing` and '
                + '`unresolved` items: ask for exactly those, in one short question, then call again '
                + 'with everything. The day, the field and the person are optional: pass them when said '
                + 'and do not ask for them. An `unresolved` person has a `note`: ask as it says, or call '
                + 'again without the person. Never send an id; '
                + 'never invent a value the person did not say.',
            parameters: {
                type: 'object',
                properties: {
                    title: { type: 'string', description: 'What is to be done, short, in the person\'s words: «Проверка на помпата».' },
                    farmTaskType: {
                        type: 'string',
                        enum: [...FARM_TASK_TYPE_KEYS],
                        description: 'The type of work the task is. OTHER when none fits; do not ask for it.',
                    },
                    description: { type: 'string', description: 'Anything else that was said about the work.' },
                    dueOn: { type: 'string', description: 'The day it is due, YYYY-MM-DD. Omit when no day was said.' },
                    blockName: { type: 'string', description: 'The block, or the village whose land it is, as the person named it: «Север», «Дерманци».' },
                    parcelNumbers: {
                        type: 'array',
                        items: { type: 'string' },
                        description: 'Parcel names or cadastral numbers, when only some parcels were named.',
                    },
                    crop: { type: 'string', description: 'A crop, «пшеница», when the task is for every parcel growing it.' },
                    assigneeName: { type: 'string', description: 'Who is to do it, as said: «Иван».' },
                    forMe: { type: 'boolean', description: 'true when the person said they will do it themselves.' },
                },
                additionalProperties: false,
            },
        },
        args: ProposeTaskToolArgs,
        run: async (ctx, args) => {
            const { blockName, parcelNumbers, crop, assigneeName, forMe, ...fields } = ProposeTaskToolArgs.parse(args) as {
                blockName?: string;
                parcelNumbers?: string[];
                crop?: string;
                assigneeName?: string;
                forMe?: boolean;
            } & Record<string, unknown>;
            const place = await resolvePlace(ctx, { block: blockName, parcels: parcelNumbers, crop });
            const person = forMe
                ? { id: ctx.userId }
                : assigneeName === undefined ? null : await resolvePerson(ctx, assigneeName);
            // Without the names it might have been: see `people.ts`.
            const unresolved = [
                ...place.unresolved,
                ...(person !== null && person.id === null
                    ? [{ said: assigneeName as string, candidates: [], what: 'person', note: PERSON_NOTE[person.why] }]
                    : []),
            ];
            const missing = missingTaskItems(fields);
            if (missing.length > 0 || unresolved.length > 0) {
                return {
                    prepared: false,
                    missing,
                    unresolved,
                    understood: { ...fields, fields: place.parcels.map((p) => p.label) },
                };
            }
            const outcome = proposeDraft('task', {
                ...fields,
                ...(place.parcels.length > 0
                    ? { chosenParcels: place.parcels.map(({ id, label }) => ({ id, label })) }
                    : {}),
                ...(person?.id ? { assignee: { id: person.id, said: forMe ? null : (assigneeName ?? null) } } : {}),
            });
            if (!outcome.ok) throw new Error(outcome.message);
            return { prepared: true, kind: outcome.proposal?.kind, draft: outcome.proposal?.draft };
        },
        proposes: 'task',
    },
    propose_field_note: {
        keyScopes: ['locations'],
        farmData: true,
        def: {
            name: 'propose_field_note',
            description:
                'PREPARE a note about ONE parcel for the person to confirm. Writes NOTHING. Use it when '
                + 'the person tells you something they saw or want remembered about a field («запиши, че '
                + 'в парцел 3 има вода»), and it is neither work done, nor work to do, nor weeds. '
                + ONE_PARCEL_RULE,
            parameters: {
                type: 'object',
                properties: {
                    ...ONE_PARCEL_PROPERTIES,
                    body: { type: 'string', description: 'The note, in the person\'s own words.' },
                },
                additionalProperties: false,
            },
        },
        args: ProposeFieldNoteToolArgs,
        run: async (ctx, args) => prepareParcelRecord(ctx, 'field_note', ProposeFieldNoteToolArgs.parse(args)),
        proposes: 'field_note',
    },
    propose_weeds: {
        keyScopes: ['locations'],
        farmData: true,
        def: {
            name: 'propose_weeds',
            description:
                'PREPARE a record of the weeds seen on ONE parcel for the person to confirm. Writes '
                + 'NOTHING. Weeds are kept on the parcel, never as a task or a note. Spraying against '
                + 'them is propose_treatment. '
                + ONE_PARCEL_RULE,
            parameters: {
                type: 'object',
                properties: {
                    ...ONE_PARCEL_PROPERTIES,
                    weeds: {
                        type: 'array',
                        items: { type: 'string' },
                        description:
                            'Each weed by its name in the singular. Listed: Балур, Кокоше просо, Зелена '
                            + 'кощрява, Див овес, Троскот, Паламида, Полска поветица, Бяла лобода, '
                            + 'Обикновен щир, Полски синап, Дива ряпа, Полски мак, Лепка. Any other '
                            + 'weed as the person said it.',
                    },
                    observedOn: { type: 'string', description: 'The day they were seen, YYYY-MM-DD. Omit for today.' },
                    notes: { type: 'string', description: 'Anything else that was said about them.' },
                },
                additionalProperties: false,
            },
        },
        args: ProposeWeedsToolArgs,
        run: async (ctx, args) => {
            const { weeds, ...said } = ProposeWeedsToolArgs.parse(args) as { weeds?: string[] } & ParcelRecordWords;
            const named = weeds && [...new Set(await Promise.all(weeds.map(weedValue)))];
            return prepareParcelRecord(ctx, 'weeds', { ...said, ...(named ? { weeds: named } : {}) });
        },
        proposes: 'weeds',
    },
    propose_crop_season: {
        keyScopes: ['locations'],
        farmData: true,
        def: {
            name: 'propose_crop_season',
            description:
                'PREPARE a line in the crop history of ONE parcel for the person to confirm: which crop '
                + 'was harvested there in a year, and its yield. Writes NOTHING. Use it for the '
                + 'history («през 2023 на парцел 3 имаше пшеница»). Sowing or harvesting done now is '
                + 'propose_treatment or propose_activity. '
                + ONE_PARCEL_RULE,
            parameters: {
                type: 'object',
                properties: {
                    ...ONE_PARCEL_PROPERTIES,
                    year: { type: 'integer', description: 'The year of the HARVEST. Wheat sown in October 2022 is 2023.' },
                    cropType: { type: 'string', description: 'The crop, «пшеница».' },
                    yieldKgPerDca: {
                        type: 'number',
                        description: 'The yield in kg per decare. Tonnes per hectare times 100. Never work it out from a total.',
                    },
                    sownOn: { type: 'string', description: 'The day it was sown, YYYY-MM-DD, if said.' },
                    harvestedOn: { type: 'string', description: 'The day it was harvested, YYYY-MM-DD, if said.' },
                    notes: { type: 'string', description: 'Anything else that was said about it.' },
                },
                additionalProperties: false,
            },
        },
        args: ProposeCropSeasonToolArgs,
        run: async (ctx, args) => {
            const { cropType, ...said } = ProposeCropSeasonToolArgs.parse(args) as { cropType?: string } & ParcelRecordWords;
            return prepareParcelRecord(ctx, 'crop_season', {
                ...said,
                ...(cropType ? { cropType: await cropValue(cropType) } : {}),
            });
        },
        proposes: 'crop_season',
    },
    propose_task_close: {
        keyScopes: ['tasks'],
        farmData: true,
        def: {
            name: 'propose_task_close',
            description:
                'PREPARE the closing of ONE open task for the person to confirm. Writes NOTHING. Use '
                + 'it when the person says a task is finished («готов съм с помпата», «затвори '
                + 'задачата за оранта»). The form asks three things: whether it was done '
                + 'successfully, which weeds were seen, and a comment. Pass only what was said and do '
                + 'NOT ask for the rest, the form does. While the result has `prepared: false`, ask '
                + 'which task it is, offering the `candidates`, then call again. Never send an id; '
                + 'never invent a value the person did not say.',
            parameters: {
                type: 'object',
                properties: {
                    taskName: { type: 'string', description: 'A word or two from the title of the task, as said: «помпата».' },
                    onScreen: ON_SCREEN_ARG,
                    completed: { type: 'boolean', description: 'Whether the work was done successfully. Only when said.' },
                    weeds: { type: 'array', items: { type: 'string' }, description: 'Weeds seen while doing it, names in the singular.' },
                    noWeeds: { type: 'boolean', enum: [true], description: 'true only when the person said there were no weeds.' },
                    comment: { type: 'string', description: 'Anything else that was said about the work.' },
                },
                additionalProperties: false,
            },
        },
        args: ProposeTaskCloseToolArgs,
        run: async (ctx, args, access) => {
            const { taskName, onScreen, weeds, noWeeds, ...said } = ProposeTaskCloseToolArgs.parse(args) as {
                taskName?: string;
                onScreen?: true;
                weeds?: string[];
                noWeeds?: true;
                completed?: boolean;
                comment?: string;
            };
            const { task, unresolved } = await saidTask(ctx, { taskName, onScreen }, access);
            if (!task) return { prepared: false, missing: ['which open task'], unresolved, understood: said };
            // Weeds and «no weeds» together answer nothing, so the form asks.
            const named = weeds && !noWeeds ? [...new Set(await Promise.all(weeds.map(weedValue)))] : null;
            const outcome = proposeDraft('task_close', {
                ...said,
                ...(named ? { weeds: named } : {}),
                ...(noWeeds && !weeds ? { noWeeds } : {}),
                chosenTask: task,
            });
            if (!outcome.ok) throw new Error(outcome.message);
            return { prepared: true, kind: outcome.proposal?.kind, draft: outcome.proposal?.draft };
        },
        proposes: 'task_close',
    },
    propose_task_comment: {
        keyScopes: ['tasks'],
        farmData: true,
        def: {
            name: 'propose_task_comment',
            description:
                'PREPARE a comment on ONE open task for the person to confirm. Writes NOTHING. Use it '
                + 'when they want something written on a task («добави към задачата за помпата, че '
                + 'чакаме част»). A finished task is propose_task_close; something about a field and no '
                + 'task is propose_field_note. While the result has `prepared: false`, ask what is '
                + '`missing`, offering the `candidates`, then call again. Never send an id; never add '
                + 'to what they said.',
            parameters: {
                type: 'object',
                properties: {
                    taskName: { type: 'string', description: 'A word or two from the title of the task, as said: «помпата».' },
                    onScreen: ON_SCREEN_ARG,
                    body: { type: 'string', description: 'The comment, in the person\'s own words.' },
                },
                additionalProperties: false,
            },
        },
        args: ProposeTaskCommentToolArgs,
        run: async (ctx, args, access) => {
            const { body, ...which } = ProposeTaskCommentToolArgs.parse(args) as {
                body?: string;
                taskName?: string;
                onScreen?: true;
            };
            const { task, unresolved } = await saidTask(ctx, which, access);
            const missing = [...(task ? [] : ['which open task']), ...(body ? [] : ['what to write'])];
            if (!task || !body) {
                return { prepared: false, missing, unresolved, understood: { ...(body ? { body } : {}), ...(task ? { task: task.title } : {}) } };
            }
            const outcome = proposeDraft('task_comment', { body, chosenTask: task });
            if (!outcome.ok) throw new Error(outcome.message);
            return { prepared: true, kind: outcome.proposal?.kind, draft: outcome.proposal?.draft };
        },
        proposes: 'task_comment',
    },
    propose_change: {
        keyScopes: ['tasks', 'journal', 'grain', 'inventory', 'exchange'],
        farmData: true,
        // No `module` here: each record's own is asked for by `prepareChange`.
        def: proposeChangeDef(CHANGE_SUBJECTS),
        args: ProposeChangeToolArgs,
        run: async (ctx, args, access) => {
            const said = ProposeChangeToolArgs.parse(args);
            if (!access.changes?.includes(said.subject)) {
                return { prepared: false, note: 'This version of the app has no form for that correction.' };
            }
            const result = await prepareChange(ctx, said, access.openRecord);
            if (!result.prepared) return result;
            const outcome = proposeDraft('change', result.draft);
            if (!outcome.ok) throw new Error(outcome.message);
            return { prepared: true, kind: outcome.proposal?.kind, draft: outcome.proposal?.draft };
        },
        proposes: 'change',
    },
    propose_listing: {
        // Reads nothing: the draft is the person's own words.
        keyScopes: ['exchange'],
        farmData: false,
        module: 'EXCHANGE',
        def: {
            name: 'propose_listing',
            description:
                'PREPARE a new listing in «Борса» for the person to read and publish themselves. Publishes '
                + 'NOTHING. Use it for «пусни обява», «искам да продам 20 тона пшеница», «търся ечемик». Only '
                + 'crops can be listed. While the result has `prepared: false`, ask for exactly what is '
                + '`missing` or `unresolved`, offering the `candidates`, then call again with everything. A '
                + 'price nobody said is left out: the form offers «по договаряне». Never take a price from '
                + 'the news or another listing; never invent a value.',
            parameters: {
                type: 'object',
                properties: {
                    side: { type: 'string', enum: ['SELL', 'BUY'], description: 'SELL to sell, BUY when looking for it.' },
                    commodity: { type: 'string', description: 'The crop as said, «пшеница».' },
                    quantityTonnes: { type: 'number', description: 'Tonnes. Divide kilograms by 1000.' },
                    pricePerTonne: { type: 'number', description: 'EUR per tonne, only when said. EUR per kg times 1000.' },
                    region: { type: 'string', description: 'The region (област) as said, «Плевен».' },
                    expiresOn: { type: 'string', description: 'The last day it is valid, YYYY-MM-DD, if said.' },
                    description: { type: 'string', description: 'What else was said for the buyer. No phone or name.' },
                },
                additionalProperties: false,
            },
        },
        args: ProposeListingToolArgs,
        run: async (_ctx, args) => prepareListing(ProposeListingToolArgs.parse(args)),
        proposes: 'listing',
    },
    propose_insurance_request: {
        keyScopes: ['locations'],
        farmData: true,
        def: {
            name: 'propose_insurance_request',
            description:
                'PREPARE a request to the insurer about ONE parcel for the person to read and send '
                + 'themselves. Sends NOTHING. Use it for «искам застраховка за парцел 3», «застраховай '
                + 'пшеницата срещу градушка». Never state or estimate what it will cost: the form works that '
                + 'out. '
                + ONE_PARCEL_RULE,
            parameters: {
                type: 'object',
                properties: {
                    ...ONE_PARCEL_PROPERTIES,
                    productKey: {
                        type: 'string',
                        enum: [...INSURED_CROP_KEYS],
                        description: 'The crop. Leave out when not said: the parcel\'s own is used.',
                    },
                    covers: {
                        type: 'array',
                        items: { type: 'string', enum: [...INSURANCE_COVER_KEYS] },
                        description:
                            'The risks said besides hail, which is always covered. `frost` is a killed crop sown '
                            + 'again, `lateFrost` a frost in April or May, `resowing` the package for sowing again.',
                    },
                    areaDca: { type: 'number', description: 'Decares, only when less than the whole parcel. Hectares times 10.' },
                    sumInsured: { type: 'number', description: 'The sum insured in EUR, only when said.' },
                    instalments: { type: 'integer', description: 'In how many payments, 1 to 4, only when said.' },
                    message: { type: 'string', description: 'A question or note to the insurer, in the person\'s words.' },
                },
                additionalProperties: false,
            },
        },
        args: ProposeInsuranceToolArgs,
        run: async (ctx, args) => prepareInsurance(ctx, ProposeInsuranceToolArgs.parse(args)),
        proposes: 'insurance',
    },
    propose_offer_request: {
        keyScopes: [],
        farmData: false,
        def: {
            name: 'propose_offer_request',
            description:
                'PREPARE a request to a company about its offer in «Оферти» for the person to read and send '
                + 'themselves. Sends NOTHING, and the form asks for the person\'s consent: never say it was '
                + 'given. Only when the person asks for that offer. It finds the offer by itself: call it at once, '
                + 'without `list_promotions` before it. While the result has `prepared: false`, '
                + 'ask what its `missing`, `unresolved` or `note` says, then call again. Never send an id.',
            parameters: {
                type: 'object',
                properties: {
                    offerName: { type: 'string', description: 'The company or a word from the title, as the person said it.' },
                    message: { type: 'string', description: 'What they want to ask, in their words.' },
                },
                additionalProperties: false,
            },
        },
        args: ProposeOfferRequestToolArgs,
        run: async (ctx, args) => prepareOfferRequest(ctx, ProposeOfferRequestToolArgs.parse(args)),
        proposes: 'offer_request',
    },
    propose_message: {
        // Exchange listings are read for one target; the others are a person's
        // own conversations, which no key family covers.
        keyScopes: ['exchange'],
        farmData: true,
        // No `module` here: only a question about a listing needs «Борса», and
        // `prepareMessage` asks for it.
        def: proposeMessageDef(MESSAGE_TARGETS),
        args: ProposeMessageToolArgs,
        run: async (ctx, args, access) =>
            prepareMessage(ctx, ProposeMessageToolArgs.parse(args), access.messages ?? []),
        proposes: 'message',
    },
    propose_machine_form: {
        keyScopes: ['assets'],
        farmData: true,
        def: pageFormDef('propose_machine_form', formsOf('propose_machine_form', PAGE_FORMS)),
        args: MachineFormToolArgs,
        run: async (ctx, args, access) => preparePageForm(ctx, MachineFormToolArgs.parse(args), access.pageForms ?? []),
        proposes: 'page_form',
    },
    propose_grain_form: {
        keyScopes: ['grain', 'locations'],
        farmData: true,
        module: 'GRAIN',
        def: pageFormDef('propose_grain_form', formsOf('propose_grain_form', PAGE_FORMS)),
        args: GrainFormToolArgs,
        run: async (ctx, args, access) => preparePageForm(ctx, GrainFormToolArgs.parse(args), access.pageForms ?? []),
        proposes: 'page_form',
    },
    propose_planning_form: {
        keyScopes: ['planning', 'locations'],
        farmData: true,
        module: 'PLANNING',
        def: pageFormDef('propose_planning_form', formsOf('propose_planning_form', PAGE_FORMS)),
        args: PlanningFormToolArgs,
        run: async (ctx, args, access) => preparePageForm(ctx, PlanningFormToolArgs.parse(args), access.pageForms ?? []),
        proposes: 'page_form',
    },
    propose_rent_form: {
        keyScopes: ['leases', 'locations'],
        farmData: true,
        def: pageFormDef('propose_rent_form', formsOf('propose_rent_form', PAGE_FORMS)),
        args: RentFormToolArgs,
        run: async (ctx, args, access) => preparePageForm(ctx, RentFormToolArgs.parse(args), access.pageForms ?? []),
        proposes: 'page_form',
    },
    propose_farm_form: {
        keyScopes: ['locations'],
        farmData: true,
        def: pageFormDef('propose_farm_form', formsOf('propose_farm_form', PAGE_FORMS)),
        args: FarmFormToolArgs,
        run: async (ctx, args, access) => preparePageForm(ctx, FarmFormToolArgs.parse(args), access.pageForms ?? []),
        proposes: 'page_form',
    },
    propose_product_form: {
        keyScopes: ['items', 'units'],
        farmData: true,
        module: 'INVENTORY',
        def: pageFormDef('propose_product_form', formsOf('propose_product_form', PAGE_FORMS)),
        args: ProductFormToolArgs,
        run: async (ctx, args, access) => preparePageForm(ctx, ProductFormToolArgs.parse(args), access.pageForms ?? []),
        proposes: 'page_form',
    },
    propose_document_form: {
        keyScopes: ['evidence', 'knowledge', 'journal'],
        farmData: true,
        def: pageFormDef('propose_document_form', formsOf('propose_document_form', PAGE_FORMS)),
        args: DocumentFormToolArgs,
        run: async (ctx, args, access) => preparePageForm(ctx, DocumentFormToolArgs.parse(args), access.pageForms ?? []),
        proposes: 'page_form',
    },
    propose_diary_form: {
        keyScopes: ['journal'],
        farmData: true,
        module: 'JOURNAL',
        def: pageFormDef('propose_diary_form', formsOf('propose_diary_form', PAGE_FORMS)),
        args: DiaryFormToolArgs,
        run: async (ctx, args, access) => preparePageForm(ctx, DiaryFormToolArgs.parse(args), access.pageForms ?? []),
        proposes: 'page_form',
    },
    propose_staff_form: {
        // Agrent's own staff. Another farm's app is never told of these forms
        // (`pageFormsFor`), and `preparePageForm` refuses them there as well.
        keyScopes: 'person',
        farmData: false,
        def: pageFormDef('propose_staff_form', formsOf('propose_staff_form', PAGE_FORMS)),
        args: StaffFormToolArgs,
        run: async (ctx, args, access) => preparePageForm(ctx, StaffFormToolArgs.parse(args), access.pageForms ?? []),
        proposes: 'page_form',
    },
    offer_diary_document: {
        keyScopes: ['journal', 'locations'],
        farmData: true,
        def: {
            name: 'offer_diary_document',
            description:
                'OFFER a ДНЕВНИК PDF for the person to download — owner ruling 2026-11-17. '
                + 'Generates and writes NOTHING: the app shows a button and makes the PDF when the '
                + 'person taps it. Use it whenever asked for the journal, the diary or a ДНЕВНИК as a '
                + 'document or PDF. Three documents: farm-campaign = «Дневник на стопанството», the '
                + 'whole farm for one campaign (1 October – 30 September; omit campaign for the current '
                + 'one); block-register = the БАБХ ДНЕВНИК for ONE block over a period (locationId from '
                + 'list_blocks; from/to default to the campaign); treatment = one recorded treatment '
                + '(treatmentGroupId from list_journal_entries). Never invent an id. To RECORD work, use '
                + 'propose_treatment or propose_activity instead — this tool only offers what is recorded. '
                + 'Asked for a calendar year («за 2026»), pass `year` and not `campaign`: both campaigns of '
                + 'that year are offered, and you say which is which.',
            parameters: {
                type: 'object',
                properties: {
                    document: { type: 'string', enum: ['farm-campaign', 'block-register', 'treatment'] },
                    campaign: { type: 'string', description: 'YYYY-YYYY, e.g. 2025-2026. Omit for the current campaign.' },
                    year: { type: 'integer', description: 'A calendar year, when that is what was asked for.' },
                    locationId: { type: 'string', description: 'A block id from list_blocks. Never invent one.' },
                    from: { type: 'string', description: 'First day, YYYY-MM-DD (block-register only).' },
                    to: { type: 'string', description: 'Last day, YYYY-MM-DD (block-register only).' },
                    treatmentGroupId: {
                        type: 'string',
                        description: 'A treatmentGroupId from list_journal_entries. Never invent one.',
                    },
                },
                required: ['document'],
                additionalProperties: false,
            },
        },
        module: 'JOURNAL',
        args: OfferDiaryDocumentArgs,
        offersDocument: true,
        run: async (ctx, args) => {
            const documents = await buildDiaryOffers(ctx, OfferDiaryDocumentArgs.parse(args));
            return { offered: documents.map((offer) => offer.label), documents };
        },
    },
    offer_file: {
        // It is for the person at the app: a key has nobody to tap.
        keyScopes: 'person',
        farmData: true,
        def: {
            name: 'offer_file',
            description:
                'OFFER a file of the farm for download, other than the ДНЕВНИК (`offer_diary_document`). Makes and writes NOTHING: '
                + 'the app shows a button and the file is made when the person taps it. '
                + 'seu_pack = the field boundaries for СЕУ (ДФЗ); gps_pack = the same for a tractor\'s GPS terminal: the whole farm, or '
                + 'one block with locationId from list_blocks. rent_statement = the PDF statement of the rent owed to the land owners for a '
                + 'year; rent_table = the same as a table for Excel. lease_report = a PDF of the land contracts. year_on_farm = '
                + '«Годината на стопанството», a PDF of the last season. saved_document = a file kept in «Документи», found by '
                + 'words of its name. For the archive of the person\'s own account or of the whole farm use open_screen. '
                + 'Say in one sentence what is ready; never describe what is in it.',
            parameters: {
                type: 'object',
                properties: {
                    file: { type: 'string', enum: [...OFFERED_FILES] },
                    locationId: { type: 'string', description: 'A block id from list_blocks (seu_pack, gps_pack). Never invent one.' },
                    year: { type: 'integer', description: 'The year of the rent. Omit for this year.' },
                    name: { type: 'string', description: 'Words of the document\'s name, as the person said them (saved_document).' },
                },
                required: ['file'],
                additionalProperties: false,
            },
        },
        args: OfferFileArgs,
        offersDocument: true,
        offersFiles: true,
        run: async (ctx, args) => {
            const { offers, said } = await buildFileOffers(ctx, OfferFileArgs.parse(args));
            return { offered: said, documents: offers };
        },
    },
    open_screen: {
        // It acts in the person's own app; a key has no screen to open.
        keyScopes: 'person',
        // The screens are the app's own. The records behind them are read only
        // with the second switch on: `openScreen` takes it as an argument.
        farmData: false,
        def: openScreenDef(ASSISTANT_SCREENS),
        args: OpenScreenArgs,
        opensScreen: true,
        run: async (ctx, args, access) =>
            openScreen(ctx, OpenScreenArgs.parse(args), { farmData: access.farmData, opens: access.opens }),
    },
};

/** A machine operator's whole list (agrent-ios#915). Never mixed with the one above. */
export const OPERATOR_TOOLS: Readonly<Record<string, AssistantTool>> = operatorTools({
    analyze_block_risk: ASSISTANT_TOOLS.analyze_block_risk!,
    parcel_risk_trend: ASSISTANT_TOOLS.parcel_risk_trend!,
});

/**
 * The tools that exist for this request. Read off the role in the request, so
 * a machine operator gets theirs whatever the caller passed.
 */
function toolsOf(ctx: RequestContext): Readonly<Record<string, AssistantTool>> {
    return isConfinedOperator(ctx) ? OPERATOR_TOOLS : ASSISTANT_TOOLS;
}

/** Refuses an API key a tool its scopes do not cover. See `keyScopes`. */
function assertKeyMayUseTool(ctx: RequestContext, keyScopes: AssistantTool['keyScopes']): void {
    if (!ctx.apiKeyId) return;
    if (keyScopes === 'person') {
        throw forbidden('This is for a signed-in person, which an API key is not.');
    }
    for (const family of keyScopes) enforceApiKeyScope(ctx, family, 'read');
}

/** Any download an answer can carry. */
export const DocumentOfferSchema = z.union([DiaryDocumentOfferSchema, FileOfferSchema]);
export type DocumentOffer = DiaryDocumentOffer | FileOffer;

/** What this request may use: the person's consent, and what their app can open. */
export interface ToolAccess {
    /** The second AI switch: farm records and past conversations (`assertAiConsent`'s grant). */
    readonly farmData: boolean;
    /**
     * The proposal kinds the calling app has a form for (`openableProposals`).
     * Absent ⇒ the kinds that shipped before apps said so, never all of them:
     * a caller that forgets it must not offer a form nobody can open.
     */
    readonly proposals?: readonly ProposalKind[];
    /** The records the app can open for a correction (`openableChanges`). Absent ⇒ none. */
    readonly changes?: readonly ChangeSubject[];
    /** The messages the app can open filled (`openableMessages`). Absent ⇒ none. */
    readonly messages?: readonly MessageTarget[];
    /** The web forms the app can open filled (`openablePageForms`). Absent ⇒ none. */
    readonly pageForms?: readonly PageFormName[];
    /** The record open on the person's screen (`openRecordOf`), for a tool told `onScreen`. */
    readonly openRecord?: OpenRecord;
    /** Whether the app shows every prepared form of an answer (`opensSeveralForms`). */
    readonly severalForms?: boolean;
    /** Whether the app offers any file, and several of them (`offersFiles`). */
    readonly files?: boolean;
    /** Whether the app shows the answers to choose from as buttons (`showsReplies`). */
    readonly replies?: boolean;
    /**
     * The screens to offer (`screensToName`), when the calling app said it can
     * open them. Absent ⇒ `open_screen` is not offered at all.
     */
    readonly screens?: readonly AssistantScreen[];
    /** Which of them this app can open (`screenClient`). The rest are answered with where they are. */
    readonly opens?: ScreenClient;
}

/** Whether a tool prepares a form, so a turn may call it more often than a read (#3890). */
export function preparesForm(name: string): boolean {
    return Object.hasOwn(ASSISTANT_TOOLS, name) && ASSISTANT_TOOLS[name]?.proposes !== undefined;
}

/** The forms of a page-form tool that this app opens. */
function pageFormsOffered(tool: AssistantTool, access: ToolAccess): readonly PageFormName[] {
    return formsOf(tool.def.name as PageFormTool, access.pageForms ?? []);
}

/** Whether a tool exists at all for this request. */
function isOffered(tool: AssistantTool, access: ToolAccess): boolean {
    if (tool.farmData && !access.farmData) return false;
    if (tool.opensScreen) return (access.screens?.length ?? 0) > 0;
    if (tool.offersFiles) return access.files === true;
    if (tool.proposes === 'change') return (access.changes?.length ?? 0) > 0;
    if (tool.proposes === 'message') return (access.messages?.length ?? 0) > 0;
    if (tool.proposes === 'page_form') return pageFormsOffered(tool, access).length > 0;
    return !tool.proposes || (access.proposals ?? KINDS_BEFORE_THE_HEADER).includes(tool.proposes);
}

/**
 * The definitions handed to the model. Without the second AI switch, only the
 * tools that read nothing of the farm's, and never one preparing a form the
 * app cannot open — so the model is never even told the others exist.
 */
export function toolDefs(access: ToolAccess): AiToolDef[] {
    return Object.values(ASSISTANT_TOOLS)
        .filter((t) => isOffered(t, access))
        .map((t) => {
            if (t.opensScreen) return openScreenDef(access.screens ?? []);
            if (t.proposes === 'change') return proposeChangeDef(access.changes ?? []);
            if (t.proposes === 'message') return proposeMessageDef(access.messages ?? []);
            if (t.proposes === 'page_form') {
                return pageFormDef(t.def.name as PageFormTool, pageFormsOffered(t, access));
            }
            return access.farmData ? t.def : (t.basicDef ?? t.def);
        });
}

/** The definitions for the person who asks: `toolDefs`, or a machine operator's own list. */
export function toolDefsFor(ctx: RequestContext, access: ToolAccess): AiToolDef[] {
    if (!isConfinedOperator(ctx)) return toolDefs(access);
    return Object.values(OPERATOR_TOOLS)
        .filter((tool) => isOffered(tool, access))
        .map((tool) => tool.def);
}

/**
 * Execute one tool call.
 *
 * Never throws. A hallucinated tool name, malformed arguments or a refusal
 * from the usecase's own policy all come back as `ok: false` with a short
 * reason the model can act on — because the alternative is a thrown error
 * ending a stream that has already sent a 200, and the model cannot learn
 * from a dead socket.
 */
/** What a basic tool reports when it fails without the second switch. */
export const BASIC_TOOL_FAILED = 'This tool could not answer.';

export async function runTool(
    ctx: RequestContext,
    name: string,
    rawArgs: string,
    access: ToolAccess,
): Promise<ToolOutcome> {
    const tools = toolsOf(ctx);
    // `hasOwn`: «constructor» is a name every object answers to.
    const tool = Object.hasOwn(tools, name) ? tools[name] : undefined;
    // A tool the model asked for without being offered it (a hallucinated
    // name, or a replayed call) answers exactly like a tool that does not
    // exist: nothing runs, nothing of the farm's is read.
    if (!tool || !isOffered(tool, access)) {
        return { ok: false, content: `No such tool: ${name}`, truncated: false, links: [], proposal: null };
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(rawArgs === '' ? '{}' : rawArgs);
    } catch {
        return { ok: false, content: 'Arguments were not valid JSON.', truncated: false, links: [], proposal: null };
    }
    const check = tool.args.safeParse(parsed);
    if (!check.success) {
        return {
            ok: false,
            content: `Arguments rejected: ${check.error.issues[0]?.message ?? 'invalid'}`,
            truncated: false,
            links: [],
            proposal: null,
        };
    }
    try {
        // The READ policy, for EVERY tool and before anything else.
        //
        // Most tools inherit it from their usecase — `listLogEntriesPaginated`,
        // `listCostEntries`, `listActiveListings`, `listLocationsPaginated` and
        // `analyzeParcelRisk` all open with `assertCanRead(ctx)`. Two do NOT:
        // `getPriceTrends` takes no `RequestContext`, so it can assert nothing,
        // and a propose tool reads no data at all.
        //
        // Asserted centrally rather than in the one run body that needs it,
        // because "the tool whose usecase cannot assert must remember to" is a
        // rule with one instance today and no enforcement. For the tools whose
        // usecase also asserts, this is defence in depth and costs a read of
        // `ctx.permissions`.
        assertCanRead(ctx);
        // The API-key half of the same question. `getTenantCtx` checked the
        // key's scope for the PATH, which here is only ever `assistant`.
        assertKeyMayUseTool(ctx, tool.keyScopes);
        // The module gate, BEFORE the usecase — #2629. The gate for every
        // surface these tools read lives in the ROUTE, not the usecase
        // (measured: 52 route files call it, 2 usecases do), so a tool
        // calling the usecase directly read data for a tenant whose module
        // is switched off — or whose PLAN does not include it, since
        // `assertModuleEnabled` checks `planAllowsModule` first and reports
        // `reason: 'plan'` separately for exactly that case.
        //
        // Inside the `try` deliberately: a MODULE_DISABLED refusal must reach
        // the model as a FAILED TOOL, so it can say it cannot see that data,
        // rather than killing a stream that has already sent a 200.
        if (tool.module) await assertModuleEnabled(ctx, tool.module);
        // Before it looks for what is missing: somebody who may only look
        // would be asked for a dose, and refused when they save (#3945). A
        // message is a person's own; the ones that need the right ask for it.
        // A machine operator changes no record and may write on their own task,
        // which is the only thing their list prepares. Not where a custom role
        // makes them a reader: the comment itself is refused to those.
        const mayNotSave = tool.proposes !== undefined && tool.proposes !== 'message' && !ctx.permissions.canWrite
            && !(isConfinedOperator(ctx) && ctx.role !== 'READER');
        const noForm = tool.proposes === 'task' && isWithheld(ctx, 'tasks.create');
        const refused = mayNotSave ? MAY_ONLY_LOOK : noForm ? NO_FORM_FOR_THEM : null;
        const result = refused !== null ? { prepared: false, note: refused } : await tool.run(ctx, check.data, access);
        // A propose tool's validated draft, lifted onto the outcome so the
        // loop can attach it to the answer. Re-validated rather than trusted
        // from `result`: one source of truth for what a draft may contain.
        // Lifted from the RESULT's draft, not the args (#3162): a treatment
        // draft carries parcels the server resolved, which the model never
        // sent. Only a result that says `prepared: true` proposes anything —
        // an incomplete one is a question for the model, not a form.
        const prepared = result as { prepared?: unknown; draft?: unknown } | null;
        const proposal = tool.proposes && prepared?.prepared === true
            ? (proposeDraft(tool.proposes, prepared.draft).proposal ?? null)
            : null;
        // The download offer, re-validated against the event's own schema
        // rather than trusted from `result` — one definition of what an offer
        // may carry, as for drafts.
        const documents = tool.offersDocument
            ? z.array(DocumentOfferSchema).parse((result as { documents?: unknown }).documents)
            : [];
        // The same for a screen: only a target of the event's own shape leaves.
        const opened = tool.opensScreen ? (result as OpenScreenResult) : null;
        const open = opened?.open ? ScreenTargetSchema.parse(opened.open) : undefined;
        const choices = opened?.choices?.map((choice) => ScreenTargetSchema.parse(choice));
        const offered = tool.proposes ? (result as { offer?: { answers?: readonly string[] } } | null)?.offer?.answers ?? [] : undefined;
        const extras = {
            ...(offered ? { replies: offered } : {}),
            ...(documents.length > 0 ? { documents } : {}),
            ...(open ? { open } : {}),
            ...(choices && choices.length > 0 ? { choices } : {}),
            ...(tool.strangersText ? { strangersText: true } : {}),
        };
        // Built from the ROWS, before serialising — so truncation below cannot
        // silently drop the links for records the model was still shown.
        const links = tool.link
            ? linksFromRows(tool.link, result)
            : tool.pageLinks
                ? linksFromPages(result)
                : [];
        /*
         * The PROMOTIONS block, joined to its disclosure here and nowhere else
         * (#2665). Built from the ROWS, before serialising, for `links`'
         * reason: truncation below must not be able to drop a block for a
         * promotion the model was still shown.
         *
         * ## The join is a SECOND fail-closed step, not a formality
         *
         * `listPromotionsForAssistant` already excludes a ПРЗ whose Art 66
         * wording is unconfigured, in its `where`. This join drops any row
         * whose disclosure is ABSENT — and `promotionDisclosures` documents
         * that it "returns FEWER rows than asked for", with the instruction
         * that a missing id means "do not show this promotion", never "show it
         * without the disclosure".
         *
         * Both steps are needed because they fail for different reasons: the
         * `where` protects against the wording being unset at all, this join
         * against a row whose disclosure cannot be resolved for any other
         * reason. An advert reaching a farmer with no disclosure beside it is
         * the one outcome neither step may permit, so neither is trusted to be
         * the only one.
         */
        const promotions = tool.buildsPromotionBlock
            ? await promotionBlockFromRows(result)
            : undefined;
        // Computed from the RESULT OBJECT, before serialising. Re-reading it
        // out of `content` would be the `a-detector-reads-the-serialised-form`
        // problem, and would additionally have to survive truncation.
        const partial = tool.isPartial?.(result) === true;
        // A page link's PATH is for the app, not the reader (owner's
        // screenshot, 2026-11-20: the answer read «Разходи (/grain/costs)»).
        // `links` above was built from the full result; the model's copy
        // drops each row's `route`, so there is no path for it to repeat.
        const forModel = opened
            ? openScreenForModel(opened)
            : tool.pageLinks
              ? withoutRoutes(result)
              : tool.offersDocument
                ? { offered: (result as { offered?: unknown }).offered }
                : result;
        const full = JSON.stringify(forModel);
        if (full.length <= TOOL_RESULT_MAX_CHARS) {
            return {
                ok: true,
                content: full,
                truncated: false,
                links,
                proposal,
                partial,
                ...extras,
                ...(promotions && promotions.length > 0 ? { promotions } : {}),
            };
        }
        // Truncated rather than dropped: a partial list is useful and the
        // `truncated` flag is what makes the answer's incompleteness
        // reportable as `ASSISTANT_TRUNCATED_RESULT` instead of silent.
        return {
            ok: true,
            content: full.slice(0, TOOL_RESULT_MAX_CHARS),
            truncated: true,
            partial,
            links,
            proposal,
            ...extras,
            ...(promotions && promotions.length > 0 ? { promotions } : {}),
        };
    } catch (err) {
        // Includes the usecase's own policy refusal. Reported to the model as
        // a failed tool rather than raised, so it can say it cannot see that
        // data instead of the turn dying.
        //
        // Without the second switch the model gets ONE fixed sentence: an
        // error message can name this farm's configuration (a module switched
        // off, a plan), which is farm data the person has not allowed.
        return {
            ok: false,
            content: !access.farmData
                ? BASIC_TOOL_FAILED
                : err instanceof Error
                  ? err.message.slice(0, 200)
                  : 'Tool failed.',
            truncated: false,
            links: [],
            proposal: null,
        };
    }
}
