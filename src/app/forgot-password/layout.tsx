import { redirect } from 'next/navigation';

import { PASSWORDS_CLOSED_LOGIN_URL, passwordAccountsClosed } from '@/lib/auth/password-accounts';

/** The flag is read per request, not at build. */
export const dynamic = 'force-dynamic';

/** With passwords closed (OD71) the form below could only be refused. */
export default function Layout({ children }: { children: React.ReactNode }) {
    if (passwordAccountsClosed()) redirect(PASSWORDS_CLOSED_LOGIN_URL);
    return children;
}
