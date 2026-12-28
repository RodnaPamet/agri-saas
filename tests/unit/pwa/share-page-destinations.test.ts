/**
 * Which destinations a shared photo is offered in a farm (#3684, #3685): the
 * REAL page, asked for each person the rules tell apart. A choice whose write
 * would be refused must not be shown.
 */
const flags = new Set<string>();
const modules = new Set<string>();
const restricted = { value: false };
const person = { canWrite: true, knowledge: true };

jest.mock('@/app-layer/context', () => ({
    getTenantCtx: async () => ({
        userId: 'u1',
        tenantId: 't1',
        permissions: { canWrite: person.canWrite },
        appPermissions: { knowledge: { view: person.knowledge } },
    }),
}));
jest.mock('@/lib/feature-flags', () => ({ isFeatureEnabled: async (key: string) => flags.has(key) }));
jest.mock('@/app-layer/usecases/modules', () => ({
    isModuleAvailable: async (_ctx: unknown, key: string) => modules.has(key),
}));
jest.mock('@/lib/billing/entitlements', () => ({
    getPastDueState: async () => ({ restricted: restricted.value }),
}));
jest.mock('@/app-layer/ai/photo-hint-availability', () => ({ photoHintReaderAvailable: () => true }));
jest.mock('@/lib/security/permission-middleware', () => ({
    hasPermission: (p: { knowledge: { view: boolean } }) => p.knowledge.view,
}));
jest.mock('@/app/t/[tenantSlug]/(app)/share/ShareClient', () => ({ ShareClient: function ShareClient() { return null; } }));
jest.mock('@/components/pwa/ShareUnavailable', () => ({ ShareUnavailable: function ShareUnavailable() { return null; } }));

import TenantSharePage from '@/app/t/[tenantSlug]/(app)/share/page';

async function offered(): Promise<Record<string, unknown> & { page: string }> {
    const el = (await TenantSharePage({
        params: Promise.resolve({ tenantSlug: 'acme' }),
        searchParams: Promise.resolve({}),
    })) as { type: { name: string }; props: Record<string, unknown> };
    return { page: el.type.name, ...el.props };
}

beforeEach(() => {
    flags.clear();
    ['pwa.app-integration', 'ai.photo-hint', 'social.channels'].forEach((f) => flags.add(f));
    modules.clear();
    modules.add('JOURNAL');
    restricted.value = false;
    Object.assign(person, { canWrite: true, knowledge: true });
});

it('CONTROL: a person with everything is offered everything', async () => {
    expect(await offered()).toMatchObject({ page: 'ShareClient', photoHint: { available: true }, diary: true, channels: true });
});

it('offers nothing at all while pwa.app-integration is off', async () => {
    flags.delete('pwa.app-integration');
    expect((await offered()).page).toBe('ShareUnavailable');
});

it.each([
    ['may not write', () => { person.canWrite = false; }],
    ['has the diary switched off', () => { modules.clear(); }],
    ['is too far behind on payment to add entries', () => { restricted.value = true; }],
])('does not offer the diary where the person or farm %s', async (_why, change) => {
    change();
    expect(await offered()).toMatchObject({ page: 'ShareClient', diary: false, photoHint: { available: true } });
});

it('does not offer the hint without its flag, and still offers the diary', async () => {
    flags.delete('ai.photo-hint');
    expect(await offered()).toMatchObject({ photoHint: null, diary: true });
});

it('does not ask about channels while they are off for this person', async () => {
    flags.delete('social.channels');
    expect(await offered()).toMatchObject({ channels: false, diary: true });
});

it('offers channels to a person who may not write in the farm: they are theirs, not the farm\'s', async () => {
    person.canWrite = false;
    modules.clear();
    expect(await offered()).toMatchObject({ channels: true, diary: false });
});
