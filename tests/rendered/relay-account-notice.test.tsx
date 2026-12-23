/** Who is told «вече имате профил?» (#3741): a new relay account, nobody else. */
import { render, screen } from '@testing-library/react';

const findUnique = jest.fn();
jest.mock('@/lib/prisma', () => ({ prisma: { user: { findUnique: (...a: unknown[]) => findUnique(...a) } } }));
jest.mock('next-intl/server', () => ({
    getTranslations: async () => (key: string) => `relay.${key}`,
}));

import { RelayAccountNotice } from '@/components/auth/RelayAccountNotice';

const show = async (row: object | null) => {
    findUnique.mockResolvedValue(row);
    render(<>{await RelayAccountNotice({ userId: 'u' })}</>);
};

it('is shown to a relay account in no farm', async () => {
    await show({ isPrivateRelay: true, _count: { tenantMemberships: 0 } });
    expect(screen.getByText('relay.body')).toBeInTheDocument();
});

it.each([
    ['a relay account in a farm', { isPrivateRelay: true, _count: { tenantMemberships: 1 } }],
    ['an ordinary address', { isPrivateRelay: false, _count: { tenantMemberships: 0 } }],
    ['an account whose address kind is unknown', { isPrivateRelay: null, _count: { tenantMemberships: 0 } }],
    ['nobody', null],
])('is not shown to %s', async (_who, row) => {
    await show(row);
    expect(screen.queryByText('relay.body')).not.toBeInTheDocument();
});
