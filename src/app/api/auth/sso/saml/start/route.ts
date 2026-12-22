import { NextRequest, NextResponse } from 'next/server';
import prisma from '@/lib/prisma';
import { signInConfigOf } from '@/lib/security/sso-provider-config';
import { SamlConfigSchema } from '@/app-layer/schemas/sso-config.schemas';
import {
    buildSamlInstance,
    generateAuthnRequest,
    newSamlRequestId,
    type SamlRelayState,
} from '@/lib/security/saml-client';
import { ssoLog, generateSsoRequestId } from '@/lib/security/sso-logging';
import { env } from '@/env';
import { secureCookiesEnabled } from '@/lib/auth/secure-cookies';
import {
    SSO_FLOW_COOKIE,
    safeReturnTo,
    sealSsoFlow,
    ssoFlowCookieOptions,
} from '@/lib/security/sso-flow-binding';
import { withApiErrorHandling } from '@/lib/errors/api';
import {
    badRequest,
    notFound,
    codedNotFound,
    configurationError,
    externalServiceError,
} from '@/lib/errors/types';
import { assertTenantSsoEnabled } from '@/lib/auth/tenant-sso-availability';

export const dynamic = 'force-dynamic';

/**
 * GET /api/auth/sso/saml/start?tenant=<tenantSlug>&provider=<providerId>&returnTo=<path>
 *
 * Initiates the SAML 2.0 SSO flow:
 * 1. Resolves tenant by slug
 * 2. Loads enabled SAML provider config
 * 3. Builds a SAML AuthnRequest
 * 4. Encodes tenant context in RelayState
 * 5. Redirects to IdP's SSO endpoint
 *
 * Epic E — Standardized error contract via withApiErrorHandling.
 */
export const GET = withApiErrorHandling(async (req: NextRequest) => {
    // Tenant SSO is turned off (owner ruling 2026-11-18); dormant, not
    // removed. See @/lib/auth/tenant-sso-availability.
    await assertTenantSsoEnabled();
    const requestId = generateSsoRequestId();
    const { searchParams } = req.nextUrl;
    const tenantSlug = searchParams.get('tenant');
    const providerId = searchParams.get('provider');
    // Same-origin relative paths only (#3205).
    const returnTo = safeReturnTo(searchParams.get('returnTo'));

    // ── Validate params ──
    if (!tenantSlug || !providerId) {
        throw badRequest('Missing required parameters: tenant and provider');
    }

    // ── Resolve tenant ──
    const tenant = await prisma.tenant.findUnique({
        where: { slug: tenantSlug },
        select: { id: true, slug: true },
    });

    if (!tenant) {
        throw codedNotFound('TENANT_NOT_FOUND', 'Tenant not found');
    }

    // ── Load provider config ──
    const provider = await prisma.tenantIdentityProvider.findFirst({
        where: {
            id: providerId,
            tenantId: tenant.id,
            isEnabled: true,
            type: 'SAML',
        },
    });

    if (!provider) {
        throw notFound('SAML provider not found or not enabled');
    }

    // ── Parse SAML config ──
    const configResult = SamlConfigSchema.safeParse(signInConfigOf(provider));
    if (!configResult.success) {
        ssoLog('error', 'Invalid SAML configuration', {
            requestId, tenantSlug, providerType: 'SAML',
            providerId: provider.id, stage: 'config_load',
        });
        throw configurationError('SSO configuration error');
    }
    const samlConfig = configResult.data;

    if (!samlConfig.ssoUrl || !samlConfig.entityId || !samlConfig.certificate) {
        // The schema also accepts a metadataUrl alone, which nothing fetches yet.
        ssoLog('error', 'SAML config missing ssoUrl, entityId or certificate', {
            tenantSlug, providerType: 'SAML', providerId: provider.id, stage: 'config_load',
        });
        throw configurationError('SAML configuration incomplete — ssoUrl, entityId and certificate required');
    }

    // ── Build SAML instance ──
    const baseUrl = env.APP_URL || req.nextUrl.origin;
    const callbackUrl = `${baseUrl}/api/auth/sso/saml/callback`;
    const spIssuer = `${baseUrl}/saml/metadata/${tenant.slug}`;

    // The request ID travels in the bound cookie, so the callback can require
    // a response to the request THIS browser sent.
    const samlRequestId = newSamlRequestId();
    const saml = buildSamlInstance(samlConfig, callbackUrl, spIssuer, {
        providerId: provider.id,
        requestId: samlRequestId,
    });

    // ── RelayState is a random token; the context is in a bound cookie (#3205) ──
    const { state: relayState, cookie: flowCookie } = sealSsoFlow<SamlRelayState>({
        tenantSlug: tenant.slug,
        providerId: provider.id,
        returnTo,
        requestId: samlRequestId,
    });

    // ── Generate AuthnRequest and redirect ──
    try {
        const redirectUrl = await generateAuthnRequest(saml, relayState);
        ssoLog('info', 'SAML AuthnRequest generated, redirecting to IdP', {
            requestId, tenantSlug: tenant.slug, providerType: 'SAML',
            providerId: provider.id, stage: 'redirect',
        });
        const response = NextResponse.redirect(redirectUrl);
        // The IdP answers with a cross-site POST, hence `crossSitePost`.
        response.cookies.set(
            SSO_FLOW_COOKIE,
            flowCookie,
            ssoFlowCookieOptions({ crossSitePost: true, secure: secureCookiesEnabled() }),
        );
        return response;
    } catch (err) {
        ssoLog('error', 'AuthnRequest generation failed', {
            requestId, tenantSlug: tenant.slug, providerType: 'SAML',
            providerId: provider.id, stage: 'authn_request',
            meta: { error: (err as Error).message },
        });
        throw externalServiceError('Failed to initiate SAML authentication');
    }
});
