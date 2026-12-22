/**
 * The API-key screen exists on the platform farm only (owner ruling
 * 2026-12-22). The rule itself is enforced in `createApiKey` and
 * `verifyApiKey`; this holds the half a person sees.
 */
let mockPlatformSlug: string | undefined;
// API keys exist on the platform farm only (owner ruling 2026-12-22).
jest.mock('@/env', () => {
    const actual = jest.requireActual('@/env') as { env: Record<string, unknown> };
    return {
        env: new Proxy(actual.env, {
            get: (t, k) => (k === 'PLATFORM_TENANT_SLUG' ? mockPlatformSlug : t[k as string]),
        }),
    };
});

jest.mock('next/navigation', () => ({
    notFound: () => {
        throw new Error('NEXT_NOT_FOUND');
    },
}));

import ApiKeysLayout from '@/app/t/[tenantSlug]/(app)/admin/api-keys/layout';

const open = (tenantSlug: string) =>
    ApiKeysLayout({ children: 'the key screen', params: Promise.resolve({ tenantSlug }) });

describe('the API-key screen', () => {
    beforeEach(() => {
        mockPlatformSlug = 'platform-farm';
    });

    it('opens on the platform farm', async () => {
        await expect(open('platform-farm')).resolves.toBe('the key screen');
    });

    it('is a 404 on any other farm', async () => {
        await expect(open('some-farm')).rejects.toThrow('NEXT_NOT_FOUND');
    });

    it('is a 404 everywhere when no platform farm is configured', async () => {
        mockPlatformSlug = undefined;
        await expect(open('platform-farm')).rejects.toThrow('NEXT_NOT_FOUND');
    });
});
