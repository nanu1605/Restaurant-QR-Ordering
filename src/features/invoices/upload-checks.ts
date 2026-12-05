import type { ActionResult } from '@/lib/action-result';
import { SIGNED_PDF_MESSAGES } from '@/lib/db-errors';

import type { SignedUpload } from './signed-upload';
import { numberFromFileName, SIGNED_PDF_MAX_BYTES, SIGNING_BATCH_MAX } from './signing';

/**
 * The browser's checks of signed PDFs before they are uploaded, and the line each file gets after
 * (docs/DECISIONS.md SA-108). The server checks every file again and the database once more; these
 * only spare a call that would be refused: a selection larger than a batch, a file larger than the
 * action takes (its body limit would otherwise refuse it with a generic error), an empty file.
 */

/** Why the files chosen can't be uploaded together, or null. */
export function selectionProblem(files: readonly { size: number }[]): string | null {
  if (files.length === 0) return 'Choose the signed PDFs to upload.';
  if (files.length > SIGNING_BATCH_MAX) {
    return `Choose at most ${SIGNING_BATCH_MAX} files: upload one batch at a time.`;
  }
  return null;
}

/** Why one file isn't sent, or null to send it. */
export function fileProblem(file: { size: number }): string | null {
  if (file.size === 0) return 'This file is empty. Upload the signed PDF the signing tool saved.';
  if (file.size > SIGNED_PDF_MAX_BYTES) return SIGNED_PDF_MESSAGES.too_large!;
  return null;
}

export type UploadOutcome = 'stored' | 'already' | 'refused' | 'not_sent';

export const UPLOAD_OUTCOME_LABELS: Record<UploadOutcome, string> = {
  stored: 'Stored',
  already: 'Already stored',
  refused: 'Refused',
  not_sent: 'Not uploaded',
};

/** One file's line: the document's number (else the file's name), how it went, and in words. */
export type UploadLine = { name: string; outcome: UploadOutcome; text: string };

/** The line for a file stopped before it was sent. */
export function notSentLine(fileName: string, problem: string): UploadLine {
  return { name: numberFromFileName(fileName) ?? fileName, outcome: 'not_sent', text: problem };
}

/** The line for the action's answer about a file. */
export function uploadLine(fileName: string, result: ActionResult<SignedUpload>): UploadLine {
  if (!result.ok) {
    return {
      name: numberFromFileName(fileName) ?? fileName,
      outcome: 'refused',
      text: result.error,
    };
  }
  const { number, alreadySigned, emailQueued } = result.data;
  if (alreadySigned) {
    return {
      name: number,
      outcome: 'already',
      text: 'This file was uploaded before: nothing changed.',
    };
  }
  return {
    name: number,
    outcome: 'stored',
    text: emailQueued ? 'Stored, email queued.' : 'Stored.',
  };
}

/** "3 stored, 1 refused": how the files went, in the order of UPLOAD_OUTCOME_LABELS. */
export function uploadSummary(lines: readonly UploadLine[]): string {
  const counts = new Map<UploadOutcome, number>();
  for (const line of lines) counts.set(line.outcome, (counts.get(line.outcome) ?? 0) + 1);
  return (Object.keys(UPLOAD_OUTCOME_LABELS) as UploadOutcome[])
    .filter((outcome) => counts.has(outcome))
    .map((outcome) => `${counts.get(outcome)} ${UPLOAD_OUTCOME_LABELS[outcome].toLowerCase()}`)
    .join(', ');
}
