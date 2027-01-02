'use server';

/**
 * Does nothing, and needs no login for that. A page from an older build hears of a newer one only in
 * the answer to a server action (docs/DECISIONS.md VPS-8), so a page that nobody taps asks for one
 * now and then (use-version-check.ts).
 */
export async function checkVersion(): Promise<void> {}
