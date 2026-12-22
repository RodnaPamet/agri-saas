/**
 * The profile-image upload carries the image-upload budget — #3802.
 *
 * Every upload is a scan, a decode and two re-encodes, and nothing deletes
 * what it stores, so the default 60/min mutation budget (a budget for JSON
 * writes) is the wrong one. Asserted on the options the ROUTE MODULE hands
 * `withApiErrorHandling` when it is evaluated, rather than on its text, so a
 * wrapper that dropped the option or a second export without it is caught.
 */
const captured: Array<{ rateLimit?: unknown } | undefined> = [];
jest.mock('@/lib/errors/api', () => {
    const actual = jest.requireActual('@/lib/errors/api');
    return {
        ...actual,
        withApiErrorHandling: (handler: unknown, options?: { rateLimit?: unknown }) => {
            captured.push(options);
            return actual.withApiErrorHandling(handler, options);
        },
    };
});

import { SOCIAL_MEDIA_UPLOAD_LIMIT, API_MUTATION_LIMIT } from '@/lib/security/rate-limit';
import { POST } from '@/app/api/t/[tenantSlug]/farm-brand/media/route';

it('wraps POST with SOCIAL_MEDIA_UPLOAD_LIMIT in its own scope', () => {
    expect(typeof POST).toBe('function');
    expect(captured).toHaveLength(1);
    expect(captured[0]?.rateLimit).toEqual({ config: SOCIAL_MEDIA_UPLOAD_LIMIT, scope: 'farm-media-upload' });
    // The control: it is genuinely tighter than the default it replaces.
    expect(SOCIAL_MEDIA_UPLOAD_LIMIT.maxAttempts / SOCIAL_MEDIA_UPLOAD_LIMIT.windowMs).toBeLessThan(
        API_MUTATION_LIMIT.maxAttempts / API_MUTATION_LIMIT.windowMs,
    );
});
