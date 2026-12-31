/**
 * The agro notifications arrive in the RECIPIENT's language (#2490).
 *
 * ## What this file is for, and why it is not a guard
 *
 * Until this change the three agro titles were English string literals and
 * the bodies were English template functions, so every bell row and every
 * Web Push on this surface reached a Bulgarian farmer in English — in a
 * product whose `User.uiLanguage` column defaults to `bg`. A guard asserting
 * "`translateFor` is called" would have been satisfied by a call that
 * resolved the wrong locale, or by one whose key is absent from the
 * catalogue (`translateFor` returns the KEY on a miss, so a typo ships
 * «notifications.agro.sprayWindow.title» as a push title and nothing
 * throws). So this EXECUTES the writer against the real catalogue and reads
 * the stored row.
 *
 * `notification.createMany` and the SSE publish are doubled; the i18n layer
 * deliberately is NOT — a mocked `translateFor` cannot report that a key is
 * missing, which is the half that fails silently.
 */
const publishFreshMock = jest.fn().mockResolvedValue(undefined);
jest.mock('@/app-layer/notifications/publish-fresh', () => ({
    publishFreshNotifications: (...args: unknown[]) => publishFreshMock(...args),
}));

import type { PrismaClient } from '@prisma/client';

import {
    AGRO_COPY_KEYS,
    AGRO_PUSH_BODY_KEYS,
    createAgroSignalNotification,
    type AgroNotificationKind,
    type AgroNotificationTarget,
} from '@/app-layer/notifications/agro';
import { renderDiseaseReason, renderSprayReason } from '@/lib/agro/reason-label';
import {
    evaluateDiseaseRisk,
    type DiseaseDay,
    type DiseaseReasonCode,
    type SprayReasonCode,
} from '@/lib/agro/rules';
import { loadMessagesFor, translateFor } from '@/lib/i18n/server-messages';
import { LOCALES } from '@/lib/i18n/locales';
import { FROST_DETAIL_KEY } from '@/app-layer/usecases/agro-signals';

const NOW = new Date('2026-06-15T09:00:00Z');

/**
 * Captures the row `createMany` was handed.
 *
 * Typed through `Pick<PrismaClient, 'notification'>` — the narrow surface
 * `createAgroSignalNotification` actually takes — via `as unknown as` rather
 * than `any`. The writer's parameter is deliberately narrow so a double needs
 * no cast to the whole client; `unknown` keeps that honest without adding an
 * `any` the lint ratchet would (rightly) charge for.
 */
type NotificationDouble = Pick<PrismaClient, 'notification'>;

function makeDb() {
    const createMany = jest.fn().mockResolvedValue({ count: 1 });
    const db = { notification: { createMany } } as unknown as NotificationDouble;
    return { db, createMany };
}

function target(over: Partial<AgroNotificationTarget> = {}): AgroNotificationTarget {
    return {
        tenantId: 'tenant-1',
        recipientUserId: 'user-1',
        locationId: 'loc-1',
        locationLabel: 'Хасково 3',
        tenantSlug: 'acme',
        locale: 'bg',
        ...over,
    };
}

async function rowFor(kind: AgroNotificationKind, over: Partial<AgroNotificationTarget> = {}) {
    const { db, createMany } = makeDb();
    await createAgroSignalNotification(db, kind, target(over), NOW);
    expect(createMany).toHaveBeenCalledTimes(1);
    return createMany.mock.calls[0][0].data[0] as { title: string; message: string };
}

describe('agro notifications are written in the recipient language', () => {
    beforeEach(() => jest.clearAllMocks());

    it('writes Bulgarian copy for a bg recipient', async () => {
        const row = await rowFor('SPRAY_WINDOW_WARNING');
        expect(row.title).toBe('Неподходящ прозорец за пръскане');
        expect(row.message).toBe('Условията днес в Хасково 3 са неподходящи за пръскане.');
    });

    it('writes English copy for an en recipient', async () => {
        const row = await rowFor('SPRAY_WINDOW_WARNING', { locale: 'en' });
        expect(row.title).toBe('Spray window unsuitable');
        expect(row.message).toBe("Today's conditions at Хасково 3 are unsuitable for spraying.");
    });

    it('uses the WITH-DETAIL body when a detail is supplied, and interpolates it', async () => {
        const detail = 'Вятърът стига 25 км/ч. Над 18 км/ч пръскането е забранено';
        const row = await rowFor('SPRAY_WINDOW_WARNING', { detail });
        expect(row.message).toBe(`Условията днес в Хасково 3 са неподходящи за пръскане — ${detail}`);
    });

    it('treats a whitespace-only detail as absent rather than rendering a dangling dash', async () => {
        const row = await rowFor('SPRAY_WINDOW_WARNING', { detail: '   ' });
        expect(row.message).toBe('Условията днес в Хасково 3 са неподходящи за пръскане.');
        expect(row.message).not.toContain('—');
    });

    it.each(['DISEASE_RISK_RAISED', 'FROST_RISK_WARNING'] as const)(
        'resolves every key for %s in both locales — no key leaks into the row',
        async (kind) => {
            for (const locale of LOCALES) {
                for (const detail of [null, 'подробност']) {
                    const row = await rowFor(kind, { locale, detail });
                    // A `translateFor` miss returns the KEY. That is the
                    // failure this assertion exists for: it ships
                    // «notifications.agro.…» as a push title, silently.
                    expect(row.title).not.toContain('notifications.agro');
                    expect(row.message).not.toContain('notifications.agro');
                    expect(row.title.trim()).not.toBe('');
                    expect(row.message).toContain('Хасково 3');
                    if (detail) expect(row.message).toContain(detail);
                }
            }
        },
    );
});

describe('the catalogue covers every key the COPY table names', () => {
    // DERIVED from the table, not a hand-written list: a fourth
    // AgroNotificationKind added without copy fails here rather than
    // shipping its key as a title.
    it.each(LOCALES)('%s carries every bell key for every kind', async (locale) => {
        const messages = await loadMessagesFor(locale);
        expect(messages).not.toBeNull();
        const keys = AGRO_COPY_KEYS;
        // 9 -> 12 for FROST_RISK_WARNING (#3077), three keys per kind over
        // four kinds. This file's own comment predicted the failure — "a
        // fourth AgroNotificationKind added without copy fails here rather
        // than shipping its key as a title" — and that is what it did.
        // 12 -> 9 when the copilot's kind was removed (#3773).
        expect(keys.length).toBe(9);
        console.log(`[agro-notification-locale] ${locale}: ${keys.length} copy keys checked`);
        for (const key of keys) {
            const value = key.split('.').reduce<unknown>(
                (node, part) =>
                    node && typeof node === 'object'
                        ? (node as Record<string, unknown>)[part]
                        : undefined,
                messages,
            );
            expect(typeof value).toBe('string');
            expect((value as string).trim()).not.toBe('');
        }
    });
});

describe('the keys NOT in AGRO_COPY_KEYS also resolve (#3077)', () => {
    /*
     * Two families sat outside the check above, and both fail toward a key
     * reaching a farmer rather than toward an error.
     *
     * `pushBodyKey` is what goes on a lock screen, and `AGRO_COPY_KEYS`
     * deliberately omits it, so a kind whose push copy was missing would have
     * pushed the dotted path itself — `translateFor` returns the key on a miss
     * and throws nothing. The `pushBodyKey` docblock already argued every kind
     * must have one; nothing enforced it.
     *
     * `FROST_DETAIL_KEY` is resolved in `agro-signals.ts` rather than by the
     * notification factory, because a frost warning is about a day that has
     * not happened and the date has to be in the sentence. A key resolved
     * outside the table is exactly the kind the table cannot vouch for.
     */
    it.each(LOCALES)('%s carries a push body for every kind', async (locale) => {
        const messages = await loadMessagesFor(locale);
        expect(AGRO_PUSH_BODY_KEYS.length).toBe(3);
        console.log(
            `[agro-notification-locale] ${locale}: ${AGRO_PUSH_BODY_KEYS.length} push-body key(s) checked`,
        );
        for (const key of AGRO_PUSH_BODY_KEYS) {
            const value = key.split('.').reduce<unknown>(
                (node, part) =>
                    node && typeof node === 'object'
                        ? (node as Record<string, unknown>)[part]
                        : undefined,
                messages,
            );
            expect(typeof value).toBe('string');
            expect((value as string).trim()).not.toBe('');
            // A push body names no block (#1999), so it interpolates nothing.
            expect(value as string).not.toMatch(/[{}]/);
        }
    });

    it.each(LOCALES)('%s renders the frost detail line with its date', async (locale) => {
        const out = await translateFor(locale, FROST_DETAIL_KEY, {
            date: '2026-04-12',
            reason: 'XYZZY',
        });
        // Not the key itself, which is what a miss returns.
        expect(out).not.toBe(FROST_DETAIL_KEY);
        expect(out).toContain('2026-04-12');
        expect(out).toContain('XYZZY');
        expect(out).not.toMatch(/[{}]/);
    });
});

describe('a reason renders as a sentence a person can read', () => {
    it('renders a spray reason with its params, per locale', async () => {
        const reason = { code: 'windUnsuitable', params: { wind: 25, limit: 18 } } as const;
        await expect(renderSprayReason('bg', reason)).resolves.toBe(
            'Вятърът стига 25 км/ч. Над 18 км/ч пръскането е забранено',
        );
        await expect(renderSprayReason('en', reason)).resolves.toBe(
            'Wind reaches 25 km/h. Above 18 km/h spraying is banned',
        );
    });

    it('writes 7.2 as the language does', async () => {
        const reason = { code: 'windCaution', params: { wind: 12, limit: 7.2 } } as const;
        await expect(renderSprayReason('bg', reason)).resolves.toContain('Над 7,2 км/ч');
        await expect(renderSprayReason('en', reason)).resolves.toContain('Above 7.2 km/h');
    });

    it('renders a disease reason with its count AFTER a label (no ICU available)', async () => {
        const reason = { code: 'consecutiveWarmWetDays', params: { days: 4 } } as const;
        await expect(renderDiseaseReason('bg', reason)).resolves.toBe(
            'Топло-влажни дни подред: 4 — благоприятни за листни болести',
        );
        await expect(renderDiseaseReason('en', reason)).resolves.toBe(
            'Consecutive warm-wet days: 4 — favourable for foliar disease',
        );
    });

    it('answers null for an absent reason and for an uncatalogued code', async () => {
        await expect(renderSprayReason('bg', undefined)).resolves.toBeNull();
        // A code added to the union without copy must not put the KEY in
        // front of a farmer — `translateFor` returns the key on a miss.
        await expect(renderSprayReason('bg', { code: 'notACode' as unknown as SprayReasonCode, params: {} })).resolves.toBeNull();
        await expect(renderDiseaseReason('bg', { code: 'notACode' as unknown as DiseaseReasonCode, params: {} })).resolves.toBeNull();
    });
});

describe('evaluateDiseaseRisk emits codes beside its English sentences', () => {
    function day(offset: number, conducive: boolean): DiseaseDay {
        return {
            date: new Date(Date.UTC(2026, 5, 15 - offset)).toISOString().slice(0, 10),
            precipMm: conducive ? 6 : 0,
            humidityMean: conducive ? 93 : 40,
            tempMeanC: conducive ? 19 : 19,
        };
    }

    it('codes a quiet spell as noSustainedWarmWet', () => {
        const out = evaluateDiseaseRisk([3, 2, 1, 0].map((o) => day(o, false)));
        expect(out.level).toBe('LOW');
        expect(out.reasonCodes).toEqual([{ code: 'noSustainedWarmWet', params: {} }]);
        // The English sentence is UNCHANGED — the AI prompt and the audit
        // row still read it.
        expect(out.reasons).toEqual(['No sustained warm-wet period']);
    });

    it('codes a run with the day count the sentence quotes', () => {
        const out = evaluateDiseaseRisk([4, 3, 2, 1, 0].map((o) => day(o, true)));
        expect(out.level).toBe('HIGH');
        expect(out.reasonCodes).toEqual([
            { code: 'consecutiveWarmWetDays', params: { days: out.maxConsecutive } },
        ]);
        expect(out.maxConsecutive).toBe(5);
        expect(out.reasons[0]).toContain('5 consecutive warm-wet days');
    });
});
