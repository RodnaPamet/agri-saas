/**
 * Whether a session still owes a farm's second factor — the ONE spelling of
 * that rule, used by `getTenantCtx` (through `assertSecondFactorPresented`)
 * and by the person-scoped routes that act on one farm, like the sole-owner
 * handover before deletion.
 *
 * Two inputs, both signed claims this server minted:
 *
 *   * `mfaPendingTenantIds` — the farms whose factor this session has not
 *     presented. On a NATIVE bearer it is resolved per request, while the
 *     session-wide `mfaPending` stays as minted (#3199), so a person-scoped
 *     check that reads only `mfaPending` lets a phone act on a farm that still
 *     wants its code.
 *   * the truncated-list fallback — `memberships` is capped at 50, so a farm
 *     missing from an incomplete list would read as "nothing owed". With the
 *     list truncated, the session-wide boolean decides, which holds rather
 *     than releases.
 */
export interface SecondFactorClaims {
    readonly mfaPendingTenantIds?: readonly string[];
    readonly membershipsTruncated?: boolean;
    readonly mfaPending?: boolean;
}

export function isSecondFactorOwed(claims: SecondFactorClaims, tenantId: string): boolean {
    if (claims.mfaPendingTenantIds?.includes(tenantId)) return true;
    return claims.membershipsTruncated === true && claims.mfaPending === true;
}
