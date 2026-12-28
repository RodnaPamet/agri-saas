/**
 * How the deletion of an account ended its Sign in with Apple link (#3881).
 * Apart from the usecase, because the sign-in page and the API description need
 * the words and nothing else.
 *
 * `ended` — Apple confirmed. `retrying` — Apple did not answer, we ask again.
 * `by_hand` — only the person can end it. `not_connected` — nothing to end.
 */
export const APPLE_LINK_OUTCOMES = ['ended', 'retrying', 'by_hand', 'not_connected'] as const;
export type AppleLinkOutcome = (typeof APPLE_LINK_OUTCOMES)[number];
