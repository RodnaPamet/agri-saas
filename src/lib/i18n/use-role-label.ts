'use client';

/**
 * A role's name as a person reads it: «Собственик», not "OWNER".
 *
 * The sidebar and both workspace switchers printed the enum value (#3879).
 * `authEnums.role` is the vocabulary the members screen and the phone already
 * use, so a role has one name everywhere.
 */
import { useCallback } from 'react';
import { useTranslations } from 'next-intl';

/** The role on a farm. A value we do not know is shown as it is. */
export function useRoleLabel(): (role: string) => string {
    const t = useTranslations('authEnums');
    return useCallback((role: string) => (t.has(`role.${role}`) ? t(`role.${role}`) : role), [t]);
}

/** The role in an organisation: an administrator or a reader. */
export function useOrgRoleLabel(): (role: string) => string {
    const t = useTranslations('org.members');
    return useCallback((role: string) => (role === 'ORG_ADMIN' ? t('roleAdmin') : t('roleReader')), [t]);
}
