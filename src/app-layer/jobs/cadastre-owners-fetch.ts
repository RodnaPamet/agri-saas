/**
 * One settlement's КАИС ownership register, fetched off the request path.
 *
 * Queued by the parcel «i» page and by linking a parcel to a cadastral number
 * (`requestCadastreOwners`). A register is a download of up to 64 MB plus a
 * parse, so it runs on the cadastre queue, whose worker concurrency bounds how
 * many run at once across the deployment, and never in the web container.
 *
 * No tenant: `CadastreOwner` is global open data, and the payload is the
 * ЕКАТТЕ alone.
 *
 * @module app-layer/jobs/cadastre-owners-fetch
 */
import { runJob } from '@/lib/observability/job-runner';
import { logger } from '@/lib/observability/logger';
import { CadastreOpenDataError } from '@/lib/cadastre/opendata-client';
import {
    clearSettlementFailure,
    recordSettlementFailure,
    releaseSettlementFetch,
} from '@/lib/cadastre/lookup-state';
import { fetchAndStoreCadastreOwners, ownersFetchKey } from '../usecases/cadastre-owners';
import type { CadastreOwnersFetchPayload } from './types';

export async function runCadastreOwnersFetch({ ekatte }: CadastreOwnersFetchPayload): Promise<{ stored: number }> {
    return runJob('cadastre-owners-fetch', async () => {
        if (!/^\d{5}$/.test(ekatte)) throw new Error('cadastre-owners-fetch: ЕКАТТЕ must be five digits');
        const key = ownersFetchKey(ekatte);
        try {
            const outcome = await fetchAndStoreCadastreOwners(ekatte);
            const stored = outcome.status === 'stored' ? outcome.count + outcome.privateParcels : 0;
            // A register that yields nobody leaves no row to be "fresh", so it
            // would be fetched again on every look. Held off like a failure.
            if (outcome.status === 'stored' && stored === 0) await recordSettlementFailure(key, 'empty-register');
            else await clearSettlementFailure(key);
            return { stored };
        } catch (err) {
            // Not a failure: the folder map is still being built, and the next
            // look asks again.
            if (err instanceof CadastreOpenDataError && err.code === 'map_pending') return { stored: 0 };
            logger.warn('cadastre.owners_fetch_failed', {
                component: 'cadastre-owners',
                ekatte,
                error: err instanceof Error ? err.message : String(err),
            });
            // Before the release below, as `lookup-state` requires.
            await recordSettlementFailure(key, 'fetch-failed');
            throw err;
        } finally {
            await releaseSettlementFetch(key);
        }
    });
}
