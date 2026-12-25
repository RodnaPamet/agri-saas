/**
 * A list page opened or reloaded with a filter in its address.
 *
 * The diary, the machines and the articles gave the text of a filter to a query
 * that takes a list, and the page failed. A mocked database accepts either, so
 * the pages run here against the real one.
 */
import type { ReactElement } from 'react';

import AssetsPage from '@/app/t/[tenantSlug]/(app)/assets/page';
import JournalPage from '@/app/t/[tenantSlug]/(app)/journal/page';
import KnowledgePage from '@/app/t/[tenantSlug]/(app)/knowledge/page';
import * as asset from '@/app-layer/usecases/asset';
import * as journal from '@/app-layer/usecases/journal';
import * as knowledge from '@/app-layer/usecases/knowledge';
import prisma from '@/lib/prisma';

import { makeRequestContext } from '../helpers/make-context';
import { DB_AVAILABLE } from './db-helper';

// A farm that does not exist: the query is what is under test, not its rows.
const mockCtx = makeRequestContext('OWNER', { tenantId: 'filtered-pages-no-such-farm' });
jest.mock('@/app-layer/context', () => ({ getTenantCtx: async () => mockCtx }));
jest.mock('next-intl/server', () => ({ getTranslations: async () => (key: string) => key }));
jest.mock('@/app-layer/usecases/modules', () => ({ getEnabledModules: async () => [] }));
jest.mock('@/lib/feature-flags', () => ({ isFeatureEnabled: async () => false }));
jest.mock('@/app/t/[tenantSlug]/(app)/assets/AssetsClient', () => ({ AssetsClient: () => null }));
jest.mock('@/app/t/[tenantSlug]/(app)/journal/JournalClient', () => ({ JournalClient: () => null }));
jest.mock('@/app/t/[tenantSlug]/(app)/knowledge/KnowledgeClient', () => ({ KnowledgeClient: () => null }));

type Page = (props: {
    params: Promise<{ tenantSlug: string }>;
    searchParams: Promise<Record<string, string>>;
}) => Promise<ReactElement>;

const open = (page: Page, search: string) =>
    page({
        params: Promise.resolve({ tenantSlug: 'farm' }),
        searchParams: Promise.resolve(Object.fromEntries(new URLSearchParams(search))),
    });

/** The filters handed to the browser, wherever the page puts its list. */
const initialFilters = (page: ReactElement): unknown => {
    const props = page.props as { initialFilters?: unknown; children?: ReactElement };
    return props.initialFilters ?? (props.children && initialFilters(props.children));
};

(DB_AVAILABLE ? describe : describe.skip)('a list page with a filter in its address', () => {
    const listEntries = jest.spyOn(journal, 'listLogEntriesPaginated');
    const listAssets = jest.spyOn(asset, 'listAssets');
    const listArticles = jest.spyOn(knowledge, 'listArticles');
    afterAll(() => prisma.$disconnect());

    it('the diary', async () => {
        await open(JournalPage, 'type=HARVEST,SEEDING&status=DONE&crop=wheat&occurredFrom=2026-11-01');
        expect(listEntries).toHaveBeenLastCalledWith(mockCtx, expect.objectContaining({
            filters: expect.objectContaining({
                type: ['HARVEST', 'SEEDING'], status: ['DONE'], crop: ['wheat'], occurredFrom: '2026-11-01',
            }),
        }));
    });

    it('the machines', async () => {
        await open(AssetsPage, 'type=TRACTOR&status=ACTIVE');
        expect(listAssets).toHaveBeenLastCalledWith(mockCtx, expect.objectContaining({
            type: ['TRACTOR'], status: ['ACTIVE'],
        }));
    });

    it('the articles', async () => {
        await open(KnowledgePage, 'status=PUBLISHED&category=soil');
        expect(listArticles).toHaveBeenLastCalledWith(mockCtx, expect.objectContaining({
            status: ['PUBLISHED'], category: ['soil'],
        }));
    });

    it('opens on a value that cannot be read, and does not claim to have used it', async () => {
        const page = await open(JournalPage, 'type=NO_SUCH&occurredTo=yesterday&q=wheat');
        expect(initialFilters(page)).toEqual({ q: 'wheat' });
    });
});
