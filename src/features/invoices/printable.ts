import { z } from 'zod';

/**
 * What an invoice prints (docs/DECISIONS.md SA-105, SA-106): printable ASCII, space to tilde. The
 * invoice's font has Latin letters only, and an invoice once issued can't be printed again (the
 * plan's issue 4), so Hindi, accents and emoji are refused. The database's rule is
 * private.printable_ascii.
 */
export const PRINTABLE_ASCII = /^[\x20-\x7E]*$/;

export const NOT_PRINTABLE = 'Use English letters, digits and common punctuation only.';

/** Spaces as the database tidies them (private.tidy_text). */
export function tidy(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** Tidied printable text of at most `max` characters; required when `missing` says what to enter. */
export function printableText(max: number, missing?: string) {
  const text = missing ? z.string().min(1, missing) : z.string();
  return z
    .string()
    .transform(tidy)
    .pipe(text.max(max, `Use ${max} characters or fewer.`).regex(PRINTABLE_ASCII, NOT_PRINTABLE));
}
