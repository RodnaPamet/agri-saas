import { NextRequest } from 'next/server';
import { checkAuthRateLimit } from '@/lib/rate-limit/authRateLimit';

describe('Auth Rate Limit Module', () => {
    let warnSpy: jest.SpyInstance;
    /** The one path under `/api/auth/` where a request is a guess (#3869). */
    const GUESSED = '/api/auth/callback/credentials';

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
        const req = new NextRequest(`http://localhost${path}`, {
            method: path === GUESSED ? 'POST' : 'GET',
        });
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
        expect(result.headers?.get('X-RateLimit-Limit')).toBe('3000');
    });

    it('blocks a high risk request after 10 tries', async () => {
        const ip = '2.2.2.2';

        // 10 successful requests
        for (let i = 0; i < 10; i++) {
            const req = createMockRequest(GUESSED, ip);
            const result = await checkAuthRateLimit(req);
            expect(result.ok).toBe(true);
        }

        // 11th should fail
        const req11 = createMockRequest(GUESSED, ip);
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
            await checkAuthRateLimit(createMockRequest(GUESSED, ip));
        }

        const highResult = await checkAuthRateLimit(createMockRequest(GUESSED, ip));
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
            await checkAuthRateLimit(createMockRequest(GUESSED, ipA));
        }

        // IP B should be fine
        const resultB = await checkAuthRateLimit(createMockRequest(GUESSED, ipB));
        expect(resultB.ok).toBe(true);
    });

    describe('the ceiling on one address', () => {
        const as = (agent: string, ip: string) => {
            const req = createMockRequest(GUESSED, ip);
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
        const req = createMockRequest(GUESSED, '6.6.6.6');
        const result = await checkAuthRateLimit(req);

        expect(result.ok).toBe(true);
        expect(result.headers).toBeUndefined();
    });

    describe('a request that carries a credential is told apart by it (#3869)', () => {
        const me = (ip: string, headers: Record<string, string>) => {
            // At construction: `req.cookies` is read once, from these.
            return checkAuthRateLimit(
                new NextRequest('http://localhost/api/auth/me', {
                    headers: { 'x-forwarded-for': ip, ...headers },
                }),
            );
        };

        it('one phone in a loop is refused and its neighbour is not', async () => {
            const ip = '8.8.0.1';
            for (let i = 0; i < 60; i++) {
                expect((await me(ip, { authorization: 'Bearer a' })).ok).toBe(true);
            }
            expect((await me(ip, { authorization: 'Bearer a' })).ok).toBe(false);
            expect((await me(ip, { authorization: 'Bearer b' })).ok).toBe(true);
        });

        it('the session cookie counts the same way, chunked or not', async () => {
            for (const [ip, name] of [
                ['8.8.0.2', '__Secure-next-auth.session-token'],
                ['8.8.0.3', '__Secure-next-auth.session-token.0'],
            ] as const) {
                for (let i = 0; i < 60; i++) await me(ip, { cookie: `${name}=mine` });
                expect((await me(ip, { cookie: `${name}=mine` })).ok).toBe(false);
                expect((await me(ip, { cookie: `${name}=theirs` })).ok).toBe(true);
            }
        });

        it('inventing one per request does not get past the address', async () => {
            let allowed = 0;
            for (let i = 0; i < 3_100; i++) {
                if ((await me('8.8.0.4', { authorization: `Bearer ${i}` })).ok) allowed++;
            }
            expect(allowed).toBe(3_000);
        });
    });

    /**
     * Every native handoff leg sits in the sign-in tier — #3155 (GETs), #3259
     * (POSTs), and #3869, which made that tier a ceiling on the address.
     *
     * Asserted through the LIMIT HEADER rather than by exhausting the bucket:
     * the header is what the tier decides.
     */
    describe('the native handoff legs are in the sign-in tier', () => {
        it.each([
            ['/api/auth/native/start', '2.0.0.1'],
            ['/api/auth/native/complete', '2.0.0.2'],
            ['/api/auth/native/adopt', '2.0.0.3'],
            ['/api/auth/native/apple', '2.0.0.4'],
            ['/api/auth/native/exchange', '2.0.0.5'],
            ['/api/auth/native/mfa', '2.0.0.6'],
            ['/api/auth/native/passkey', '2.0.0.8'],
            ['/api/auth/native/revoke', '2.0.0.7'],
        ])('%s is capped at 1,000 a minute per address', async (path, ip) => {
            const result = await checkAuthRateLimit(createMockRequest(path, ip));
            expect(result.headers?.get('X-RateLimit-Limit')).toBe('1000');
        });

        it.each([
            // Without these, one tier for everything would satisfy the cases above.
            ['/api/auth/csrf', '2.0.0.9'],
            // Enumerated legs, not a prefix match: one nobody listed lands on
            // the default, which `native-auth-legs-are-classified` reports.
            ['/api/auth/native/not-a-real-leg', '2.0.0.10'],
        ])('CONTROL — %s is not', async (path, ip) => {
            const result = await checkAuthRateLimit(createMockRequest(path, ip));
            expect(result.headers?.get('X-RateLimit-Limit')).toBe('3000');
        });
    });
});
