/**
 * How long a member waits between two posts, in seconds; 0 is no wait. The four
 * steps a moderator may choose (#3858), shared by the console and its route.
 */
export const SLOW_MODE_STEPS = [0, 30, 60, 300] as const;
export type SlowModeSeconds = (typeof SLOW_MODE_STEPS)[number];
