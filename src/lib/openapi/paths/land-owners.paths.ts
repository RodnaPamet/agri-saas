/**
 * The «Аренда» owners and heirs register (#3636).
 */
import { z } from '@/lib/openapi/zod';
import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { codedErrorResponses, op, CSV_IN_BULGARIAN, EXPORT_SWITCH_NOTE } from './helpers';
import {
    LandOwnerHeirsSchema,
    LandOwnerMergeSchema,
    LandOwnerSchema,
    LandOwnerSharesSchema,
} from '@/app-layer/schemas/land-owner.schemas';
import {
    LandPropertySchema,
    LandPropertyUpdateSchema,
    LeasePropertiesSchema,
} from '@/app-layer/schemas/land-property.schemas';
import { ART70_CHANGE_KINDS, ART70_CHOICES } from '@/lib/arenda/art70';
import { Art70DocumentSchema, Art70FilingSchema, RentPayoutSchema, RentPriceSchema } from '@/app-layer/schemas/land-rent.schemas';

const TenantParams = z.object({
    tenantSlug: z.string().openapi({ param: { name: 'tenantSlug', in: 'path' }, example: 'acme' }),
});
const OwnerParams = TenantParams.extend({
    ownerId: z.string().openapi({ param: { name: 'ownerId', in: 'path' } }),
});
const PropertyParams = TenantParams.extend({
    propertyId: z.string().openapi({ param: { name: 'propertyId', in: 'path' } }),
});
const LeaseParams = TenantParams.extend({
    leaseId: z.string().openapi({ param: { name: 'leaseId', in: 'path' } }),
});

const Owner = z
    .object({
        id: z.string(),
        fullName: z.string(),
        address: z.string().nullable(),
        phone: z.string().nullable(),
        notes: z.string().nullable(),
        deceasedAt: z.string().datetime().nullable(),
        possibleDuplicateOf: z.array(z.string()).openapi({
            description: 'Other people on the register with the same name, for the farmer to compare. No ЕГН is stored, so a namesake is flagged, never refused.',
        }),
        shares: z.array(z.object({
            propertyId: z.string(),
            cadastralId: z.string(),
            locality: z.string().nullable(),
            numerator: z.number().int(),
            denominator: z.number().int(),
        })),
        heirs: z.array(z.object({ heirId: z.string(), numerator: z.number().int(), denominator: z.number().int() })),
        heirOf: z.array(z.object({ deceasedId: z.string(), numerator: z.number().int(), denominator: z.number().int() })),
    })
    .openapi('LandOwner');

const Art70DataSchema = z
    .object({
        farmingYear: z.number().int(),
        applicant: z.object({
            name: z.string().nullable(),
            eik: z.string().nullable().openapi({ description: 'Only a structurally valid ЕИК.' }),
            street: z.string().nullable(),
            settlement: z.string().nullable(),
            municipality: z.string().nullable(),
            oblast: z.string().nullable(),
            egnWithheld: z.boolean().openapi({ description: 'The farm\'s name or address had an ЕГН typed into it, so that field is null.' }),
        }),
        settlements: z.array(z.object({
            ekatte: z.string(),
            name: z.string().nullable(),
            landUsePending: z.boolean().openapi({ description: 'КАИС\'s file for this землище is being fetched. Read again in a minute for `landUse`.' }),
            properties: z.array(z.object({
                propertyId: z.string(),
                cadastralId: z.string(),
                areaDca: z.number().nullable(),
                landUse: z.string().nullable().openapi({ description: 'Начин на трайно ползване as КАИС names it, in Bulgarian; null when unknown or not farmland.', example: 'Нива' }),
                contracts: z.array(z.object({
                    leaseId: z.string(),
                    lessorName: z.string(),
                    kind: z.enum(['ARENDA', 'NAEM']),
                    number: z.string().nullable(),
                    startsOn: z.string().nullable().openapi({ example: '2026-10-01' }),
                    endsOn: z.string().nullable().openapi({ example: '2036-09-30' }),
                    registered: z.boolean().openapi({ description: 'The farmer\'s own mark: registered with the общинска служба. Only such contracts may be listed.' }),
                    entryNumber: z.string().nullable().openapi({ description: '№ of вписване in the property register.' }),
                    entryDate: z.string().nullable().openapi({ example: '2026-10-08' }),
                })),
                gaps: z.array(z.object({
                    reason: z.enum(['NO_AREA', 'NO_CONTRACT_NUMBER', 'NO_START', 'NO_END', 'PART_OF_YEAR', 'SEVERAL_CONTRACTS', 'NOT_REGISTERED', 'NO_ENTRY', 'NO_LAND_USE', 'PASTURE']),
                    lessorName: z.string().nullable(),
                })),
            })),
            filed: z.object({
                filingId: z.string(),
                filedOn: z.string().openapi({ example: '2027-07-12' }),
                choices: z.array(z.object({ propertyId: z.string(), choice: z.enum(ART70_CHOICES) })).openapi({
                    description: 'What was said then of the имоти still listed. An имот with none was added since.',
                }),
                changes: z.array(z.object({
                    cadastralId: z.string(),
                    kind: z.enum(ART70_CHANGE_KINDS),
                    was: z.string().nullable(),
                    now: z.string().nullable(),
                })).nullable().openapi({
                    description: 'What the application would say differently today. `was` and `now` are the area in decares, the land use, or the contract\'s number. Null when `truncated`, because it cannot be told.',
                }),
            }).nullable().openapi({ description: 'The last application marked as handed in. A землище with no имоти left is listed because of it.' }),
        })),
        contractsWithoutProperties: z.array(z.object({ leaseId: z.string(), lessorName: z.string(), parcelName: z.string() })).openapi({
            description: 'In force that year but listing no имот from the register, so they are on no application.',
        }),
        propertiesWithoutContract: z.array(z.string()).openapi({
            description: 'КИ numbers on the register with no contract in force that year, so they are on no application.',
        }),
        truncated: z.boolean(),
        leaseCap: z.number().int(),
    })
    .openapi('Art70Data');

const Person = z.object({ ownerId: z.string(), fullName: z.string() });
const PropertyOwners = z
    .object({
        propertyId: z.string(),
        holders: z.array(Person.extend({
            numerator: z.number().int(),
            denominator: z.number().int(),
            via: z.array(Person).openapi({ description: 'The deceased owners the share came through, nearest first.' }),
        })),
        total: z.object({ numerator: z.number().int(), denominator: z.number().int() }),
        unresolved: z.array(Person).openapi({ description: 'Deceased owners with no heirs recorded.' }),
    })
    .openapi('LandPropertyOwners');

// One shape, two registered names: extending a REGISTERED schema emits an
// `allOf` over a $ref, which the breaking-change gate cannot read through.
const PropertyShape = z
    .object({
        id: z.string(),
        cadastralId: z.string().openapi({ description: 'Dotted: ЕКАТТЕ.масив.имот.', example: '20688.13.2' }),
        areaDca: z.number().nullable(),
        locality: z.string().nullable(),
        landCategory: z.string().nullable(),
        parcelId: z.string().nullable().openapi({ description: 'The farm\'s field it lies in, when known.' }),
        shares: z.array(z.object({ ownerId: z.string(), numerator: z.number().int(), denominator: z.number().int() }))
            .openapi({ description: 'The deed shares on record — not read down the heirs; that is `…/owners`.' }),
        leaseIds: z.array(z.string()).openapi({ description: 'The lease contracts that list it.' }),
    });
const Property = PropertyShape.openapi('LandProperty');

const Part = z.object({ numerator: z.number().int(), denominator: z.number().int() });
const OwnerMergePreview = z
    .object({
        shares: z.array(z.object({
            propertyId: z.string(),
            cadastralId: z.string(),
            moving: Part,
            existing: Part.nullable().openapi({ description: 'The kept entry\'s own share of the same имот.' }),
            total: Part.openapi({ description: 'What the kept entry will have: the sum of the two.' }),
        })),
        heirs: z.number().int().openapi({ description: 'Heirs recorded for the entry that goes.' }),
        inherits: z.array(z.object({
            deceasedId: z.string(),
            fullName: z.string(),
            moving: Part,
            existing: Part.nullable().openapi({ description: 'The kept entry\'s own part of the same estate.' }),
            total: Part,
        })).openapi({ description: 'Estates the entry that goes is an heir to.' }),
        payouts: z.object({ count: z.number().int(), eur: z.number(), kg: z.number() }),
        namesDiffer: z.boolean(),
        idsUnlike: z.boolean().openapi({ description: 'One carries an ЕГН in its text and the other an ЕИК.' }),
        becomesDeceased: z.boolean().openapi({ description: 'Only one of the two has a date of death; the kept entry will have it.' }),
        filledDetails: z.array(z.enum(['address', 'phone', 'notes'])).openapi({
            description: 'Details the kept entry does not have and takes from the one that goes.',
        }),
        droppedDetails: z.array(z.enum(['address', 'phone', 'notes'])).openapi({
            description: 'Details the two say differently: the kept entry\'s stay.',
        }),
        planId: z.string().openapi({ description: 'Send it back with the merge, which is refused when the plan has changed.' }),
    })
    .openapi('LandOwnerMergePreview');

const MERGE_REFUSALS =
    'LAND_OWNER_MERGE_SELF, LAND_OWNER_MERGE_ID_DIFFERS, LAND_OWNER_MERGE_DEATH_DIFFERS, LAND_OWNER_MERGE_INHERITS, LAND_OWNER_MERGE_HEIRS_DIFFER, LAND_OWNER_MERGE_SHARE_TOO_FINE, LAND_SHARES_EXCEED_PROPERTY (`params.property`, `params.total`), LAND_HEIRS_EXCEED_ESTATE (`params.total`)';

const Ack = z.object({ id: z.string() });

const RentLine = z.object({
    leaseId: z.string(),
    propertyId: z.string(),
    cadastralId: z.string(),
    locality: z.string().nullable(),
    landCategory: z.string().nullable(),
    numerator: z.number().int(),
    denominator: z.number().int(),
    areaDca: z.number().openapi({ description: 'The person\'s part of the имот: its area × their share.' }),
    rate: z.number(),
    unit: z.enum(['€/дка', 'кг/дка']),
    rent: z.number(),
});

const OwnerRent = z
    .object({
        ownerId: z.string(),
        fullName: z.string(),
        deceased: z.boolean().openapi({ description: 'A deceased owner with no heirs recorded keeps their share.' }),
        lines: z.array(RentLine),
        areaDca: z.number(),
        rentEur: z.number(),
        rentKg: z.number(),
        rentKgInEur: z.number().nullable().openapi({ description: 'The rent in kind at the season\'s typed price; null when none is typed.' }),
        paidEur: z.number(),
        paidKg: z.number(),
        dueEur: z.number(),
        dueKg: z.number(),
        paidToDeceased: z
            .array(z.object({ ownerId: z.string(), fullName: z.string(), eur: z.number(), kg: z.number() }))
            .openapi({ description: 'The part of `paid` handed to a deceased owner this person inherits from.' }),
    })
    .openapi('OwnerRent');

const RentTotals = z.object({
    areaDca: z.number(),
    rentEur: z.number(),
    rentKg: z.number(),
    rentKgInEur: z.number().nullable(),
    paidEur: z.number(),
    paidKg: z.number(),
    dueEur: z.number(),
    dueKg: z.number(),
});

const OwnerRentRoll = z
    .object({
        seasonYear: z.number().int(),
        producePricePerTonneEur: z.number().nullable(),
        owners: z.array(OwnerRent),
        totals: RentTotals,
        unresolved: z
            .array(
                z.object({
                    reason: z.enum(['NO_RATE', 'UNIT_NOT_PER_DCA', 'NO_AREA', 'SHARES_INCOMPLETE', 'NO_HEIRS', 'PAYMENT_NOT_SHARED']),
                    leaseId: z.string().nullable(),
                    lessorName: z.string().nullable(),
                    propertyId: z.string().nullable(),
                    cadastralId: z.string().nullable(),
                    ownerId: z.string().nullable(),
                    fullName: z.string().nullable(),
                    paidEur: z.number().nullable().openapi({ description: 'What the contract already paid for the part not counted.' }),
                    paidKg: z.number().nullable(),
                    amount: z.number().nullable().openapi({
                        description:
                            'PAYMENT_NOT_SHARED only: a payment on the contract in a unit its rent is not counted in, so it is in nobody\'s `paid`.',
                    }),
                    unit: z.string().nullable().openapi({ description: 'The unit of `amount`; null when the payment recorded none.' }),
                }),
            )
            .openapi({ description: 'What could not be counted, never silently dropped.' }),
        options: z.object({
            leases: z.array(z.object({ id: z.string(), lessorName: z.string() })),
            localities: z.array(z.string()),
            landCategories: z.array(z.string()),
        }),
        truncated: z.boolean(),
        leaseCap: z.number().int(),
    })
    .openapi('OwnerRentRoll');

const RentQuery = z.object({
    year: z.string().optional().openapi({ param: { name: 'year', in: 'query' }, example: '2026' }),
    leaseId: z.string().optional().openapi({ param: { name: 'leaseId', in: 'query' } }),
    locality: z.string().optional().openapi({ param: { name: 'locality', in: 'query' } }),
    landCategory: z.string().optional().openapi({ param: { name: 'landCategory', in: 'query' } }),
    format: z.enum(['csv']).optional().openapi({ param: { name: 'format', in: 'query' } }),
});

const RentPayout = z
    .object({
        id: z.string(),
        number: z.number().int().openapi({ description: 'The receipt number: continuous per farm, never reused.' }),
        ownerId: z.string(),
        seasonYear: z.number().int(),
        amountEur: z.number().openapi({ description: 'Rent in money.' }),
        amountKg: z.number().openapi({ description: 'Produce handed over.' }),
        convertedKg: z.number().openapi({ description: 'Produce paid in money instead of handed over.' }),
        convertedEur: z.number().openapi({ description: 'What was paid for `convertedKg`, worked out by the server.' }),
        pricePerTonneEur: z.number().nullable().openapi({ description: 'The season\'s price on the day it was recorded.' }),
        method: z.enum(['CASH', 'BANK']).nullable(),
        cadastralIds: z.array(z.string()),
        paidAt: z.string().datetime(),
        receivedBy: z.string().nullable().openapi({ description: 'Who took it, when that was not the owner.' }),
        note: z.string().nullable(),
    })
    .openapi('RentPayout');

const PayoutParams = TenantParams.extend({
    payoutId: z.string().openapi({ param: { name: 'payoutId', in: 'path' } }),
});

const PdfBytes = { 'application/pdf': z.string().openapi({ format: 'binary' }) };

export function registerLandOwnerPaths(registry: OpenAPIRegistry): void {
    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/arenda/owners',
        operationId: 'listLandOwners',
        summary: 'The owners and heirs register',
        description: 'Every person on the farm\'s land register with their deed shares and inheritance links, by name.',
        tags: ['Leases'],
        params: TenantParams,
        success: { status: 200, description: 'The register.', schema: z.object({ owners: z.array(Owner) }) },
    });
    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/arenda/owners',
        operationId: 'createLandOwner',
        createsOnce: true,
        summary: 'Add a person to the register',
        description: 'Name, address and an optional phone. No ЕГН is taken.',
        tags: ['Leases'],
        params: TenantParams,
        body: LandOwnerSchema,
        extraResponses: codedErrorResponses({ 400: 'INVALID_JSON, INVALID_BODY, LAND_OWNER_NAME_REQUIRED.' }),
        success: { status: 201, description: 'Added.', schema: Ack },
    });
    op(registry, {
        method: 'patch',
        path: '/api/t/{tenantSlug}/arenda/owners/{ownerId}',
        operationId: 'updateLandOwner',
        summary: 'Change a person on the register',
        description: 'Any subset of the fields; `deceasedAt: null` records them as alive.',
        tags: ['Leases'],
        params: OwnerParams,
        body: LandOwnerSchema.partial(),
        extraResponses: codedErrorResponses({
            400: 'INVALID_JSON, INVALID_BODY, LAND_OWNER_NAME_REQUIRED.',
            404: 'LAND_OWNER_NOT_FOUND.',
        }),
        success: { status: 200, description: 'Changed.', schema: Ack },
    });
    op(registry, {
        method: 'delete',
        path: '/api/t/{tenantSlug}/arenda/owners/{ownerId}',
        operationId: 'deleteLandOwner',
        summary: 'Remove a person from the register',
        description: 'Their shares and inheritance links go with them, so the имоти still add up. Refused while rent paid to them is on record.',
        tags: ['Leases'],
        params: OwnerParams,
        extraResponses: codedErrorResponses({ 400: 'LAND_OWNER_HAS_PAYOUTS.', 404: 'LAND_OWNER_NOT_FOUND.' }),
        success: { status: 200, description: 'Removed.', schema: Ack },
    });
    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/arenda/owners/{ownerId}/merge',
        operationId: 'previewLandOwnerMerge',
        summary: 'What merging a person entered twice would move',
        description: 'For the page to show before the merge is confirmed. Writes nothing, and is refused for the same reasons the merge is.',
        tags: ['Leases'],
        params: OwnerParams,
        query: z.object({ into: z.string().openapi({ param: { name: 'into', in: 'query' }, description: 'The entry that is kept.' }) }),
        extraResponses: codedErrorResponses({ 400: `${MERGE_REFUSALS}.`, 404: 'LAND_OWNER_NOT_FOUND.' }),
        success: { status: 200, description: 'The plan.', schema: OwnerMergePreview },
    });
    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/arenda/owners/{ownerId}/merge',
        operationId: 'mergeLandOwners',
        summary: 'Merge a person entered twice into their other entry',
        description: 'Shares, heirs, inheritances and rent payouts move to `intoId` in one transaction and this entry leaves the register. A share both have in one имот becomes the sum. Receipts already issued keep their number, sums and name. It cannot be undone.',
        tags: ['Leases'],
        params: OwnerParams,
        body: LandOwnerMergeSchema,
        extraResponses: codedErrorResponses({
            400: `INVALID_JSON, INVALID_BODY, ${MERGE_REFUSALS}.`,
            404: 'LAND_OWNER_NOT_FOUND.',
            409: '`LAND_OWNER_MERGE_CHANGED`: read the preview again.',
        }),
        success: {
            status: 200,
            description: 'Merged; how much moved.',
            schema: z.object({
                id: z.string().openapi({ description: 'The kept entry.' }),
                shares: z.number().int(),
                heirs: z.number().int(),
                inherits: z.number().int(),
                payouts: z.number().int(),
            }),
        },
    });
    op(registry, {
        method: 'put',
        path: '/api/t/{tenantSlug}/arenda/owners/{ownerId}/shares',
        operationId: 'setLandOwnerShares',
        summary: 'A person\'s deed shares, as a whole list',
        description: 'Replaces the list. A share is of a cadastral имот (owner, 2026-12-21). Each имот\'s shares, everybody\'s together, may not exceed the whole.',
        tags: ['Leases'],
        params: OwnerParams,
        body: LandOwnerSharesSchema,
        extraResponses: codedErrorResponses({
            400: 'INVALID_JSON, INVALID_BODY, LAND_SHARE_PROPERTY_TWICE, LAND_SHARE_OVER_WHOLE, LAND_SHARES_EXCEED_PROPERTY (`params.property`, `params.total`).',
            404: 'LAND_OWNER_NOT_FOUND, LAND_PROPERTY_NOT_FOUND.',
        }),
        success: { status: 200, description: 'Recorded.', schema: z.object({ id: z.string(), shares: z.number().int() }) },
    });
    op(registry, {
        method: 'put',
        path: '/api/t/{tenantSlug}/arenda/owners/{ownerId}/heirs',
        operationId: 'setLandOwnerHeirs',
        summary: 'A deceased person\'s heirs, as a whole list',
        description: 'Each heir\'s part is a fraction of the deceased\'s shares. Record the date of death first.',
        tags: ['Leases'],
        params: OwnerParams,
        body: LandOwnerHeirsSchema,
        extraResponses: codedErrorResponses({
            400: 'INVALID_JSON, INVALID_BODY, LAND_HEIR_TWICE, LAND_HEIR_CYCLE, LAND_HEIRS_EXCEED_ESTATE (`params.total`), LAND_HEIR_OWNER_ALIVE.',
            404: 'LAND_OWNER_NOT_FOUND.',
        }),
        success: { status: 200, description: 'Recorded.', schema: z.object({ id: z.string(), heirs: z.number().int() }) },
    });
    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/arenda/properties',
        operationId: 'listLandProperties',
        summary: 'The register\'s cadastral имоти',
        description: 'What owners hold ideal shares of (#3636; owner, 2026-12-21: an имот, not a field). Ordered by КИ.',
        tags: ['Leases'],
        params: TenantParams,
        success: { status: 200, description: 'The имоти.', schema: z.object({ properties: z.array(Property) }) },
    });
    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/arenda/properties',
        operationId: 'createLandProperty',
        createsOnce: true,
        summary: 'Add an имот to the register',
        description: 'The КИ is checked and stored dotted («20688-13-2» is «20688.13.2»). A farm lists an имот once.',
        tags: ['Leases'],
        params: TenantParams,
        body: LandPropertySchema,
        extraResponses: codedErrorResponses({
            400: 'INVALID_JSON, INVALID_BODY, LAND_PROPERTY_CADASTRAL_ID_INVALID, LAND_PROPERTY_EXISTS (`params.existingId`).',
            404: 'LAND_PROPERTY_FIELD_NOT_FOUND.',
        }),
        success: { status: 201, description: 'Added.', schema: Property },
    });
    op(registry, {
        method: 'patch',
        path: '/api/t/{tenantSlug}/arenda/properties/{propertyId}',
        operationId: 'updateLandProperty',
        summary: 'Change an имот',
        tags: ['Leases'],
        params: PropertyParams,
        body: LandPropertyUpdateSchema,
        extraResponses: codedErrorResponses({
            400: 'INVALID_JSON, INVALID_BODY, LAND_PROPERTY_CADASTRAL_ID_INVALID, LAND_PROPERTY_EXISTS.',
            404: 'LAND_PROPERTY_NOT_FOUND, LAND_PROPERTY_FIELD_NOT_FOUND.',
        }),
        success: { status: 200, description: 'Changed.', schema: Property },
    });
    op(registry, {
        method: 'delete',
        path: '/api/t/{tenantSlug}/arenda/properties/{propertyId}',
        operationId: 'deleteLandProperty',
        summary: 'Take an имот off the register',
        description: 'Soft: the row stays for the record; its shares and lease links stop being read.',
        tags: ['Leases'],
        params: PropertyParams,
        extraResponses: codedErrorResponses({ 404: 'LAND_PROPERTY_NOT_FOUND.' }),
        success: { status: 200, description: 'Removed.', schema: Ack },
    });
    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/arenda/properties/{propertyId}/owners',
        operationId: 'getLandPropertyOwners',
        summary: 'Who holds an имот today',
        description: 'The deed shares read down the inheritance chain, in exact fractions.',
        tags: ['Leases'],
        params: PropertyParams,
        extraResponses: codedErrorResponses({ 400: 'INHERITANCE_TOO_COMPLEX.', 404: 'LAND_PROPERTY_NOT_FOUND.' }),
        success: { status: 200, description: 'The holders.', schema: PropertyOwners },
    });
    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/arenda/leases/{leaseId}/properties',
        operationId: 'getLeaseProperties',
        summary: 'The имоти a lease contract covers',
        description: 'A lease made before the register lists none until someone links it; it keeps its lessor name.',
        tags: ['Leases'],
        params: LeaseParams,
        extraResponses: codedErrorResponses({ 404: 'LEASE_NOT_FOUND.' }),
        success: {
            status: 200,
            description: 'The имоти.',
            schema: z.object({
                properties: z.array(
                    PropertyShape.extend({
                        leaseRentAmount: z.number().nullable().openapi({
                            description: 'This contract\'s own rent per дка for the имот, in the contract\'s unit; null reads the contract\'s rate.',
                        }),
                    }).openapi('LeaseLandProperty'),
                ),
            }),
        },
    });
    op(registry, {
        method: 'put',
        path: '/api/t/{tenantSlug}/arenda/leases/{leaseId}/properties',
        operationId: 'setLeaseProperties',
        summary: 'A lease contract\'s имоти, as a whole list',
        tags: ['Leases'],
        params: LeaseParams,
        body: LeasePropertiesSchema,
        extraResponses: codedErrorResponses({
            400: 'INVALID_JSON, INVALID_BODY.',
            404: 'LEASE_NOT_FOUND, LAND_PROPERTY_NOT_FOUND.',
        }),
        success: { status: 200, description: 'Recorded.', schema: z.object({ leaseId: z.string(), properties: z.number().int() }) },
    });
    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/arenda/rent',
        operationId: 'getOwnerRentRoll',
        summary: '«Рента за година»: each person\'s rent from the register',
        description:
            'Each имот on a contract × its area × each holder\'s share, read down the heirs, × the contract\'s (or the имот\'s own) rent per дка. '
            + 'Paid is what was paid out to the person for the season, plus their part of any payment recorded on a contract, in proportion to each holder\'s rent on it. `format=csv` returns the rows as CSV.'
            + CSV_IN_BULGARIAN
            + '\n\n`format=csv` only; the JSON needs no export permission:' + EXPORT_SWITCH_NOTE,
        tags: ['Leases'],
        params: TenantParams,
        query: RentQuery,
        extraResponses: codedErrorResponses({ 400: 'REPORT_YEAR_INVALID, INHERITANCE_TOO_COMPLEX.' }),
        success: { status: 200, description: 'The roll.', schema: OwnerRentRoll },
    });
    op(registry, {
        method: 'put',
        path: '/api/t/{tenantSlug}/arenda/rent/price',
        operationId: 'setRentProducePrice',
        summary: 'The season\'s price per tonne for rent in kind',
        description: 'Typed by the farm, never a market price; null clears it.',
        tags: ['Leases'],
        params: TenantParams,
        body: RentPriceSchema,
        extraResponses: codedErrorResponses({ 400: 'INVALID_JSON, INVALID_BODY.' }),
        success: {
            status: 200,
            description: 'Recorded.',
            schema: z.object({ seasonYear: z.number().int(), pricePerTonneEur: z.number().nullable() }),
        },
    });
    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/arenda/rent/payouts',
        operationId: 'listRentPayouts',
        summary: 'What was paid out to each person for a season',
        description: 'Newest first. `ownerId` narrows it to one person.',
        tags: ['Leases'],
        params: TenantParams,
        query: z.object({
            year: z.string().optional().openapi({ param: { name: 'year', in: 'query' }, example: '2026' }),
            ownerId: z.string().optional().openapi({ param: { name: 'ownerId', in: 'query' } }),
        }),
        extraResponses: codedErrorResponses({ 400: 'REPORT_YEAR_INVALID.' }),
        success: { status: 200, description: 'The payouts.', schema: z.object({ payouts: z.array(RentPayout) }) },
    });
    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/arenda/rent/payouts',
        operationId: 'recordRentPayout',
        summary: 'Record rent paid out to a person',
        description:
            'Money and produce may be recorded together. `convertedKg` is produce paid in money: state the kg, and the server prices them at the season\'s typed price per tonne. Send that price as `pricePerTonneEur`: one changed since is refused. '
            + 'More than is due is accepted and shows as overpaid.',
        tags: ['Leases'],
        params: TenantParams,
        headers: z.object({
            'Idempotency-Key': z.string().min(1).max(128).optional().openapi({
                description:
                    'Mint it BEFORE the first attempt and reuse it for every retry of the same payment. Without it, a payment that was recorded but whose answer was lost is recorded twice. A replay returns the ORIGINAL payout.',
            }),
        }),
        body: RentPayoutSchema,
        extraResponses: codedErrorResponses({
            400: 'INVALID_JSON, INVALID_BODY, IDEMPOTENCY_KEY_INVALID, RENT_PAYOUT_NO_MONEY_RENT (no rent in money this season), RENT_PAYOUT_NO_RENT_IN_KIND (no rent in kind this season), RENT_PRICE_NOT_SET (`convertedKg` with no price typed for the season), RENT_PRICE_CHANGED (`pricePerTonneEur` is not the season\'s price), INHERITANCE_TOO_COMPLEX.',
            404: 'LAND_OWNER_NOT_FOUND.',
        }),
        success: { status: 201, description: 'The payout.', schema: RentPayout },
    });
    op(registry, {
        method: 'delete',
        path: '/api/t/{tenantSlug}/arenda/rent/payouts/{payoutId}',
        operationId: 'deleteRentPayout',
        summary: 'Remove a payout recorded by mistake',
        description: 'It stops counting. Its receipt number is not reused.',
        tags: ['Leases'],
        params: PayoutParams,
        extraResponses: codedErrorResponses({ 404: 'RENT_PAYOUT_NOT_FOUND.' }),
        success: { status: 200, description: 'Removed.', schema: z.object({ id: z.string() }) },
    });
    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/arenda/rent/payouts/{payoutId}/receipt',
        operationId: 'getRentPayoutReceipt',
        summary: '«Разписка» for one payout',
        description: 'PDF bytes. Needs the plan feature PDF_EXPORTS.'
            + EXPORT_SWITCH_NOTE,
        tags: ['Leases'],
        params: PayoutParams,
        extraResponses: codedErrorResponses({ 404: 'RENT_PAYOUT_NOT_FOUND.' }),
        success: { status: 200, description: 'The PDF.', content: PdfBytes },
    });
    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/arenda/rent/statement',
        operationId: 'getRentStatement',
        summary: '«Ведомост»: the season\'s rent, one row per person, with room to sign',
        description: 'PDF bytes, for the same filters as the roll. Needs the plan feature PDF_EXPORTS.'
            + EXPORT_SWITCH_NOTE,
        tags: ['Leases'],
        params: TenantParams,
        query: RentQuery.omit({ format: true }),
        extraResponses: codedErrorResponses({ 400: 'REPORT_YEAR_INVALID, INHERITANCE_TOO_COMPLEX.' }),
        success: { status: 200, description: 'The PDF.', content: PdfBytes },
    });
    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/arenda/art70',
        operationId: 'getArt70Data',
        summary: 'What «Заявление по чл. 70» would say for a farming year, and what it would leave empty',
        description:
            'The register\'s имоти on a contract in force during the farming year (1 October to 30 September), by землище, because the form is filed per землище. '
            + '`year` is the one it begins in; absent, the coming one. `gaps` names what the form leaves empty or what to check. '
            + 'An ЕГН is never on the form, whatever is recorded. 404 while the runtime flag `arenda.art70` is off.',
        tags: ['Leases'],
        params: TenantParams,
        query: z.object({ year: z.string().regex(/^\d{4}$/).optional().openapi({ example: '2027' }) }),
        extraResponses: codedErrorResponses({ 400: 'REPORT_YEAR_INVALID.' }),
        success: { status: 200, description: 'The applicant, the имоти and the gaps.', schema: Art70DataSchema },
    });
    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/arenda/art70/pdf',
        operationId: 'getArt70Application',
        summary: '«Заявление по чл. 70, ал. 1 от ППЗСПЗЗ» for one землище',
        description:
            'PDF bytes, on the form approved with Заповед № РД 46-241/18.09.2024. It stores nothing; it is a POST because it carries a choice for every имот. '
            + '`WISH` puts one in приложение 1, `NOT_WISH` in приложение 2, `LEAVE_OUT` in neither. Needs the plan feature PDF_EXPORTS. 404 while the runtime flag `arenda.art70` is off.'
            + EXPORT_SWITCH_NOTE,
        tags: ['Leases'],
        params: TenantParams,
        body: Art70DocumentSchema,
        extraResponses: codedErrorResponses({
            400: 'INVALID_JSON, INVALID_BODY, ART70_REGISTER_CHANGED (`choices` is not exactly the землище\'s имоти), ART70_NOTHING_CHOSEN (every one is left out).',
        }),
        success: { status: 200, description: 'The PDF.', content: PdfBytes },
    });
    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/arenda/registration/pdf',
        operationId: 'getFarmRegistration',
        summary: 'What the farm has recorded for its yearly анкетен формуляр',
        description:
            'PDF bytes: таблици 1 (имоти) and 2 (areas by crop) of приложение № 2 to Наредба № 3 от 1999 г., a page per землище, for the farming year of today. '
            + 'Data to copy onto the card, not the card itself. What the app does not hold is an empty cell. Needs the plan feature PDF_EXPORTS.'
            + EXPORT_SWITCH_NOTE,
        tags: ['Leases'],
        params: TenantParams,
        success: { status: 200, description: 'The PDF.', content: PdfBytes },
    });
    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/arenda/art70/filings',
        operationId: 'recordArt70Filing',
        summary: '«Подадох го»: mark the application for one землище as handed in',
        description:
            'Keeps what the register says NOW as what was handed in, so `filed.changes` can say what differs later (чл. 71 ППЗСПЗЗ). '
            + 'A second one for the same year and землище takes the first one\'s place. 404 while the runtime flag `arenda.art70` is off.',
        tags: ['Leases'],
        params: TenantParams,
        body: Art70FilingSchema,
        extraResponses: codedErrorResponses({
            400: 'INVALID_JSON, INVALID_BODY, ART70_REGISTER_CHANGED (`choices` is not exactly the землище\'s имоти), ART70_NOTHING_CHOSEN (every one is left out), ART70_FILED_ON_INVALID (in the future, or before 1 October of the year before).',
        }),
        success: { status: 201, description: 'Marked.', schema: z.object({ filingId: z.string() }) },
    });
    op(registry, {
        method: 'delete',
        path: '/api/t/{tenantSlug}/arenda/art70/filings/{filingId}',
        operationId: 'removeArt70Filing',
        summary: 'Take back «Подадох го» marked by mistake',
        description: 'The mark before it, if any, is in force again. 404 while the runtime flag `arenda.art70` is off.',
        tags: ['Leases'],
        params: TenantParams.extend({ filingId: z.string() }),
        extraResponses: codedErrorResponses({ 404: 'ART70_FILING_NOT_FOUND.' }),
        success: { status: 200, description: 'Taken back.', schema: z.object({ removed: z.literal(true) }) },
    });
}
