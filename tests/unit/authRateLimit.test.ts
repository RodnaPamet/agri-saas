import { NextRequest } from 'next/server';
import { checkAuthRateLimit } from '@/lib/rate-limit/authRateLimit';

describe('Auth Rate Limit Module', () => {
    let warnSpy: jest.SpyInstance;

    beforeEach(() => {
        // Force the environment to memory mode for testing
        process.env.RATE_LIMIT_ENABLED = '1';
        process.env.RATE_LIMIT_MODE = 'memory';
        // Ensure rate limiting is NOT skipped (AUTH_TEST_MODE bypasses rate limiting)
        delete process.env.AUTH_TEST_MODE;
        // Several tests deliberately exceed the limit to verify blocking; silence
        // the expected structured warn so it doesn't pollute test output.
        warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
    });

    afterEach(() => {
        warnSpy.mockRestore();
    });

    function createMockRequest(path: string, ip: string = '127.0.0.1') {
        const req = new NextRequest(`http://localhost${path}`);
        // Mocking IP directly isn't possible on NextRequest, so we mock headers
        req.headers.set('x-forwarded-for', ip);
        req.headers.set('user-agent', 'test-agent');
        return req;
    }

    it('allows a low risk request and returns headers', async () => {
        const req = createMockRequest('/api/auth/csrf', '1.1.1.1');
        const result = await checkAuthRateLimit(req);

        expect(result.ok).toBe(true);
        expect(result.headers).toBeDefined();
        expect(result.headers?.get('X-RateLimit-Limit')).toBe('60');
    });

    it('blocks a high risk request after 10 tries', async () => {
        const ip = '2.2.2.2';

        // 10 successful requests
        for (let i = 0; i < 10; i++) {
            const req = createMockRequest('/api/auth/signin', ip);
            const result = await checkAuthRateLimit(req);
            expect(result.ok).toBe(true);
        }

        // 11th should fail
        const req11 = createMockRequest('/api/auth/signin', ip);
        const result11 = await checkAuthRateLimit(req11);

        expect(result11.ok).toBe(false);
        expect(result11.response).toBeDefined();

        // Check 429 response formatting
        expect(result11.response?.status).toBe(429);
        const data = await result11.response?.json();
        expect(data.error).toBe('RATE_LIMITED');
        expect(data.retryAfterSeconds).toBeGreaterThan(0);

        const headers = result11.response?.headers;
        expect(headers?.get('Retry-After')).toBeDefined();
    });

    it('isolates tiers: exhausting high risk does not exhaust low risk', async () => {
        const ip = '3.3.3.3';

        // Exhaust High risk
        for (let i = 0; i < 11; i++) {
            await checkAuthRateLimit(createMockRequest('/api/auth/signin', ip));
        }

        const highResult = await checkAuthRateLimit(createMockRequest('/api/auth/signin', ip));
        expect(highResult.ok).toBe(false);

        // Low risk should still be fine
        const lowResult = await checkAuthRateLimit(createMockRequest('/api/auth/csrf', ip));
        expect(lowResult.ok).toBe(true);
    });

    it('isolates IPs: exhausting limit for IP A does not affect IP B', async () => {
        const ipA = '4.4.4.4';
        const ipB = '5.5.5.5';

        // Exhaust High risk for IP A
        for (let i = 0; i < 11; i++) {
            await checkAuthRateLimit(createMockRequest('/api/auth/signin', ipA));
        }

        // IP B should be fine
        const resultB = await checkAuthRateLimit(createMockRequest('/api/auth/signin', ipB));
        expect(resultB.ok).toBe(true);
    });

    describe('the ceiling on one address', () => {
        const as = (agent: string, ip: string) => {
            const req = createMockRequest('/api/auth/signin', ip);
            req.headers.set('user-agent', agent);
            return checkAuthRateLimit(req);
        };

        it('holds however many User-Agents one address presents', async () => {
            let allowed = 0;
            for (let i = 0; i < 1000; i++) {
                if ((await as(`agent-${i}`, '7.7.7.1')).ok) allowed++;
            }
            // Ten clients' worth, not one: the address may be a carrier's.
            expect(allowed).toBe(100);
            // Control: another address is untouched.
            expect((await as('agent-0', '7.7.7.2')).ok).toBe(true);
        });

        it('is not spent by one client stuck retrying', async () => {
            for (let i = 0; i < 500; i++) await as('stuck', '7.7.7.3');
            expect((await as('neighbour', '7.7.7.3')).ok).toBe(true);
        });
    });

    it('disables completely if RATE_LIMIT_ENABLED is 0', async () => {
        process.env.RATE_LIMIT_ENABLED = '0';
        const req = createMockRequest('/api/auth/signin', '6.6.6.6');
        const result = await checkAuthRateLimit(req);

        expect(result.ok).toBe(true);
        expect(result.headers).toBeUndefined();
    });

    /**
     * Every native handoff leg sits in the 'high' tier — #3155 (GETs), #3259
     * (POSTs).
     *
     * The GETs used to declare `rateLimit: { config: LOGIN_LIMIT }` in
     * `withApiErrorHandling`, which `resolveRateLimitScope` discards for any
     * non-mutation method, so the control never ran and the effective limit
     * was this module's DEFAULT 'low' tier — 60/min, the tier whose own
     * comment says it is meant for `/csrf` and `/providers`, "getters that
     * leak nothing". `complete` and `adopt` consume single-use server-held
     * tokens, so they are not that.
     *
     * The four POSTs declared the SAME preset, and for a POST it executes —
     * 10 per 15 minutes with a 15-minute lockout, keyed on IP alone for an
     * unauthenticated caller, so one carrier NAT egress could be locked out
     * of signing in. They are on this tier now and carry no preset.
     *
     * Asserted through the LIMIT HEADER rather than by exhausting the bucket:
     * the header is what the tier decides, and a test that spent 10 requests
     * per path would be slow and would couple to the window.
     */
    describe('the native handoff legs are high-tier (#3155, #3259)', () => {
        it.each([
            ['/api/auth/native/start', '2.0.0.1'],
            ['/api/auth/native/complete', '2.0.0.2'],
            ['/api/auth/native/adopt', '2.0.0.3'],
            ['/api/auth/native/apple', '2.0.0.4'],
            ['/api/auth/native/exchange', '2.0.0.5'],
            ['/api/auth/native/mfa', '2.0.0.6'],
            ['/api/auth/native/revoke', '2.0.0.7'],
        ])('%s is capped at 10/min', async (path, ip) => {
            const result = await checkAuthRateLimit(createMockRequest(path, ip));
            expect(result.headers?.get('X-RateLimit-Limit')).toBe('10');
        });

        it('CONTROL — a leak-nothing getter is still 60/min, so the tier is not global', async () => {
            // Without this, classifying EVERYTHING as high would satisfy the
            // seven cases above. It is the load-bearing control now that the
            // whole `/api/auth/native/` directory is high-tier: a change to a
            // bare prefix match, or to an unconditional `return 'high'`, is
            // invisible to every case above and fails here.
            const result = await checkAuthRateLimit(createMockRequest('/api/auth/csrf', '2.0.0.9'));
            expect(result.headers?.get('X-RateLimit-Limit')).toBe('60');
        });

        it('CONTROL — a sibling path that is not a leg does NOT inherit the tier', async () => {
            // The legs are enumerated rather than prefix-matched so a new one
            // is classified by somebody (`native-auth-legs-are-classified`
            // fails until it is listed). This pins the consequence: a path
            // under the same directory that nobody listed is not silently
            // throttled at 10/min, and is not silently excused either — it
            // lands on the default tier, which is what the guard reports.
            const result = await checkAuthRateLimit(
                createMockRequest('/api/auth/native/not-a-real-leg', '2.0.0.10'),
            );
            expect(result.headers?.get('X-RateLimit-Limit')).toBe('60');
        });
    });
});
