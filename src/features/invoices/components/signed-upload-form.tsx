'use client';

import { Upload } from 'lucide-react';
import { useId, useRef, useState, type FormEvent } from 'react';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Field, FieldDescription, FieldError, FieldLabel } from '@/components/ui/field';

import { uploadSignedTaxDocument } from '../actions';
import { SIGNING_BATCH_MAX } from '../signing';
import {
  fileProblem,
  notSentLine,
  selectionProblem,
  UPLOAD_OUTCOME_LABELS,
  uploadLine,
  uploadSummary,
  type UploadLine,
} from '../upload-checks';

/**
 * Uploading the PDFs signed on the PC (docs/DECISIONS.md SA-108; money.record, which the action
 * checks again): several files at once, each checked in the browser first (a batch at most, each at
 * most 1.5 MB), then sent one at a time, so each gets its own line: its number and "Stored, email
 * queued", or what was wrong in words. Files keep the names the batch gave them.
 */
export function SignedUploadForm() {
  const ids = useId();
  const input = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [lines, setLines] = useState<UploadLine[]>([]);
  const [progress, setProgress] = useState<{ done: number; of: number } | null>(null);
  const uploading = progress !== null;

  async function upload(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const files = Array.from(input.current?.files ?? []);
    const problem = selectionProblem(files);
    setError(problem);
    if (problem) return;
    setLines([]);
    const done: UploadLine[] = [];
    setProgress({ done: 0, of: files.length });
    for (const file of files) {
      const notSent = fileProblem(file);
      if (notSent) {
        done.push(notSentLine(file.name, notSent));
      } else {
        const form = new FormData();
        form.set('file', file);
        try {
          done.push(uploadLine(file.name, await uploadSignedTaxDocument(form)));
        } catch {
          done.push({
            ...notSentLine(file.name, ''),
            outcome: 'refused',
            text: 'The upload didn’t reach MenuMesh. Check the connection, then upload this file again.',
          });
        }
      }
      setLines([...done]);
      setProgress({ done: done.length, of: files.length });
    }
    setProgress(null);
    if (input.current) input.current.value = '';
  }

  return (
    <div className="flex flex-col gap-3">
      <form
        onSubmit={upload}
        noValidate
        aria-label="Upload signed PDFs"
        className="flex flex-col gap-3"
      >
        <Field data-invalid={error ? true : undefined}>
          <FieldLabel htmlFor={`${ids}-files`}>Signed PDFs</FieldLabel>
          <input
            ref={input}
            id={`${ids}-files`}
            name="file"
            type="file"
            multiple
            accept=".pdf,application/pdf"
            disabled={uploading}
            aria-invalid={error ? true : undefined}
            aria-describedby={error ? `${ids}-help ${ids}-error` : `${ids}-help`}
            onChange={() => setError(null)}
            className="block w-full text-sm text-ink file:mr-3 file:h-11 file:rounded-lg file:border file:border-input file:bg-surface file:px-3 file:text-sm file:font-medium file:text-ink md:file:h-9"
          />
          <FieldDescription id={`${ids}-help`}>
            Up to {SIGNING_BATCH_MAX} files at a time, each at most 1.5 MB, named as the batch named
            them (such as MM-2026-27-00001.pdf).
          </FieldDescription>
          <FieldError id={`${ids}-error`}>{error}</FieldError>
        </Field>
        <Button type="submit" size="touch" className="w-fit" disabled={uploading}>
          <Upload aria-hidden />
          {progress ? `Uploading ${progress.done + 1} of ${progress.of}…` : 'Upload'}
        </Button>
      </form>

      <div aria-live="polite" className="flex flex-col gap-2">
        {lines.length > 0 && !uploading && (
          <p className="text-sm font-medium text-ink">{uploadSummary(lines)}.</p>
        )}
        {lines.length > 0 && (
          <ul aria-label="Uploaded files" className="flex flex-col gap-1.5 text-sm">
            {lines.map((line, index) => (
              <li key={index} className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
                <span className="font-medium break-all text-ink tabular-nums">{line.name}</span>
                <Badge
                  variant={
                    line.outcome === 'stored' || line.outcome === 'already'
                      ? 'outline'
                      : 'destructive'
                  }
                >
                  {UPLOAD_OUTCOME_LABELS[line.outcome]}
                </Badge>
                <span className="text-ink-muted">{line.text}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
