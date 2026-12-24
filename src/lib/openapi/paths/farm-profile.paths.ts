/**
 * The farm profile — the one-per-tenant identity block behind the ДНЕВНИК.
 *
 * Documented because a native client was about to be told these fields exist
 * and could not have modelled them: the route was on the undocumented-routes
 * baseline, so `urn`, `sizeHa` and `grainProduced` were reachable over HTTP and
 * described nowhere. That is the state this spec has spent the week removing,
 * and it would have been reintroduced by a message rather than by code.
 *
 * ── the request schema is the ROUTE's own ──
 *
 * `UpdateFarmProfileSchema` is imported from the handler, so the documented
 * body cannot drift from the validated one. It is not re-spelled here.
 *
 * ── this is an ADMIN surface, which is a fact about who can call it ──
 *
 * Both operations require `admin.manage`. A field operator (MECHANISATOR)
 * cannot reach it, and neither can a READER — so a client that shows this
 * screen to everyone will show two thirds of its users a 403. Whether a phone
 * should carry an admin editor at all is a product question; the contract only
 * says who the server will answer.
 *
 * ── three fields are not what a paper-form page would suggest ──
 *
 * `sizeHa` is a NUMBER, not the decimal string a Prisma `Decimal` normally
 * serialises to — see the usecase note on why an area differs from money here.
 * `grainProduced` is an ARRAY and is `[]` rather than null when unset. And
 * `eik` / `urn` are encrypted at rest and returned as plaintext, so a client
 * must treat them as sensitive on screen and in logs even though they arrive
 * looking ordinary.
 *
 * The RESPONSE carries no `egn` (#2257 dropped the column). The REQUEST still
 * accepts the key so that a client sending one is refused with a coded 400
 * rather than having it silently stripped — see the schema's own note.
 */
import { z } from '@/lib/openapi/zod';
import { SubmitFarmEikSchema, SubmitFarmUrnSchema, UpdateFarmProfileSchema } from '@/app-layer/schemas/farm-profile.schemas';
import type { OpenAPIRegistry } from '@asteasolutions/zod-to-openapi';
import { codedErrorResponses, op } from './helpers';
import { ApiErrorResponseSchema } from '@/lib/dto/common';

const TenantParams = z.object({
    tenantSlug: z.string().openapi({ param: { name: 'tenantSlug', in: 'path' }, example: 'acme' }),
});

const FarmProfileSchema = z
    .object({
        producerName: z.string().nullable(),
        /** ЕИК — the company. Encrypted at rest, plaintext here. */
        eik: z.string().nullable(),
        /**
         * УРН — the HOLDING's registration number on the земеделски-стопанин
         * register. Distinct from `eik`, which is the COMPANY; this is the
         * number a subsidy or inspection reference cites. Encrypted at rest.
         *
         * Printed on the ДНЕВНИК cover since #2257, where it replaced the
         * boxed ЕГН: a producer who is a natural person may have no ЕИК, so
         * this can be the only identifier the document carries.
         */
        urn: z.string().nullable(),
        /** The producer's registered / management address. */
        address: z.string().nullable(),
        municipality: z.string().nullable(),
        settlement: z.string().nullable(),
        agricultureDirectorateCity: z.string().nullable(),
        /**
         * «Място на регистриране» — WHERE THE HOLDING IS. This is the location
         * field: there is no separate one, and one was briefly added and
         * removed as a duplicate of this. It is usually also the produce
         * warehouse, though the warehouse itself («Склад за растителна
         * продукция») is recorded PER PARCEL as `ParcelGeo.produceStore`.
         */
        registrationPlace: z.string().nullable(),
        registrationEkatte: z.string().nullable(),
        odbhCity: z.string().nullable(),
        /**
         * DECLARED hectares, as a NUMBER — not the decimal string a Prisma
         * Decimal usually becomes. The farm's parcels also sum to an area and
         * the two can legitimately DISAGREE: this is what the producer declares
         * on the paper form, and a state form must match the declaration.
         *
         * Null means nobody has filled it in. ZERO means a declaration of zero,
         * which is a different claim — do not collapse them.
         */
        sizeHa: z.number().nullable(),
        /**
         * Declared crops. An EMPTY ARRAY when unset, never null, so a client
         * maps over it without a guard. Free values rather than the canonical
         * commodity vocabulary: a farm may grow something the market does not
         * quote.
         */
        grainProduced: z.array(z.string()),
        /**
         * Optimistic-lock version. Send it back as `If-Match` on PUT.
         *
         * 0 is a SENTINEL meaning NO ROW EXISTS YET — the column defaults to 1,
         * so a stored row always reports >= 1 and `If-Match: 0` can only ever
         * mean "create". Also returned as a strong `ETag`.
         */
        version: z.number().int(),
        /**
         * Whether this farm's ЕИК has been verified by Agrent staff.
         *
         * READ-ONLY and derived from the farm's identity claims — there is no
         * column for it, and it cannot be set through this endpoint. `eik`
         * itself is also not writable here: a PUT that would CHANGE it is
         * refused with `FARM_PROFILE_EIK_NOT_EDITABLE` (an unchanged echo is
         * accepted, so a client may safely round-trip the whole object).
         */
        eikVerification: z
            .enum(['NONE', 'PENDING', 'VERIFIED', 'DISPUTED'])
            .openapi({
                description:
                    'What the farmer should be told about their ЕИК:\n\n' +
                    '- `NONE` — no claim has been made. The number shown, if any, predates verification. With NO number shown, the farm can submit one: `POST …/admin/farm-profile/eik`.\n' +
                    '- `PENDING` — claimed, waiting for a staff reviewer. Nothing is wrong; nothing is confirmed either.\n' +
                    '- `VERIFIED` — a reviewer confirmed the number against the Търговски регистър. This is the only state in which `eik` is authoritative.\n' +
                    '- `DISPUTED` — the claim collided with an existing verified claim on the same number.\n\n' +
                    '**`DISPUTED` is not an accusation and must not be worded as one.** It arises from a mistyped digit as readily as from anything else, so render it neutrally and actionably — "does not match an existing record, contact the Agrent team" — never as a suggestion that the farmer misrepresented themselves.\n\n' +
                    'Precedence when a farm has several claims: VERIFIED, then PENDING, then DISPUTED. PENDING outranks DISPUTED deliberately — a farm whose first claim collided and who has since submitted another should see the one in flight, not the dead one.',
            }),
        /** The same for the УРН claim, and the one flag for «проверено» (OD76). */
        urnVerification: z.enum(['NONE', 'PENDING', 'VERIFIED', 'DISPUTED']).openapi({
            description:
                'The same four states for the farm’s УРН claim, made with `POST …/admin/farm-profile/urn`.\n\n' +
                '- `NONE` — no claim. A `urn` shown beside it is only what the farm typed.\n' +
                '- `PENDING` — submitted. A reviewer waits for a document that shows the number. The farm can still correct it by submitting again.\n' +
                '- `VERIFIED` — `urn` is the number staff confirmed, and it can no longer be changed here.\n' +
                '- `DISPUTED` — could not be confirmed. Word it neutrally, as for `eikVerification`.',
        }),
        farmVerified: z.boolean().openapi({
            description:
                'True when the ЕИК OR the УРН is `VERIFIED`. This is what «проверено стопанство» goes by. ' +
                'Say which number was confirmed from the two fields above: `eikVerification` stays `NONE` for a farm verified only by its УРН.',
        }),
    })
    .openapi('FarmProfile', {
        description:
            'The one-per-tenant farm identity block printed on the БАБХ ДНЕВНИК. Every field is nullable because the paper form tolerates blanks — an all-null body is the normal answer for a tenant that has not filled it in, not an error. eik/urn are encrypted at rest and returned as plaintext: treat them as sensitive on screen and in logs. There is no egn: the product does not hold a national identity number. sizeHa is a number and grainProduced is an array that is [] rather than null.',
    });

const FarmProfileStaleDataError = ApiErrorResponseSchema.openapi(
    'FarmProfileStaleDataError',
    {
        description:
            'A 409 `STALE_DATA` from the farm-profile optimistic lock. `error.details` carries ' +
            '`currentVersion` (the stored version) and `expectedVersion` (what you sent). Read them ' +
            'from `error.details`, NOT from the body root — the envelope is nested, and a client that ' +
            'reads the root gets nothing and may then retry with no precondition at all. ' +
            '`currentVersion: 0` means the row does not exist: re-read and retry as a create. ' +
            'It is a conflict to resolve, never a success.',
    },
);

export function registerFarmProfilePaths(registry: OpenAPIRegistry): void {
    op(registry, {
        method: 'get',
        path: '/api/t/{tenantSlug}/admin/farm-profile',
        operationId: 'getFarmProfile',
        summary: 'The tenant’s farm profile',
        description:
            'Requires `admin.manage`. An all-null body (with `grainProduced: []`) is the ordinary answer for a tenant that has never filled the profile in — it is not a 404 and not an error.',
        tags: ['Admin'],
        params: TenantParams,
        success: {
            status: 200,
            description:
                'The profile. `ETag` carries the version as a strong tag; `version` carries it in the body.',
            schema: FarmProfileSchema,
        },
    });

    op(registry, {
        method: 'put',
        path: '/api/t/{tenantSlug}/admin/farm-profile',
        operationId: 'updateFarmProfile',
        summary: 'Upsert the tenant’s farm profile',
        description:
            'Requires `admin.manage`. An upsert, so the first write creates the row. ' +
            '\n\nA BLANK STRING CLEARS a field — it is not ignored. An ABSENT field is left ALONE (see the body schema) — true since #1176, and this sentence previously said the opposite. ' +
            '\n\nThe server normalises on write: text is trimmed and sanitised, a negative `sizeHa` is refused (stored as null), and `grainProduced` has blanks dropped and duplicates removed case-insensitively while PRESERVING ORDER. So the response can legitimately differ from what you sent — re-read it from the response rather than keeping the submitted values, or the screen will disagree with the database.',
        tags: ['Admin'],
        params: TenantParams,
        headers: z.object({
            'If-Match': z
                .string()
                .optional()
                .openapi({
                    description:
                        'The `version` you last read, as a BARE INTEGER (`5`) or a STRONG entity-tag ' +
                        '(`"5"`) — both are accepted, and the `ETag` from GET round-trips verbatim. ' +
                        'A WEAK tag (`W/"5"`) is REFUSED with a 400: RFC 7232 forbids weak comparison ' +
                        'for If-Match and it is meaningless for a version lock. Anything else ' +
                        'non-numeric is also a 400 rather than being ignored — unlike the journal and ' +
                        'field-operations routes, which silently fall through to NO precondition on a ' +
                        'header they cannot parse (#1182). ' +
                        'OPTIONAL: omit it and the write is last-write-wins, exactly as before this ' +
                        'lock existed. Omitting it is not an error and never will be without notice — ' +
                        'an installed mobile build sends none. ' +
                        '`If-Match: 0` means "the profile does not exist yet, create it": 0 is a ' +
                        'sentinel no stored row carries, so it fails with a 409 if someone created ' +
                        'the row first.',
                    example: '5',
                }),
        }),
        // The handler's own schema, imported — so the claim this comment
        // makes is now true. It said exactly this while the code was
        // `z.object({}).passthrough()`, and the published
        // `UpdateFarmProfileRequest` had ZERO properties as a result.
        body: UpdateFarmProfileSchema.openapi('UpdateFarmProfileRequest', {
            description:
                'MERGE SEMANTICS (#1176). Every field is optional and an ABSENT field is LEFT ' +
                'UNCHANGED — only an explicit `null` clears one, and a blank string clears one too. ' +
                'So `{"urn":"123"}` sets `urn` and touches nothing else. `grainProduced` follows the ' +
                'same rule: absent leaves the list alone, while `[]` or `null` clears it. ' +
                'This was NOT the behaviour before #1176, when an omitted field was nulled and a ' +
                'per-field PUT wiped the record — if you are reading a cached copy of this spec, ' +
                'check that it carries this sentence. ' +
                'A read-modify-write that sends all thirteen fields is still correct and is what the ' +
                'web admin page does; it is simply no longer required. ' +
                'Concurrency: send `If-Match: <version>` to get a precondition — a stale one is a 409 ' +
                '(see below). WITHOUT it, writes are last-write-wins per FIELD: merge semantics already ' +
                'means two admins editing DIFFERENT fields no longer clobber each other, so the ' +
                'precondition closes the narrower SAME-field race rather than the whole lost-update ' +
                'problem. A body that mentions NO field is a true no-op: nothing is written and the ' +
                'version does NOT move, so an empty PUT cannot manufacture a conflict for anyone else. ' +
                '`sizeHa` is a number, bounded at 1,000,000 and refused if negative — and null is ' +
                'not 0: a farm nobody has measured and a farm of zero hectares are different ' +
                'claims. `grainProduced` holds up to 50 strings of at most 120 characters; the ' +
                'server drops blanks and de-duplicates case-insensitively while PRESERVING ORDER, ' +
                'so re-read the response rather than keeping what you sent.',
        }),
        success: {
            status: 200,
            description:
                'The stored profile, AFTER normalisation. `ETag` carries the NEW version, so a client need not re-GET before its next write.',
            schema: FarmProfileSchema,
        },
        extraResponses: {
            ...codedErrorResponses({
                400:
                    'Invalid request body, or a refused write.\n\n' +
                    '`error.code` is `FARM_PROFILE_EIK_NOT_EDITABLE` when the body carries an ' +
                    '`eik` that DIFFERS from the stored one, including a first one on a farm that ' +
                    'has none: submit that with `POST …/admin/farm-profile/eik`. The EIK is the ' +
                    'identity the verification was performed against, so changing it would ' +
                    'silently move a verified badge onto a different legal entity. An IDENTICAL ' +
                    'value is a no-op and is accepted — a read-modify-write that round-trips the ' +
                    'whole object is still correct — and so is omitting the field. `null` is a ' +
                    'DIFFERENT value and is refused: clearing a verified identity is the same ' +
                    'change in the other direction. The remedy for a stored ' +
                    'number is support, not another request; do not offer a retry.\n\n' +
                    '`error.code` is `FARM_PROFILE_URN_NOT_EDITABLE` when `urnVerification` is ' +
                    '`VERIFIED` and the body carries a DIFFERENT `urn`, `null` included. An ' +
                    'identical value is accepted, as for `eik`. It is `URN_LOOKS_LIKE_EGN` when ' +
                    'a new `urn` holds a personal identity number: nothing was stored, say so.\n\n' +
                    '`error.code` is `FARM_PROFILE_EGN_NOT_COLLECTED` when the body carries an ' +
                    '`egn` holding a VALUE. The product does not store a Bulgarian national ' +
                    'identity number: there is no such column and the response carries no such ' +
                    'field. The property is still accepted here so that sending one is REFUSED ' +
                    'rather than silently discarded — a client told it succeeded would believe ' +
                    'it had stored an ЕГН. `null`, a blank string and omitting the field are all ' +
                    'accepted no-ops, so a read-modify-write that round-trips the whole object ' +
                    'keeps working. Do not retry; drop the field.',
            }),
            409: {
                description:
                    '`STALE_DATA` — optimistic-lock conflict: the profile moved on, or you sent a version for a row that does not exist. Re-read and retry; do NOT treat it as success. `details` carries `currentVersion` and `expectedVersion`.',
                content: { 'application/json': { schema: FarmProfileStaleDataError } },
            },
        },
    });

    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/admin/farm-profile/eik',
        operationId: 'submitFarmEik',
        summary: 'Submit the ЕИК of a farm that has none',
        description:
            'Requires `admin.manage`. For a farm created without an ЕИК, or whose number could not be recorded at creation (`identityVerification: deferred`). Offer it when `GET …/admin/farm-profile` answers `eik: null` AND `eikVerification: NONE`.' +
            '\n\nThe number is NOT stored on the profile: it waits for a staff check, so after a 201 the profile still reads `eik: null` and `eikVerification` reads `PENDING`. Re-read the profile and say that it has been submitted, never that it was accepted.' +
            '\n\nThe answer is the same whether or not another farm uses the number, exactly as at creation. While the claim is `PENDING`, submitting another number corrects it. Once staff have decided, or a number is stored, it is read-only, and a correction goes through support.' +
            '\n\nIf the response was lost, send it again: the same number twice is one claim and the same 201.',
        tags: ['Admin'],
        params: TenantParams,
        body: SubmitFarmEikSchema.openapi('SubmitFarmEikRequest', {
            description:
                '`eik` is 9 or 13 digits, sent as a string. Send it in the body only, never in a URL: what a person types here may be their ЕГН.',
        }),
        success: {
            status: 201,
            description: 'Submitted. A person at Agrent will check it against the register.',
            schema: z
                .object({
                    identityVerification: z.literal('pending_review').openapi({
                        description: 'Always this. The same value `POST /api/me/farms` answers for a number submitted at creation.',
                    }),
                })
                .openapi('SubmitFarmEikResponse'),
        },
        extraResponses: {
            ...codedErrorResponses({
                400:
                    'Nothing was stored.\n\n' +
                    '`error.code` is `EIK_LOOKS_LIKE_EGN` when a personal identity number was typed: say so, do not say "invalid". ' +
                    'It is `EIK_INVALID` when the checksum does not match. A missing or empty `eik` is the ordinary validation error.',
                409:
                    '`error.code` is `FARM_EIK_ALREADY_SUBMITTED`: staff have already verified or disputed the farm’s ЕИК, or one is stored. ' +
                    'Re-read the profile and show `eikVerification`; do not offer a retry.',
            }),
        },
    });

    op(registry, {
        method: 'post',
        path: '/api/t/{tenantSlug}/admin/farm-profile/urn',
        operationId: 'submitFarmUrn',
        summary: 'Submit the farm’s УРН to be verified',
        description:
            'Requires `admin.manage`. For a farm that wants to be verified by its УРН: a farmer who is a natural person has no ЕИК. It does not depend on the ЕИК, whatever the state of that claim. Offer it when `urnVerification` is `NONE` or `PENDING`. A confirmed number can be taken back by staff: `urn` is then `null` and `urnVerification` reads `PENDING` again.' +
            '\n\nThe person who submits receives an email asking for a document that shows the УРН and the name, with the ЕГН covered. Say so on the screen. There is no upload in the app.' +
            '\n\nThe profile’s `urn` does not change until staff verify: re-read the profile and show `urnVerification`. Submitting again while it is `PENDING` replaces the number, so a wrong digit can be corrected; the same number again changes nothing and sends no second email.' +
            '\n\nThe answer is the same whether or not another farm uses the number.' +
            '\n\nFive submissions an hour per person, because each new number sends an email; past that it is a 429.',
        tags: ['Admin'],
        params: TenantParams,
        body: SubmitFarmUrnSchema.openapi('SubmitFarmUrnRequest', {
            description:
                '`urn` is 4 to 20 digits, sent as a string; spaces are ignored. Send it in the body only, never in a URL: what a person types here may be their ЕГН.',
        }),
        success: {
            status: 201,
            description: 'Submitted. A person at Agrent will compare it with a document.',
            schema: z
                .object({
                    identityVerification: z.literal('pending_review').openapi({ description: 'Always this.' }),
                })
                .openapi('SubmitFarmUrnResponse'),
        },
        extraResponses: {
            ...codedErrorResponses({
                400:
                    'Nothing was stored.\n\n' +
                    '`error.code` is `URN_LOOKS_LIKE_EGN` when a personal identity number was typed: say so, do not say "invalid". ' +
                    'It is `URN_INVALID` when it is not a number of 4 to 20 digits. A missing or empty `urn` is the ordinary validation error.',
                409:
                    '`error.code` is `FARM_URN_ALREADY_SUBMITTED`: staff have already verified or disputed the farm’s УРН. ' +
                    'Re-read the profile and show `urnVerification`; do not offer a retry.',
            }),
        },
    });
}
