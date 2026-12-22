/**
 * Double for the recipients read the scheduled sweeps make.
 *
 * `membershipRowsFor` answers `loadActiveRecipients`: the people a suite
 * already lists, as ACTIVE members of the farms it names.
 */
export function membershipRowsFor<U extends { id: string }>(users: U[], tenantIds: string[]) {
    return tenantIds.flatMap((tenantId) =>
        users.map((user) => ({ tenantId, userId: user.id, user })),
    );
}
