/**
 * How short and how long a channel search may be (P9.7). Here rather than in
 * the usecase so the search field asks for what the server accepts instead of
 * spelling the two numbers a second time.
 */
/** The shortest needle worth scanning for. */
export const CHANNEL_SEARCH_MIN_LENGTH = 2;

/**
 * The longest needle accepted (P11.9). An `ILIKE '%…%'` over every post costs
 * more the longer the pattern, and nobody searches a channel for a paragraph;
 * an unbounded `q` was a free way to make the database work. Counted after
 * `trim()`, in UTF-16 code units — the same measure the minimum uses.
 */
export const CHANNEL_SEARCH_MAX_LENGTH = 100;
