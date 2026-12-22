# Enterprise SSO — Configuration & Operations Guide

## Architecture

```
┌───────────────────────────────────────────────────────┐
│                    Login Page                          │
│  [Sign in with SSO] ──► resolves tenant + provider    │
└────────────┬─────────────────────┬────────────────────┘
             │ OIDC                │ SAML 2.0
             ▼                    ▼
┌─────────────────────┐  ┌─────────────────────────────┐
│ /api/auth/sso/oidc/ │  │ /api/auth/sso/saml/         │
│   start → callback  │  │   start → callback (ACS)    │
│   PKCE + nonce      │  │   AuthnRequest + XML-DSig   │
└──────────┬──────────┘  └──────────┬──────────────────┘
           │                        │
           ▼                        ▼
┌────────────────────────────────────────────────────────┐
│              linkExternalIdentity()                     │
│  Domain validation → Existing link check →              │
│  Email match → JIT provisioning (if enabled)            │
└────────────────────────┬───────────────────────────────┘
                         ▼
┌────────────────────────────────────────────────────────┐
│              JWT Session Creation                       │
│  Auth.js-compatible cookie → redirect to app            │
└────────────────────────────────────────────────────────┘
```

## Configuration

### Admin UI

Navigate to: `/t/<your-tenant>/admin` → click **SSO & Identity** pill button.

### OIDC Configuration Fields

| Field | Required | Description |
|-------|----------|-------------|
| **Issuer URL** | ✅ | OIDC Issuer URL (e.g. `https://login.example.com`) |
| **Client ID** | ✅ | OAuth client ID from your IdP |
| **Client Secret** | ✅ | OAuth client secret (encrypted at rest) |
| **Scopes** | Default: `openid email profile` | Space-separated OIDC scopes |
| **Email Domains** | For new people | Comma-separated (e.g. `acme.com, acme.io`). Each must be proved, see below |

**Callback URL** (register in your IdP):
```
https://<your-domain>/api/auth/sso/oidc/callback
```

### SAML Configuration Fields

| Field | Required | Description |
|-------|----------|-------------|
| **IdP Entity ID** | ✅ | Your IdP's entity identifier |
| **SSO URL** | ✅ | IdP's Single Sign-On endpoint |
| **X.509 Certificate** | ✅ | IdP's signing certificate (PEM format) |
| **NameID Format** | Default: `emailAddress` | SAML NameID format |
| **Email Domains** | Optional | Restricts which emails can authenticate |

**ACS URL** (register in your IdP):
```
https://<your-domain>/api/auth/sso/saml/callback
```

**SP Entity ID / Issuer**:
```
https://<your-domain>/saml/metadata/<tenant-slug>
```

### Proving an email domain

A farm runs its own provider, so the provider's word about an address counts
only in a domain the farm has shown it controls. After saving, the form shows
one DNS record per listed domain: a TXT record at `_agrent-sso.<domain>`.
Publish it and press **Check DNS records**. Until then nobody with an address in
that domain can be linked or created (`domain_unverified`). People already
linked keep signing in. Removing a domain from the list drops its proof.

## What an SSO session may do

- It ends as soon as the person belongs to a second farm or to an organisation,
  or leaves this one: on the next request, and at a token refresh. They then use
  their own sign-in method.
- It cannot add a passkey or change the account password
  (`SSO_SESSION_NOT_ALLOWED`).
- Signing in this way does not mark the address verified for the platform. The
  first Google, Microsoft or Apple sign-in, or a mailed link, does, and it also
  retires what was attached to the account before.

## Enforcement Behavior

| Setting | Effect |
|---------|--------|
| **Enabled** | SSO login option appears on login page |
| **Enforced** | **Recorded only.** Other sign-in methods keep working |

Nothing applies "Enforced" yet: a password, Google, Microsoft, Apple or passkey
sign-in is not refused. A sign-in is per person and this setting is per farm,
so how to apply it is an open product decision. The admin screen says so.

### Break-Glass Access

"Enforced" cannot be turned on unless at least one active **OWNER or ADMIN**
has a **local password**, so that a farm is not left without a way in on the
day the setting is applied.

## JIT Provisioning

When enabled per provider:
- Users whose address is in a **proved** domain are auto-created on first SSO login
- Default role: **READER** (configurable to EDITOR)
- **ADMIN role is never auto-provisioned** — this is enforced at schema level

## Microsoft Entra ID — group → role mapping (EI-2/EI-3)

When a tenant signs in via Entra ID, IC can drive each user's role from their
Entra **security-group** membership. Configure it at **Admin → Entra ID**.

### How role sync works (at every Entra sign-in)
1. The user's security-group object IDs are resolved from the ID token's
   `groups` claim — or, for users in **> ~200 groups**, from a Microsoft Graph
   `/me/memberOf/microsoft.graph.group` fetch (the "overage" path). A Graph
   outage never blocks sign-in, and changes nothing: the member keeps the role
   and the gate verdict of their last complete sign-in.
2. Each group is matched against the tenant's `group → role` mappings.
3. The **winning** mapping sets the role, and the user's existing membership
   role is updated to match (audited as `MEMBER_ROLE_CHANGED`,
   `source: entra_group_sync`).

Role sync only ever **sets** the role to a matched mapping — it never demotes a
user who matches nothing (use the gate for that). It also never **creates** a
membership: a user with no membership still needs an invite / SSO-JIT / SCIM
grant first. **OWNER is exempt** — a mapping can never demote or gate-lock-out a
tenant owner; ownership stays manually managed.

### Resolution algorithm (multiple matching groups)
The winner is chosen by, in order:
1. **Highest `priority`** (the numeric field on the mapping — higher wins);
2. **Most senior role** (OWNER > ADMIN > EDITOR > READER > AUDITOR);
3. **Lowest group object ID** (lexicographic — only to guarantee determinism).

Example: a user in two priority-100 groups mapping to ADMIN and READER → ADMIN.

OWNER is **not** a mappable target (only ADMIN / EDITOR / READER / AUDITOR) —
ownership carries tenant-lifecycle + owner-management authority and must be
granted by hand.

### Enforce group gate
When **on**, a user who matches **none** of your mappings is denied access to
this farm (they land on `/no-tenant`, which says the farm's group gate is the reason, or get `ENTRA_GROUP_REQUIRED` from the API;
any other farms they belong to are unaffected). The groups are known only at a
Microsoft sign-in, so each one stores its verdict on the membership and that
verdict holds for every later request, whichever way the person signs in and on
the phone too, until a Microsoft sign-in matches a group or you turn the gate
off. A member who has never signed in with Microsoft has no verdict and is not
held. Caveat: the gate only denies once **at least one
mapping exists** — with zero mappings configured it is a no-op (so turning the
gate on before adding mappings does not lock everyone out).

### Claim mode
Only **Security groups** is supported today. *Application Roles* (`roles` claim)
is reserved in the config schema for back-compat but is not implemented and is
no longer offered in the UI.

### Audit trail
Every mapping change (create / update / delete) and every sign-in role sync is
written to the tenant audit log (**Admin → Audit Log**) with the before/after
role and the actor. Operationally, the `auth.entra.role_sync` and
`auth.entra.group_resolution` OTel metrics surface sync outcomes and Graph
health; a `gate_denied` spike usually means a misconfigured mapping.

## Microsoft Entra ID — staging smoke verification

The Entra group-claim pipeline (EI-1) and its observability (EI-4) are
**unit-tested hermetically**: `resolveEntraGroupClaims` and
`fetchUserGroupsFromGraph` take an injectable `fetchImpl`, and the
`tests/helpers/entra.ts` fixtures mock the Graph `/me/memberOf` boundary. That
covers the *logic* (direct claim vs overage fetch vs incomplete, pagination,
dedup, metric labels) with zero network — but it cannot confirm that our
fixtures match Microsoft's **real** token / Graph shapes. Only a real tenant
can. Run this manual checklist against a **staging Entra tenant** after any
change to the Entra sign-in path, and whenever Microsoft changes the Graph API
version.

**Prerequisites**
- A staging Entra App Registration with a **groups** claim configured (Token
  configuration → add `groups` → *Security groups*) and the
  `GroupMember.Read.All` delegated scope granted (needed for the overage Graph
  fetch). Configure it in the IC admin UI at **Admin → Entra ID**.
- At least one test user who is a member of a few security groups, and — to
  exercise the overage path — one user in **> ~200** groups (Entra omits the
  `groups` claim and emits `_claim_names.groups` above that threshold).

**Checklist**
1. **Direct-claim path.** Sign in as the few-groups user via Microsoft. Confirm
   the JWT carries `aadGroups` (the user's security-group object IDs) and
   `aadGroupsOverage === false`. Metric: one `auth.entra.group_resolution`
   record with `source=token`.
2. **Overage path.** Sign in as the >200-groups user. Confirm `aadGroups` is
   populated from Graph and `aadGroupsOverage === true`. Metrics: a
   `source=graph_overage` record plus an `auth.entra.graph_fetch.duration`
   sample. **`outcome=incomplete` is a Graph failure**: no role and no gate
   verdict was changed at that sign-in.
3. **Incomplete lookup.** Temporarily revoke the `GroupMember.Read.All` consent and
   re-run the overage sign-in. Sign-in must still succeed, the member's role
   and access must be what they were, and the metric must read
   `source=graph_overage, outcome=incomplete`.
4. **EI-2/EI-3 (once landed).** Add a group → role mapping at
   **Admin → Entra ID → Group → role mappings** for a group the test user is
   in, then re-sign-in and confirm the user's membership role syncs to the
   mapped role; toggle **enforce group gate** and confirm a user in no mapped
   group is denied.

**Anchor the fixtures to reality.** While doing (1)/(2), capture — with **all
GUIDs redacted and no tokens / emails** — (a) the decoded `_claim_names` /
`_claim_sources` block from an overage token and (b) one
`GET /me/memberOf/microsoft.graph.group?$select=id` JSON page (the typed cast IC
uses — returns groups only). Commit them under `tests/fixtures/entra/`
(replacing the documented-shape placeholders verbatim); the existing
`tests/unit/entra-recorded-fixtures.test.ts` already asserts they parse through
`fetchUserGroupsFromGraph` + `resolveEntraGroupClaims`, so a future Graph-shape
drift fails CI instead of silently breaking production.

## Test IdP Setup

### Okta Developer (OIDC)

1. Create a free [Okta Developer](https://developer.okta.com) account
2. Go to **Applications** → **Create App Integration** → **OIDC - OpenID Connect** → **Web Application**
3. Set:
   - **Sign-in redirect URI**: `http://localhost:3000/api/auth/sso/oidc/callback`
   - **Sign-out redirect URI**: `http://localhost:3000/login`
4. Copy the **Client ID**, **Client Secret**, and **Okta domain** (issuer = `https://<your-okta-domain>`)
5. In the app admin panel, go to SSO → OIDC tab and enter the values
6. Enable the provider and click **Test Login**

### Okta Developer (SAML)

1. In Okta, go to **Applications** → **Create App Integration** → **SAML 2.0**
2. Set:
   - **Single sign-on URL**: `http://localhost:3000/api/auth/sso/saml/callback`
   - **Audience URI (SP Entity ID)**: `http://localhost:3000/saml/metadata/<your-tenant-slug>`
   - **Name ID format**: `EmailAddress`
3. Download the IdP metadata or copy:
   - **IdP SSO URL**
   - **IdP Entity ID / Issuer**
   - **X.509 Certificate**
4. In the app admin panel, go to SSO → SAML tab and enter the values

### Environment Variables

```env
# Required for SSO
APP_URL=http://localhost:3000        # Your application URL
AUTH_SECRET=<your-auth-secret>       # NextAuth.js secret for JWT signing
```

## Troubleshooting

### Common Issues

| Symptom | Likely Cause | Fix |
|---------|-------------|-----|
| "SSO provider not found" | Provider disabled or wrong tenant | Check admin panel — ensure provider is enabled |
| "Domain not allowed" | Email domain not in `emailDomains` | Add the user's domain to the provider config and prove it |
| "This email domain has not been confirmed" | The domain is listed but not proved | Publish the TXT record and press **Check DNS records** |
| "No matching account" | User doesn't exist or has no membership | Invite user first, or enable JIT provisioning |
| "Identity conflict" | User already linked to a different IdP subject | Contact admin to unlink the existing identity |
| "Cross-tenant login blocked" | Identity link exists for a different tenant | User must log into the correct tenant |
| "SAML response validation failed" | Certificate mismatch or expired assertion | Verify the X.509 certificate matches the IdP |

### Diagnostic Logs

SSO events are logged in structured JSON format:
```json
{
  "timestamp": "2026-03-22T09:12:34.567Z",
  "level": "warn",
  "component": "sso",
  "message": "Identity linking rejected",
  "tenantSlug": "acme-corp",
  "providerType": "OIDC",
  "stage": "identity_linking",
  "requestId": "sso-abc123-xyz789"
}
```

**Never logged**: tokens, assertions, secrets, certificates, client secrets.

### Security Checklist

- [ ] OIDC client secret is in `TenantIdentityProvider.secretEncrypted`; a provider saved before that column existed moves there on its next save
- [ ] HTTPS enforced in production (`APP_URL` starts with `https://`)
- [ ] `AUTH_SECRET` is a strong random value (≥32 chars)
- [ ] IdP certificates are current and not expired
- [ ] `emailDomains` configured to restrict SSO to your organization
- [ ] JIT provisioning reviewed — consider leaving disabled unless needed
- [ ] Break-glass admin has local password set before enforcing SSO
