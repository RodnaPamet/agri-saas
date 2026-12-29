/**
 * Аренда / наем — the land-tenancy register and what has been paid against it.
 *
 * A lease is PARCEL-BOUND, and that shapes the whole surface: the tenant-wide
 * create carries `parcelId` in the BODY (the Rent page picks it in a combobox),
 * while the parcel-scoped route carries it in the path. Same lease, two entry
 * points, different placement — documented because guessing wrong is a 400.
 *
 * ── the unit is the correctness problem here, not a detail ──
 *
 * Rent in Bulgaria is settled EITHER in money OR in grain („кг/дка"), and
 * `rentUnit` says which. A payment's `unit` defaults to the lease's own
 * canonical unit precisely so that grain rent is never booked against a money
 * obligation — the two are not convertible and summing them produces a number
 * that means nothing.
 *
 * MONEY RENT IS EURO-ONLY, and it is enforced rather than defaulted (#2793).
 * `€/дка` is the only money unit a lease may be written in; `лв/дка` is
 * recognised, refused on write with `LEASE_RENT_UNIT_NOT_EUR`, and reported as
 * UNRESOLVED by every per-hectare figure. It used to convert at the legally
 * fixed 1.95583 peg, which was removed once no stored row needed it. A lease
 * recorded before that keeps editing with its own unit restated — the refusal
 * is on a CHANGE, not on the stored value — and a payment against such a lease
 * still books in `лв/дка`, because the obligation is owed whatever this
 * product can report.
 *
 * `rentUnit` is the CANONICAL form and `rentUnitRaw` is what was actually typed
 * or imported. Both travel: the canonical one is what arithmetic may use, the
 * raw one is what a person recognises and what an audit trail needs.
 *
 * ── the money fields are decimal strings ──
 *
 * `rentAmount` and `amountPaid` are Prisma Decimals, so they arrive as STRINGS
 * while the write side takes numbers. Same asymmetry as grain and planning.
 */
import { z } from '@/lib/openapi/zod';
import {
    ParcelLeaseSchema,
    TenantLeaseCreateSchema,
    LeasePaymentSchema,
} from '@/app-layer/schemas/lease.schemas';
import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { op } from './helpers';

const TenantParams = z.object({
    tenantSlug: z.string().openapi({ param: { name: 'tenantSlug', in: 'path' }, example: 'acme' }),
});
const LeaseParams = TenantParams.extend({
    leaseId: z.string().openapi({ param: { name: 'leaseId', in: 'path' } }),
});
const PaymentParams = LeaseParams.extend({
    paymentId: z.string().openapi({ param: { name: 'paymentId', in: 'path' } }),
});

const LeaseSchema = z
    .object({
        id: z.string(),
        parcelId: z.string(),
        lessorName: z.string(),
        /** Bulgarian legal-entity id. Null for an individual lessor. */
        lessorEik: z.string().nullable(),
        /** ARENDA (a lease) or NAEM (a rental) — different legal instruments. */
        kind: z.enum(['ARENDA', 'NAEM']),
        /** Decimal -> STRING on the wire; the write side takes a number. */
        rentAmount: z.string().nullable(),
        /**
         * CANONICAL unit. This is what decides whether the obligation is money
         * or grain, and therefore what a payment may be booked against.
         */
        rentUnit: z.string().nullable(),
        /** What was actually typed or imported, before canonicalisation. */
        rentUnitRaw: z.string().nullable(),
        startDate: z.string().nullable(),
        endDate: z.string().nullable(),
        documentRef: z.string().nullable(),
        officeRegistered: z.boolean().openapi({
            description: 'The farmer\'s own mark that it is registered with the общинска служба по земеделие. False means not said.',
        }),
        entryNumber: z.string().nullable().openapi({
            description: '№ of вписване in the property register. Not the contract\'s own number, which is `documentRef`.',
        }),
        entryDate: z.string().nullable(),
        notes: z.string().nullable(),
        createdAt: z.string().datetime(),
        updatedAt: z.string().datetime(),
    })
    .openapi('ParcelLease', {
        description:
            'One tenancy over one parcel. rentUnit is canonical and decides whether the obligation is settled in MONEY or in GRAIN — the two are not convertible, so a client must never sum across them. rentUnitRaw preserves what a person actually wrote.',
    });

const LeasePaymentRowSchema = z
    .object({
        id: z.string(),
        leaseId: z.string(),
        /** The season the payment settles, not the date it was made. */
        seasonYear: z.number(),
        amountPaid: z.string(),
        /** Defaults to the LEASE's canonical unit when omitted on write. */
        unit: z.string().nullable(),
        paidAt: z.string().datetime().nullable(),
        note: z.string().nullable(),
        createdAt: z.string().datetime(),
    })
    .openapi('LeasePayment', {
        description:
            'Rent PAID against a lease for one season. `unit` defaults to the lease’s canonical rent unit, which is what stops grain rent being booked against a money obligation. seasonYear is the season settled, which is not necessarily the year in paidAt.',
    });

export function registerLeasePaths(registry: OpenAPIRegistry): void {
    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/leases',
        operationId: 'listTenantLeases',
        summary: 'The tenant’s leases',
        description: 'Every tenancy the tenant holds, each carrying its parcel and that parcel’s location.',
        tags: ['Leases'],
        params: TenantParams,
        success: {
            status: 200,
            description: 'The leases, wrapped in `{ leases }`.',
            schema: z.object({
                leases: z.array(
                    LeaseSchema.extend({
                        parcel: z
                            .object({
                                id: z.string(),
                                name: z.string(),
                                location: z.object({ id: z.string(), name: z.string() }).nullable(),
                            })
                            .optional(),
                        paidPerPerson: z.boolean().openapi({
                            description:
                                'Its парцели and their owners are in the register, so its rent is paid out per person (`recordRentPayout`) and `recordLeasePayment` refuses it.',
                        }),
                    }),
                ),
            }),
        },
    });

    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/leases',
        operationId: 'createTenantLease',
        createsOnce: true,
        summary: 'Register a lease',
        description:
            'The tenant-wide entry point: `parcelId` travels in the BODY here, because the Rent page picks the parcel in a combobox. The parcel-scoped route takes it as a path parameter instead.'
            + '\n\n**Refusal code.** `LEASE_RENT_UNIT_NOT_EUR` (400) — a money `rentUnit` in a currency this product does not record, which today means лв/дка in any spelling the canonicaliser folds (`lv/dka`, `ЛВ / ДКА`, `лв./дка`). `params` carries `unit` (what was sent, verbatim), `currency` (`BGN`) and `expected` (`€/дка`), so a form can offer the fix rather than only report the refusal. `кг/дка` is NOT judged by this rule: produce rent is a mass and has no currency.'
            + '\n\nIt is refused at the WRITE deliberately. Accepting it would save a lease that lists correctly and is then silently absent from every per-hectare and cost figure, because `resolveRentBasis` reports it unresolved — a lease that looks recorded and counts for nothing.',
        tags: ['Leases'],
        params: TenantParams,
        body: TenantLeaseCreateSchema,
        success: { status: 201, description: 'The created lease.', schema: LeaseSchema },
    });

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/leases/parcel-options',
        operationId: 'listLeaseParcelOptions',
        summary: 'Parcels a lease can be registered against',
        description:
            'The combobox source for the create form — id, name and the parcel’s location, nothing more. Not a parcel read: it exists so the picker does not have to load the full parcel surface.',
        tags: ['Leases'],
        params: TenantParams,
        success: {
            status: 200,
            description: 'The options, wrapped in `{ parcels }`.',
            schema: z.object({
                parcels: z.array(
                    z.object({
                        id: z.string(),
                        name: z.string(),
                        location: z.object({ id: z.string(), name: z.string() }).nullable(),
                    }),
                ),
            }),
        },
    });

    op(registry, {
        method: 'patch',
        path: '/api/t/{tenantSlug}/leases/{leaseId}',
        operationId: 'updateParcelLease',
        summary: 'Update a lease',
        description:
            'The body is the same shape as a create MINUS the parcel: a lease cannot be moved to another parcel by editing it.' +
            '\n\n**Refusal codes.** `LEASE_NOT_FOUND` (404). And `LEASE_RENT_UNIT_NOT_EUR` (400) — see the create operation for the code and its `params`.' +
            '\n\nThe rent-unit refusal is on a CHANGE, not on the stored value: a lease already recorded in `лв/дка` may be updated with that unit RESTATED, so correcting the lessor’s name on a legacy lease works even though no new lease may be written in lev. The form posts every field, and refusing an unchanged value would make such a lease permanently uncorrectable. Moving it to `€/дка` is accepted and is the way out; moving it BACK is refused, because the exemption is keyed on the row’s own stored unit rather than on the unit being lev.',
        tags: ['Leases'],
        params: LeaseParams,
        body: ParcelLeaseSchema,
        success: { status: 200, description: 'The updated lease.', schema: LeaseSchema },
    });

    op(registry, {
        method: 'delete',
        path: '/api/t/{tenantSlug}/leases/{leaseId}',
        operationId: 'deleteParcelLease',
        summary: 'Delete a lease',
        description: 'Answers with the id only.' +
            '\n\nRefusal code: `LEASE_NOT_FOUND` (404).',
        tags: ['Leases'],
        params: LeaseParams,
        success: {
            status: 200,
            description: 'Deleted.',
            schema: z.object({ id: z.string() }),
        },
    });

    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/leases/{leaseId}/payments',
        operationId: 'listLeasePayments',
        summary: 'Payments against a lease',
        description:
            'Newest settlement first.\n\n'
            + 'Raises NO lease-specific refusal, and that is worth knowing rather than '
            + 'discovering: an unknown `leaseId` answers with an EMPTY `payments`, not a 404. So a '
            + 'client cannot tell "this lease has no payments" from "there is no such '
            + 'lease" on this operation, and must not render the empty case as proof the '
            + 'lease exists. The write operations below do distinguish them.',
        tags: ['Leases'],
        params: LeaseParams,
        success: {
            status: 200,
            description: 'The payments, wrapped in `{ payments }`.',
            schema: z.object({ payments: z.array(LeasePaymentRowSchema) }),
        },
    });

    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/leases/{leaseId}/payments',
        operationId: 'recordLeasePayment',
        summary: 'Record a rent payment',
        description:
            'OMIT `unit` to book against the lease’s own canonical rent unit, which is the safe default: rent settled in grain must never be recorded against a money obligation, and the two cannot be summed.\n\n'
            + '**Refusal codes.** `LEASE_NOT_FOUND` — no such lease in this farm, or one not visible to it. Coded in #1712: it carried an English sentence and no code, and the iOS client resolves display from `error.message` with no `NOT_FOUND` entry, so a Bulgarian farmer read "Lease not found" in English. It is reachable from THIS operation and not from the `GET` above, which answers an unknown lease with an empty list.\n\n'
            + '`LEASE_RENT_UNIT_NOT_EUR` (400) — a SUPPLIED `unit` in a currency this product does not record (#2793), the same rule and the same code as the lease write path. The lease’s OWN unit is exempt, including when restated explicitly: a lease recorded in `лв/дка` before the peg was removed still owes rent, and refusing to record what was paid against it would lose a real settlement and report the lessor unpaid for ever. So omitting `unit` always works, which is the documented default anyway.\n\n'
            + '`LEASE_PAID_PER_PERSON` (400) — the contract\'s парцели and their owners are in the register, so its rent is paid out per person: see `recordRentPayout` (#3636). Payments recorded on it before that stay and count.\n\n'
            + '**Honours `Idempotency-Key`** (optional; 1–128 of `A-Z a-z 0-9 _ -`, else 400 `IDEMPOTENCY_KEY_INVALID`). Mint it before the first attempt and reuse it only to re-send the same body: a re-send answers with what was already recorded and records nothing. The same key on another lease is a 409.',
        tags: ['Leases'],
        params: LeaseParams,
        body: LeasePaymentSchema,
        success: { status: 201, description: 'The recorded payment.', schema: LeasePaymentRowSchema },
    });

    op(registry, {
        method: 'delete',
        path: '/api/t/{tenantSlug}/leases/{leaseId}/payments/{paymentId}',
        operationId: 'deleteLeasePayment',
        summary: 'Delete a rent payment',
        description:
            '**Refusal code.** `LEASE_PAYMENT_NOT_FOUND` — no such payment on this lease in '
            + 'this farm. Distinct from `LEASE_NOT_FOUND` on the `POST` on purpose: a '
            + 'client that collapsed them would tell someone their lease was missing when '
            + 'it is the payment row that has already gone — and a delete is exactly the '
            + 'operation a user retries, so the difference decides whether retrying can '
            + 'help. Coded in #1712.',
        tags: ['Leases'],
        params: PaymentParams,
        success: {
            status: 200,
            description: 'Acknowledged.',
            schema: z.object({ success: z.boolean() }),
        },
    });
}
