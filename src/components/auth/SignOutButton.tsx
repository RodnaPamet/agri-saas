'use client';

import type { ReactNode } from 'react';

import { signOutAndPurge } from '@/lib/auth/sign-out';

/**
 * Sign-out for a page that is a SERVER component (`/tenants`, `/no-tenant`,
 * `/suspended`).
 *
 * Those pages used a server action that redirected to NextAuth's sign-out
 * endpoint. There is no browser there, so nothing on the device was cleared,
 * and the service worker went on serving the last person's cached screens to
 * whoever opened the phone offline. A client button is the only place the
 * purge can run.
 */
export function SignOutButton({
    className,
    children,
}: {
    className?: string;
    children: ReactNode;
}) {
    return (
        <button
            type="button"
            className={className}
            onClick={() => void signOutAndPurge({ callbackUrl: '/login' })}
        >
            {children}
        </button>
    );
}
