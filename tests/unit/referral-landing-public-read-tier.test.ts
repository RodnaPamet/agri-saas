/**
 * P11.9 — `/r/{code}` is in the public read tier.
 *
 * The referral landing is anonymous and `force-dynamic`: every view resolves
 * the code against the database and reads the inviter's published name. It
 * sat outside `PUBLIC_READ_PREFIXES`, so an anonymous caller could drive those
 * reads with no budget at all, while `/f/{handle}` — the same shape of page —
 * was held to 60/min per IP.
 */
import { isPublicPath } from '@/lib/auth/guard';
import { isPublicReadRateLimited } from '@/lib/rate-limit/publicReadRateLimit';

describe('/r/{code} and the public read tier', () => {
    it('is a public page (so the tier is the only budget it has)', () => {
        expect(isPublicPath('/r/k7q2m9xdh4')).toBe(true);
    });

    it('a GET and a HEAD of a referral landing are budgeted', () => {
        expect(isPublicReadRateLimited('GET', '/r/k7q2m9xdh4')).toBe(true);
        expect(isPublicReadRateLimited('HEAD', '/r/k7q2m9xdh4')).toBe(true);
    });

    it('CONTROL: the trailing slash keeps every /r-prefixed sibling out', () => {
        // `startsWith('/r')` would claim these real served paths.
        for (const p of ['/robots.txt', '/reset-password', '/register', '/r']) {
            expect(isPublicReadRateLimited('GET', p)).toBe(false);
        }
    });

    it('CONTROL: the beacon POST is the mutation tier’s, not this one', () => {
        expect(isPublicReadRateLimited('POST', '/r/k7q2m9xdh4')).toBe(false);
    });
});
