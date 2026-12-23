/**
 * A full page load to `url`, so the Edge reads the cookie as it now stands.
 *
 * A module of its own so a rendered test can observe the navigation: jsdom's
 * `window.location` can be neither replaced nor spied on.
 */
export function goToFullPage(url: string): void {
    window.location.href = url;
}
