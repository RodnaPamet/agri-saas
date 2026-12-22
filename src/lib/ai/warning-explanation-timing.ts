/**
 * How long the page waits for «Обясни» (#3787).
 *
 * The server's worst case is two answers (one corrected retry), each tried on
 * up to two models with the route's per-attempt timeout. The default client
 * limit of 20 s gave up long before that and showed "The server took too long
 * to respond." in English. `tests/unit/warning-explanation-timing.test.ts`
 * holds the server's chain inside this.
 */
export const WARNING_EXPLANATION_CLIENT_TIMEOUT_MS = 75_000;
