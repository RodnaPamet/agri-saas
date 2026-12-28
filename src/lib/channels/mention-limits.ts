/**
 * The «@» picker's bounds, shared by the server and the composer (#3858).
 *
 * TWO characters at least: with none, the first answer would be the channel's
 * member list, which nobody is offered.
 */
export const MENTION_QUERY_MIN_LENGTH = 2;
export const MENTION_QUERY_MAX_LENGTH = 100;
/** The most people one lookup names. */
export const MENTION_RESULTS_MAX = 8;
