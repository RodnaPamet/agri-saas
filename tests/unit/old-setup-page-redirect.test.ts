/**
 * `/t/{farm}/onboarding`, the old setup page's address, opens the farm's start
 * page (#3924). The Edge's half for a machine operator, who has no such page,
 * is in `operator-lockdown-enforced.test.ts`.
 */
const redirect = jest.fn((to: string) => {
    throw new Error(`NEXT_REDIRECT ${to}`);
});
jest.mock('next/navigation', () => ({ redirect: (to: string) => redirect(to) }));

import OldSetupPage from '@/app/t/[tenantSlug]/(app)/onboarding/page';

it.each(['zemya', 'drugo-stopanstvo'])('sends a member of %s to that farm\'s dashboard', async (tenantSlug) => {
    await expect(OldSetupPage({ params: Promise.resolve({ tenantSlug }) }))
        .rejects.toThrow(`NEXT_REDIRECT /t/${tenantSlug}/dashboard`);
});
