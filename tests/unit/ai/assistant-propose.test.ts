/**
 * The assistant PREPARES a draft; it never writes — #2578 phase 2, reshaped
 * by #2632.
 *
 * The refusals are the subject. A draft is offered to a person as a prefilled
 * form, so one the real route would refuse wastes their tap and their trust —
 * and an id the model invented would prefill a reference nobody chose.
 *
 * What changed at #2632: the kind was `journal-entry`, checked against the
 * whole of `CreateLogEntrySchema`. No MOUNTED create form posts that body on
 * either client, and a treatment draft cannot satisfy the production schema
 * anyway — `parcelIds`, `doseValue` and `doseUnitId` are all required and all
 * three are the person's to supply. So the draft schema is now a `.pick()` of
 * the human-readable fields, made `.partial()`, derived from the production
 * schema.
 */
import {
    ACTIVITY_KIND_VALUES,
    MESSAGE_TARGETS,
    type MessageTarget,
    PROPOSAL_KINDS,
    PROPOSAL_SCHEMAS,
    DRAFT_PATH_STAND_INS,
    DRAFT_STAND_INS,
    missingCostItems,
    emptyTreatmentItems,
    missingTreatmentItems,
    ProposeTreatmentToolArgs,
    proposeDraft,
    TREATMENT_KIND_VALUES,
} from '@/app-layer/ai/assistant/propose';
import {
    CreateChannelPostSchema,
    AddTaskCommentSchema,
    CreateFarmTaskSchema,
    RecordDiaryTreatmentSchema,
    RecordFarmActivitySchema,
    SendDirectMessageSchema,
    SetTaskStatusSchema,
} from '@/lib/schemas';
import { SendExchangeMessageSchema } from '@/app-layer/schemas/exchange-messaging.schemas';
import { CreateInquirySchema, CreateListingSchema } from '@/app-layer/schemas/exchange.schemas';
import { CreateCostEntrySchema } from '@/app-layer/schemas/grain.schemas';
import { CreateInsuranceLeadSchema } from '@/app-layer/schemas/insurance.schemas';
import { ReceiveDeliverySchema } from '@/app-layer/schemas/inventory.schemas';
import {
    AddParcelCommentSchema,
    CreateCropSeasonSchema,
    CreateWeedObservationSchema,
} from '@/app-layer/schemas/parcel-history.schemas';
import { CreatePromotionLeadSchema } from '@/app-layer/schemas/promotions.schemas';
import { PROPOSAL_KIND_ROUTE } from '../../helpers/proposal-kind-routes';

describe('proposeDraft — treatment (#2632)', () => {
    it('prepares a partial draft with no id anywhere in it', () => {
        const out = proposeDraft('treatment', {
            kind: 'SPRAY',
            occurredOn: '2026-10-28',
            productName: 'Карате Зеон',
            doseValue: 0.15,
            targetNote: 'житна пиявица',
            phenophase: 'BBCH 31',
        });
        expect(out.ok).toBe(true);
        expect(out.proposal?.kind).toBe('treatment');
        expect(out.proposal?.draft).toMatchObject({
            kind: 'SPRAY',
            productName: 'Карате Зеон',
            doseValue: 0.15,
        });
        // The product travels as a NAME. Nothing resembling a record
        // reference — the person picks parcels and the unit in the form.
        expect(JSON.stringify(out.proposal?.draft)).not.toMatch(/Id"|Ids"/);
        expect(out.message).toMatch(/nothing has been saved/i);
    });

    it('REFUSES an id or a parcel list, rather than stripping it silently', () => {
        // A silent strip hands somebody a form missing the thing they asked
        // for, with nothing saying so.
        for (const extra of [
            { parcelIds: ['p1'] },
            { parcels: [{ parcelId: 'p1', treatedAreaHa: 1 }] },
            { productItemId: 'it-1' },
            { fertilizerItemId: 'it-2' },
            { doseUnitId: 'u-1' },
            { newProductCategory: 'PESTICIDE' },
        ]) {
            const out = proposeDraft('treatment', { kind: 'SPRAY', ...extra });
            expect({ extra: Object.keys(extra)[0], ok: out.ok }).toEqual({
                extra: Object.keys(extra)[0],
                ok: false,
            });
            expect(out.proposal).toBeNull();
        }
    });

    it('inherits the PRODUCTION types, not a hand-written copy', () => {
        // `quarantinePeriodDays` is an integer 0-365 on the real body. A client
        // expecting free text here would be wrong, which is exactly why the
        // schema is picked from production rather than retyped.
        expect(proposeDraft('treatment', { quarantinePeriodDays: 14 }).ok).toBe(true);
        expect(proposeDraft('treatment', { quarantinePeriodDays: 'две седмици' }).ok).toBe(false);
        expect(proposeDraft('treatment', { quarantinePeriodDays: 400 }).ok).toBe(false);
        // `occurredOn` carries the production YYYY-MM-DD regex.
        expect(proposeDraft('treatment', { occurredOn: '2026-10-28' }).ok).toBe(true);
        expect(proposeDraft('treatment', { occurredOn: '28.10.2026' }).ok).toBe(false);
        // And the kind enum cannot drift from the route's.
        expect(proposeDraft('treatment', { kind: 'SPRAY' }).ok).toBe(true);
        expect(proposeDraft('treatment', { kind: 'PRUNE' }).ok).toBe(false);
    });

    it('refuses an EMPTY draft — a blank form is not a prepared one', () => {
        // Every field is optional so the model may send what it knows, which
        // makes `{}` parse. A proposal carrying nothing would open a blank
        // form while claiming the assistant had prepared something.
        expect(proposeDraft('treatment', {}).ok).toBe(false);
        expect(proposeDraft('treatment', {}).message).toMatch(/empty/i);
    });
});

describe('proposeDraft — activity (#2632)', () => {
    it('prepares a draft and refuses parcels', () => {
        const out = proposeDraft('activity', {
            kind: 'HARVEST',
            occurredOn: '2026-07-15',
            harvestKg: 48_000,
        });
        expect(out.ok).toBe(true);
        expect(out.proposal?.kind).toBe('activity');
        expect(proposeDraft('activity', { kind: 'HARVEST', parcelIds: ['p1'] }).ok).toBe(false);
    });

    it('re-applies the cross-field rule the shape-pick DROPPED', () => {
        // Reading `.shape` lifts the fields and loses the schema's
        // `.superRefine`. Losing most of it is the point — it also enforces
        // `parcelIds`, which the person supplies — but one rule is about two
        // DRAFT fields: the real body refuses `harvestKg` on anything but a
        // HARVEST. Without re-applying it, a draft would open a form the
        // route then rejects.
        expect(proposeDraft('activity', { kind: 'HARVEST', harvestKg: 1000 }).ok).toBe(true);
        expect(proposeDraft('activity', { kind: 'PRUNE', harvestKg: 1000 }).ok).toBe(false);
        // Only when BOTH are present — the draft is partial by design, so a
        // harvest weight with no kind yet is still a usable prefill.
        expect(proposeDraft('activity', { harvestKg: 1000 }).ok).toBe(true);
        expect(proposeDraft('activity', { kind: 'PRUNE' }).ok).toBe(true);
    });

    it('does NOT draft a title — the server composes it', () => {
        // Both routes compose the title ("Defaults to the activity name and
        // the block, as the treatments route does"), neither client has a
        // title field, and `TreatmentEntryModal` says the same at its
        // optimistic row. A drafted title is a field no form consumes, and a
        // client that forwarded it would override a consistent scheme with a
        // model's prose. Raised by agrent-ios asking where to show it.
        expect(proposeDraft('treatment', { title: 'Пръскане' }).ok).toBe(false);
        expect(proposeDraft('activity', { title: 'Коситба' }).ok).toBe(false);
    });

    it('SOWING is not an activity — it is a SEED treatment', () => {
        // The treatment schema says why: сеитба applies a seed product at a
        // rate, so it belongs on the treatments route and its row is excluded
        // from both БАБХ tables. A client listing sowing as an activity kind
        // (agrent-ios did, and corrected it) would build the wrong prefill.
        expect([...ACTIVITY_KIND_VALUES]).not.toContain('SEED');
        expect([...ACTIVITY_KIND_VALUES]).not.toContain('SOW');
        expect([...TREATMENT_KIND_VALUES]).toContain('SEED');
        expect(proposeDraft('activity', { kind: 'SEED' }).ok).toBe(false);
        expect(proposeDraft('treatment', { kind: 'SEED' }).ok).toBe(true);
    });
});

/** The fields of an object schema, for comparing a draft with its body. */
const shapeOf = (schema: unknown) => (schema as { shape: Record<string, unknown> }).shape;

describe('the proposal registry', () => {
    it('the kind set is closed and every kind has a schema', () => {
        expect([...PROPOSAL_KINDS]).toEqual([
            'treatment', 'activity', 'cost', 'stock_receipt', 'task', 'field_note', 'weeds', 'crop_season', 'task_close',
            'task_comment', 'change', 'listing', 'insurance', 'offer_request', 'message', 'page_form',
        ]);
        for (const kind of PROPOSAL_KINDS) {
            expect(PROPOSAL_SCHEMAS[kind]).toBeDefined();
        }
    });

    it('every draft field exists on its PRODUCTION schema', () => {
        // The coupling that makes `.pick()` worth it: a field renamed on the
        // real body breaks this, rather than producing a draft the form
        // silently ignores. Derived from the schemas themselves, so it cannot
        // go stale against a hand-written list.
        const pairs: Array<[string, Record<string, unknown>, Record<string, unknown>]> = [
            [
                'treatment',
                (PROPOSAL_SCHEMAS.treatment as unknown as { shape: Record<string, unknown> }).shape,
                RecordDiaryTreatmentSchema.shape as unknown as Record<string, unknown>,
            ],
            [
                'activity',
                (PROPOSAL_SCHEMAS.activity as unknown as { shape: Record<string, unknown> }).shape,
                RecordFarmActivitySchema.shape as unknown as Record<string, unknown>,
            ],
            [
                'cost',
                (PROPOSAL_SCHEMAS.cost as unknown as { shape: Record<string, unknown> }).shape,
                CreateCostEntrySchema.shape as unknown as Record<string, unknown>,
            ],
            [
                'stock_receipt',
                (PROPOSAL_SCHEMAS.stock_receipt as unknown as { shape: Record<string, unknown> }).shape,
                ReceiveDeliverySchema.shape as unknown as Record<string, unknown>,
            ],
            ['task', shapeOf(PROPOSAL_SCHEMAS.task), shapeOf(CreateFarmTaskSchema)],
            ['field_note', shapeOf(PROPOSAL_SCHEMAS.field_note), shapeOf(AddParcelCommentSchema)],
            ['weeds', shapeOf(PROPOSAL_SCHEMAS.weeds), shapeOf(CreateWeedObservationSchema)],
            ['crop_season', shapeOf(PROPOSAL_SCHEMAS.crop_season), shapeOf(CreateCropSeasonSchema)],
            ['task_close', shapeOf(PROPOSAL_SCHEMAS.task_close), shapeOf(SetTaskStatusSchema)],
            ['task_comment', shapeOf(PROPOSAL_SCHEMAS.task_comment), shapeOf(AddTaskCommentSchema)],
            ['listing', shapeOf(PROPOSAL_SCHEMAS.listing), shapeOf(CreateListingSchema)],
            ['insurance', shapeOf(PROPOSAL_SCHEMAS.insurance), shapeOf(CreateInsuranceLeadSchema)],
            ['offer_request', shapeOf(PROPOSAL_SCHEMAS.offer_request), shapeOf(CreatePromotionLeadSchema)],
        ];
        // Every kind is compared: one missing from the list would pass unread.
        // `change` is no body of its own: `assistant-changes` holds each of
        // its fields against the body that record is saved with. `message` is
        // one text for four composers, each with its own body: held below.
        expect([...pairs.map(([kind]) => kind), 'change', 'message', 'page_form'].sort()).toEqual([...PROPOSAL_KINDS].sort());
        for (const [kind, draftShape, prodShape] of pairs) {
            const draftKeys = Object.keys(draftShape);
            expect(draftKeys.length).toBeGreaterThan(0);
            // A server-resolved stand-in counts when the field it stands in
            // for is on the production body (#3162).
            // One in the route's path is on no body: its segment has to exist.
            const inPath = (k: string) =>
                DRAFT_PATH_STAND_INS[k] !== undefined
                // …or on the body itself: the insurer's request names its parcel there.
                && (PROPOSAL_KIND_ROUTE[kind]?.includes(`[${DRAFT_PATH_STAND_INS[k]}]`) || DRAFT_PATH_STAND_INS[k]! in prodShape);
            const strays = draftKeys.filter(
                (k) => !(k in prodShape) && !(DRAFT_STAND_INS[k] && DRAFT_STAND_INS[k] in prodShape) && !inPath(k),
            );
            expect({ kind, strays }).toEqual({ kind, strays: [] });
            console.log(`[proposal-kinds] ${kind}: ${draftKeys.length} draft field(s) — ${draftKeys.join(', ')}`);
        }
    });

    it('a message fits the composer it opens, whichever of the four', () => {
        const LIMITS: Record<MessageTarget, (text: string) => boolean> = {
            listing: (message) => CreateInquirySchema.safeParse({ listingId: 'x', message }).success,
            thread: (body) => SendExchangeMessageSchema.safeParse({ body }).success,
            conversation: (body) => SendDirectMessageSchema.safeParse({ body }).success,
            channel: (body) => CreateChannelPostSchema.safeParse({ body }).success,
        };
        const draft = (text: string, target: MessageTarget) =>
            proposeDraft('message', { target, text, recipient: { id: 'x', said: 'Елена' } });
        for (const target of MESSAGE_TARGETS) {
            const longest = 'я'.repeat(2000);
            expect(draft(longest, target).ok).toBe(true);
            expect({ target, fits: LIMITS[target](longest) }).toEqual({ target, fits: true });
            expect(draft(`${longest}я`, target).ok).toBe(false);
        }
    });

    it('never throws, whatever it is handed', () => {
        // The model supplies these. A throw would end a stream that has
        // already sent a 200.
        for (const junk of [null, undefined, 'x', 42, [], { kind: 1 }]) {
            for (const kind of PROPOSAL_KINDS) {
                expect(() => proposeDraft(kind, junk)).not.toThrow();
                expect(proposeDraft(kind, junk).ok).toBe(false);
            }
        }
    });
});

describe('a complete treatment, and what is still missing (#3162)', () => {
    const complete = {
        kind: 'SPRAY' as const,
        occurredOn: '2026-11-16',
        productName: 'Децис',
        doseValue: 0.05,
        doseUnitLabel: 'л/дка',
        targetNote: 'листни въшки',
        chosenParcels: [{ id: 'p1', label: 'Север · Парцел 1', crop: 'Wheat' }],
    };

    it('a complete spray lacks nothing', () => {
        expect(missingTreatmentItems(complete)).toEqual([]);
    });

    it('each register item, removed, is named as missing', () => {
        for (const key of ['occurredOn', 'productName', 'doseValue', 'doseUnitLabel', 'chosenParcels', 'kind'] as const) {
            const { [key]: _gone, ...rest } = complete;
            expect({ key, missing: missingTreatmentItems(rest).length }).toEqual({ key, missing: 1 });
        }
    });

    it('a spray without its pest opens the form, and says so (owner, 2026-12-26)', () => {
        const { targetNote: _t, ...rest } = complete;
        expect(missingTreatmentItems(rest)).toEqual([]);
        expect(emptyTreatmentItems(rest)).toEqual(['target (the pest, disease or weed)']);
        expect(emptyTreatmentItems(complete)).toEqual([]);
        expect(emptyTreatmentItems({ ...rest, kind: 'FERTILIZE' })).toEqual([]);
    });

    it('a fertiliser needs its fertiliser name and no target', () => {
        const { productName: _p, targetNote: _t, ...rest } = complete;
        expect(missingTreatmentItems({ ...rest, kind: 'FERTILIZE' })).toEqual(['fertiliser name']);
        expect(missingTreatmentItems({ ...rest, kind: 'FERTILIZE', fertilizerName: 'Амониев нитрат' })).toEqual([]);
    });

    it('the stand-ins are accepted on a draft, never from the model', () => {
        expect(proposeDraft('treatment', complete).ok).toBe(true);
        expect(ProposeTreatmentToolArgs.safeParse({ chosenParcels: complete.chosenParcels }).success).toBe(false);
        expect(ProposeTreatmentToolArgs.safeParse({ parcelIds: ['p1'] }).success).toBe(false);
        expect(ProposeTreatmentToolArgs.safeParse({ blockName: 'Север', doseUnit: 'л/дка' }).success).toBe(true);
    });
});

describe('an expense (owner, 2026-11-20: «the assistant should also be able to add expenses»)', () => {
    it('a draft with what and how much proposes the cost kind, crop words resolved', () => {
        const out = proposeDraft('cost', {
            category: 'FUEL',
            amount: 300,
            incurredOn: '2026-11-20',
            supplier: 'Петрол',
            commodityCanonical: 'пшеница',
        });
        expect(out.ok).toBe(true);
        expect(out.proposal?.kind).toBe('cost');
        // The production transform resolved the farmer's word.
        expect(out.proposal?.draft.commodityCanonical).toBe('wheat');
    });

    it('refuses an id, a currency and a word that is not a crop', () => {
        // `.strict()`: a model reaching for an id is refused, not stripped.
        expect(proposeDraft('cost', { category: 'FUEL', amount: 1, invoiceFileId: 'x' }).ok).toBe(false);
        expect(proposeDraft('cost', { category: 'FUEL', amount: 1, currency: 'EUR' }).ok).toBe(false);
        expect(proposeDraft('cost', { category: 'FUEL', amount: 1, commodityCanonical: 'трактор' }).ok).toBe(false);
        // And a category the enum does not hold.
        expect(proposeDraft('cost', { category: 'LUNCH', amount: 1 }).ok).toBe(false);
        // A non-positive amount, as the route would refuse it.
        expect(proposeDraft('cost', { category: 'FUEL', amount: 0 }).ok).toBe(false);
    });

    it('lists what is still missing, so the model asks instead of opening a half form', () => {
        expect(missingCostItems({})).toEqual(['category (what the expense was for)', 'amount']);
        expect(missingCostItems({ category: 'FUEL' })).toEqual(['amount']);
        expect(missingCostItems({ category: 'FUEL', amount: 300 })).toEqual([]);
    });
});
