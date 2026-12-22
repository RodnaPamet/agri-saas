/** The token an invitee holds — only the returned `url` carries it. */
export function tokenOf(url: string): string {
    const token = url.split('/').pop();
    if (!token) throw new Error(`no token in invite url: ${url}`);
    return token;
}
