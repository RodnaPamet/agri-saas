/**
 * The one place a farm identity provider's configuration is split, joined and
 * shown.
 *
 * `configJson` once held the OIDC client secret in the clear, and each API verb
 * decided for itself whether to mask it; two of three did not. Now the secret
 * lives encrypted in `secretEncrypted`, the usecases return
 * {@link SsoProviderView} rather than a row, and only the sign-in routes read
 * the secret back, through {@link signInConfigOf}.
 */
import type { TenantIdentityProvider } from '@prisma/client';
import { decryptField, encryptField } from '@/lib/security/encryption';
import { ssoDomainRecord, type SsoDomainRecord } from '@/lib/security/sso-domain-proof';
import { SSO_SECRET_MASK, SSO_MASKED_KEYS } from '@/lib/security/sso-secret-mask';

type Config = Record<string, unknown>;

/** What any caller outside sign-in may see of a provider. An explicit list, so
 *  a column added to the model is not exposed by being added. */
export interface SsoProviderView {
    id: string;
    tenantId: string;
    type: TenantIdentityProvider['type'];
    name: string;
    isEnabled: boolean;
    /** @deprecated Always false: the setting was removed because no sign-in ever
     *  read it. Kept so a client that decodes the field still can. */
    isEnforced: false;
    emailDomains: string[];
    verifiedDomains: string[];
    /** Listed domains not proved yet, with the DNS record that proves each. */
    pendingDomains: SsoDomainRecord[];
    configJson: Config;
    createdAt: Date;
    updatedAt: Date;
}

function configOf(provider: Pick<TenantIdentityProvider, 'configJson'>): Config {
    const raw = provider.configJson;
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...(raw as Config) } : {};
}

export function toSsoProviderView(provider: TenantIdentityProvider): SsoProviderView {
    const config = configOf(provider);
    if (provider.secretEncrypted) config.clientSecret = SSO_SECRET_MASK;
    for (const key of SSO_MASKED_KEYS) {
        if (config[key]) config[key] = SSO_SECRET_MASK;
    }
    return {
        id: provider.id,
        tenantId: provider.tenantId,
        type: provider.type,
        name: provider.name,
        isEnabled: provider.isEnabled,
        isEnforced: false,
        emailDomains: provider.emailDomains,
        verifiedDomains: provider.verifiedDomains,
        pendingDomains: provider.emailDomains
            .filter((d) => !provider.verifiedDomains.includes(d))
            .map((d) => ssoDomainRecord(provider.tenantId, d)),
        configJson: config,
        createdAt: provider.createdAt,
        updatedAt: provider.updatedAt,
    };
}

/**
 * The configuration a sign-in uses, with the secret in it. Never return it.
 * A row saved before the column existed still has the secret in `configJson`.
 */
export function signInConfigOf(
    provider: Pick<TenantIdentityProvider, 'configJson' | 'secretEncrypted'>,
): Config {
    const config = configOf(provider);
    if (provider.secretEncrypted) config.clientSecret = decryptField(provider.secretEncrypted);
    return config;
}

/**
 * A value the form shows masked comes back masked, or is left out: both mean
 * "unchanged", so the stored value is carried over. Without this, saving a
 * form that was loaded from the API replaced the secret with the mask.
 */
export function withStoredSecrets(
    submitted: Config,
    existing: Pick<TenantIdentityProvider, 'configJson' | 'secretEncrypted'> | null,
): Config {
    const stored = existing ? signInConfigOf(existing) : {};
    const merged = { ...submitted };
    for (const key of SSO_MASKED_KEYS) {
        const value = merged[key];
        if (value !== undefined && value !== '' && value !== SSO_SECRET_MASK) continue;
        delete merged[key];
        if (stored[key]) merged[key] = stored[key];
    }
    return merged;
}

/** Splits a full configuration into what each column stores. */
export function toStoredConfig(config: Config): { configJson: Config; secretEncrypted: string | null } {
    const { clientSecret, ...configJson } = config;
    return {
        configJson,
        secretEncrypted: typeof clientSecret === 'string' && clientSecret ? encryptField(clientSecret) : null,
    };
}
