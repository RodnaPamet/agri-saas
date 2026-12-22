/**
 * Proof that a farm controls an email domain it lists for its identity
 * provider: a TXT record only whoever runs the domain's DNS can publish.
 *
 * The value is derived rather than stored: an HMAC over the farm and the
 * domain, so one farm's record proves nothing for another. It is not a secret
 * once published. Rotating `AUTH_SECRET` changes it, which matters only to a
 * record published and not yet checked; a proved domain stays proved.
 */
import { createHmac } from 'node:crypto';
import { Resolver } from 'node:dns/promises';

import { env } from '@/env';

export interface SsoDomainRecord {
    domain: string;
    host: string;
    value: string;
}

export function ssoDomainRecord(tenantId: string, domain: string): SsoDomainRecord {
    const secret = env.AUTH_SECRET;
    if (!secret) throw new Error('AUTH_SECRET is required to derive a domain record');
    // Domain-separated, as the flow binding does with the same secret.
    const key = createHmac('sha256', secret).update('agrent/sso-domain-proof/v1').digest();
    const tag = createHmac('sha256', key).update(JSON.stringify([tenantId, domain])).digest('base64url');
    return { domain, host: `_agrent-sso.${domain}`, value: `agrent-sso=${tag}` };
}

/** False for a missing record and for a lookup that failed: neither is proof. */
export async function isSsoDomainProved(tenantId: string, domain: string): Promise<boolean> {
    const { host, value } = ssoDomainRecord(tenantId, domain);
    const resolver = new Resolver({ timeout: 2_000, tries: 2 });
    try {
        // A long TXT value arrives in chunks.
        return (await resolver.resolveTxt(host)).some((chunks) => chunks.join('').trim() === value);
    } catch {
        return false;
    }
}
