/**
 * Limits of a split bill (docs/DECISIONS.md P11-23), shared by staff and guests. Plain constants,
 * so the customer bundle stays small; the database checks the same.
 */

/** How many people a bill, or the rest of one, is divided equally between. */
export const MIN_PEOPLE = 2;
export const MAX_PEOPLE = 20;
/** The most shares a bill has. */
export const MAX_SHARES = 50;
