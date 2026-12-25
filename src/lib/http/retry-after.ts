/** Whole minutes to wait, from a 429's `Retry-After`. */
export function minutesFromRetryAfter(retryAfter: string | null): number {
    const seconds = Number(retryAfter);
    // An unreadable header still says something true: "later", here an hour.
    if (!Number.isFinite(seconds) || seconds <= 0) return 60;
    return Math.max(1, Math.ceil(seconds / 60));
}
