/**
 * The МЗХ documents feed — `GET /api/t/{tenantSlug}/mzh/documents` (#3308).
 *
 * The RESPONSE schema lives here, not only in the OpenAPI sidecar, because the
 * usecase's return type is INFERRED from it: a field added to the payload and
 * not to the documented schema is a type error, rather than a difference the
 * phone discovers by decoding. The contract was fixed before this was written —
 * agrent-ios builds «Начало» against it in parallel — so the shape below is
 * that contract, field for field.
 *
 * What the shape deliberately does NOT carry: the analysis's `whatsNew` and
 * `suggestions`. They are advice to the Agrent owner about the product and go
 * to the owner's email only; nothing stores them, so nothing here could serve
 * them.
 *
 * @module app-layer/schemas/mzh-documents.schemas
 */
// `@/lib/openapi/zod`, not bare `zod`: these carry `.openapi()` annotations,
// which exist only after `extendZodWithOpenApi` has run (see trends.schemas).
import { z } from '@/lib/openapi/zod';

import { httpsUrl } from '@/lib/schemas/url';
import { MZH_SERIES, RETIRED_MZH_SERIES } from '@/lib/sources/mzh-listings';
import { MZH_TOPIC_KEYS } from '@/lib/sources/mzh-topics';

/** Every series a listed document can carry: watched now, or watched before. */
const SERVABLE_SERIES = [...MZH_SERIES, ...RETIRED_MZH_SERIES];

/** Documents returned when `?limit=` is absent. */
export const MZH_DOCUMENTS_DEFAULT_LIMIT = 10;
/**
 * The largest `?limit=` accepted. Above it is a 400, by contract — not a clamp.
 *
 * 100 since #3390 (30 until then): the phone's «МЗХ» page lists the last
 * hundred and filters them itself, by search and by topic.
 */
export const MZH_DOCUMENTS_MAX_LIMIT = 100;

/**
 * The query, for the DOCUMENT. The route parses `limit` with
 * `parseLimitParam(…, { max, aboveMax: 'refuse' })` rather than with this
 * schema, because the contract's refusal is the coded `INVALID_LIMIT` with a
 * Bulgarian sentence, which a zod failure would not produce. Both read the two
 * constants above, so the documented range and the enforced one are one pair
 * of numbers.
 */
export const MzhDocumentsQuerySchema = z.object({
    archive: z
        .enum(['1'])
        .optional()
        .openapi({
            param: { name: 'archive', in: 'query' },
            description:
                '`1` adds the BASELINE documents — what was already on МЗХ’s pages when watching began — after the ' +
                'new ones (#3398): the «МЗХ» page’s archive. Absent, or any other value, lists new documents only, ' +
                'which is what «Начало» asks for.',
            example: '1',
        }),
    limit: z.coerce
        .number()
        .int()
        .min(1)
        .max(MZH_DOCUMENTS_MAX_LIMIT)
        .optional()
        .openapi({
            param: { name: 'limit', in: 'query' },
            description:
                `How many documents, 1 to ${MZH_DOCUMENTS_MAX_LIMIT}; ${MZH_DOCUMENTS_DEFAULT_LIMIT} when absent. ` +
                'Anything else — empty, not a whole number, 0, or above ' +
                `${MZH_DOCUMENTS_MAX_LIMIT} — is a 400 \`INVALID_LIMIT\`, never a clamp or a default.`,
            example: MZH_DOCUMENTS_DEFAULT_LIMIT,
        }),
});

export const MzhDocumentSchema = z
    .object({
        id: z.string().openapi({
            description: 'Stable for the life of the document; use it as the list identity.',
        }),
        series: z.string().openapi({
            description:
                `Which watched МЗХ series it belongs to — today one of ${SERVABLE_SERIES.map((s) => `\`${s}\``).join(', ')}. ` +
                'A KEY, not copy: show `seriesLabel`, and treat a value you do not recognise as a series you cannot ' +
                'style rather than as an error, because the server watches more series over time.',
            example: 'technology-card',
        }),
        seriesLabel: z.string().openapi({
            description:
                'The series’ name in Bulgarian, the same name the owner’s discovery email uses. Render this. ' +
                'Falls back to the `series` key only if the server has no name for it, which a server test forbids for ' +
                'every series it watches or has watched.',
            example: 'Технологична карта',
        }),
        title: z.string().nullable().openapi({
            description:
                'The link text exactly as МЗХ wrote it on its listing page. NULL when the link had none — show ' +
                '`seriesLabel` alone then, not the URL.',
            example: 'Технологични карти — зеленчуци 2026',
        }),
        url: httpsUrl().openapi({
            description:
                'Absolute `https://` link to the document on МЗХ’s own site, mzh.government.bg — a PDF, or a news ' +
                'page for the series МЗХ announces only as news. Open it outside the app; it is МЗХ’s page, not ours.',
            example: 'https://www.mzh.government.bg/media/filer_public/2026/11/17/tk_zelenchuci_2026.pdf',
        }),
        firstSeenAt: z.string().datetime().openapi({
            description:
                'When the daily discovery run first found it on МЗХ’s listing — an INSTANT, and the nearest thing ' +
                'to a publication date МЗХ’s pages offer. Documents found in one run share it.',
            example: '2026-11-18T05:10:03.000Z',
        }),
        summary: z.string().nullable().openapi({
            description:
                'RETIRED, always null since 2026-12-08 (#3457): the one-line machine summary was replaced by key ' +
                'points a farmer asks for (`keyPoints`, `POST …/mzh/documents/{id}/key-points`). Kept in the shape ' +
                'so an older client reads null and shows the title alone.',
            example: null,
        }),
        keyPoints: z.array(z.string()).nullable().openapi({
            description:
                'Three to six short Bulgarian points about the document, written by a model the first time anyone ' +
                'asked for them («Обобщи», `POST …/mzh/documents/{id}/key-points`) and kept. NULL until then — ' +
                'offer the button. A machine reading of an official text, not МЗХ’s own words: say so where they ' +
                'are shown, and send the reader to the document for any figure.',
            example: ['Наредба за подпомагане на млади фермери.', 'Срокът за кандидатстване е 31 март 2027 г.'],
        }),
        baseline: z.boolean().openapi({
            description:
                'True for a document that was already on МЗХ’s page when watching began (#3398). Only `?archive=1` ' +
                'returns one. Its `firstSeenAt` is the first crawl’s instant, NOT a publication date: show no date ' +
                'for it.',
        }),
        topics: z.array(z.enum(MZH_TOPIC_KEYS)).openapi({
            description:
                'OUR topics for it (#3390), as keys of the response’s `topics` catalogue, in catalogue order — not ' +
                'МЗХ’s own filing, which is `series`. Worked out on every read from the series, the title and the ' +
                'key points once someone asked for them, so it can change as the rules improve. EMPTY when no rule recognises the document: show it ' +
                'under every topic’s «all», never guess it into one. Treat a key you do not recognise as a topic you ' +
                'cannot name rather than an error.',
            example: ['technology'],
        }),
    })
    .openapi('MzhDocument', {
        description: 'One document МЗХ published in a watched series, newest first in its list.',
    });

export const MzhDocumentsResponseSchema = z
    .object({
        documents: z.array(MzhDocumentSchema).openapi({
            description:
                'Newest first by `firstSeenAt`. Documents one run found share it and keep the order that run read ' +
                'them in, which is МЗХ’s own order on each of its pages; that order is the same on every read. ' +
                'EMPTY is a normal answer, not a failure — before discovery has found anything new, every row is the ' +
                'BASELINE (what was already on МЗХ’s pages when watching began), and baseline rows are never listed.',
        }),
        topics: z
            .array(
                z.object({
                    key: z.enum(MZH_TOPIC_KEYS).openapi({ description: 'What `documents[].topics` holds.' }),
                    label: z.string().openapi({
                        description: 'The topic’s name in Bulgarian. Render this.',
                        example: 'Субсидии и плащания',
                    }),
                }),
            )
            .openapi({
                description:
                    'Every topic a document can carry (#3390), in the order to offer them, whether or not any ' +
                    `document on this page carries it. Today: ${MZH_TOPIC_KEYS.map((k) => `\`${k}\``).join(', ')}.`,
            }),
    })
    .openapi('MzhDocumentsResponse', {
        description: 'Newly published МЗХ documents for «Начало».',
    });

export type MzhDocument = z.infer<typeof MzhDocumentSchema>;
export type MzhDocumentsResponse = z.infer<typeof MzhDocumentsResponseSchema>;

/**
 * «Обобщи» (#3457): `POST /api/t/{slug}/mzh/documents/{id}/key-points`.
 */
export const MzhKeyPointsResponseSchema = z
    .object({
        state: z.enum(['ok', 'unreadable', 'unavailable']).openapi({
            description:
                '`ok` — `points` are the key points (written now, or kept from an earlier request); ' +
                '`unreadable` — the document has no text to read (a Word file, a page that will not load), and ' +
                'asking again will not change that: send the reader to the document; `unavailable` — the model ' +
                'could not be asked or did not answer usable points this time: offer to try again later.',
        }),
        points: z.array(z.string()).openapi({
            description: 'Three to six short Bulgarian points when `state` is `ok`; empty otherwise.',
        }),
    })
    .openapi('MzhKeyPoints');

export type MzhKeyPointsResponse = z.infer<typeof MzhKeyPointsResponseSchema>;
