import { acceptedInviteDestination, acceptedInvitePath } from '@/lib/invites/accepted';

const roundTrip = (joined: Parameters<typeof acceptedInvitePath>[0]) =>
    acceptedInviteDestination(
        Object.fromEntries(new URL(acceptedInvitePath(joined), 'http://localhost').searchParams),
    );

it('names the farm or organization that was joined', () => {
    expect(roundTrip({ farm: 'ferma-ivanov' })).toBe('/t/ferma-ivanov/dashboard');
    expect(roundTrip({ org: 'acme-org' })).toBe('/org/acme-org');
});

it.each([
    [{}],
    [{ farm: '' }],
    [{ farm: '..' }],
    [{ farm: '//example.test' }],
    [{ farm: 'a/b' }],
    [{ org: 'https://example.test' }],
    [{ org: 'a?next=b' }],
    [{ farm: ['a', 'b'] }],
    [{ next: '/t/farm/dashboard' }],
])('answers null for %j', (query) => {
    expect(acceptedInviteDestination(query as { farm?: unknown })).toBeNull();
});
