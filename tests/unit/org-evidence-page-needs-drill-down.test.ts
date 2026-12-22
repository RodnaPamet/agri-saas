/**
 * The organisation's evidence page is for org admins, like the API's
 * `evidence` view. A portfolio-only member gets the not-found page, and
 * nothing is read for them.
 */
const getOrgCtx = jest.fn();
jest.mock('@/app-layer/context', () => ({ getOrgCtx: (...a: unknown[]) => getOrgCtx(...a) }));

const listOverdueEvidenceAcrossOrg = jest.fn();
jest.mock('@/app-layer/usecases/portfolio', () => ({
    listOverdueEvidenceAcrossOrg: (...a: unknown[]) => listOverdueEvidenceAcrossOrg(...a),
}));
jest.mock('@/app/org/[orgSlug]/(app)/evidence/EvidenceTable', () => ({ EvidenceTable: () => null }));

import OrgEvidencePage from '@/app/org/[orgSlug]/(app)/evidence/page';

const open = (canDrillDown: boolean) => {
    getOrgCtx.mockResolvedValue({ organizationId: 'org-1', permissions: { canViewPortfolio: true, canDrillDown } });
    return OrgEvidencePage({
        params: Promise.resolve({ orgSlug: 'sintetichna' }),
        searchParams: Promise.resolve({}),
    });
};

beforeEach(() => {
    jest.clearAllMocks();
    listOverdueEvidenceAcrossOrg.mockResolvedValue({ rows: [], nextCursor: null });
});

it('answers not-found to a member who may not drill down, before reading anything', async () => {
    await expect(open(false)).rejects.toMatchObject({ digest: expect.stringContaining('404') });
    expect(listOverdueEvidenceAcrossOrg).not.toHaveBeenCalled();
});

it('renders for an org admin', async () => {
    await expect(open(true)).resolves.toBeTruthy();
    expect(listOverdueEvidenceAcrossOrg).toHaveBeenCalledTimes(1);
});
