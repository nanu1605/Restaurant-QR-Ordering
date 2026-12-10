'use client';

import { Upload } from 'lucide-react';
import { useId, useRef, useState } from 'react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Field, FieldDescription, FieldError, FieldLabel } from '@/components/ui/field';
import { formatDateTime } from '@/features/platform/platform';

import { uploadInvoiceSignature } from '../actions';
import {
  kilobytes,
  SIGNATURE_IMAGE_HINT,
  SIGNATURE_IMAGE_PATH,
  signatureFileProblem,
  type SignatureImageInfo,
} from '../signature-image';

/** A request that never reached the server: said as the signed PDFs' upload says it. */
export const SIGNATURE_UPLOAD_LOST =
  'The upload didn’t reach MenuMesh. Check the connection, then upload the image again.';

/**
 * The director's signature image in the Invoices section of Platform settings (docs/DECISIONS.md
 * SA-113; settings.manage, which the action checks again): the current image as uploaded, with its
 * size and when it came, or "None uploaded"; a PNG to upload, or to replace it with; what the image
 * must be; and why one was refused, in words. The server reads the file itself, never its name or
 * the type the browser gives it. An upload refreshes the page, so the preview and the signing
 * choice follow it.
 */
export function SignatureImageField({ image }: { image: SignatureImageInfo | null }) {
  const ids = useId();
  const input = useRef<HTMLInputElement>(null);
  const [error, setError] = useState<string | null>(null);
  const [uploading, setUploading] = useState(false);
  const fileId = `${ids}-file`;

  async function upload() {
    const file = input.current?.files?.[0] ?? null;
    const problem = signatureFileProblem(file);
    setError(problem);
    if (problem || !file) return;
    const form = new FormData();
    form.set('file', file);
    setUploading(true);
    try {
      const result = await uploadInvoiceSignature(form);
      if (!result.ok) {
        setError(result.error);
        return;
      }
      toast.success(
        !result.data.stored
          ? 'This image is already the signature image'
          : image
            ? 'Signature image replaced'
            : 'Signature image uploaded',
      );
      if (input.current) input.current.value = '';
    } catch {
      setError(SIGNATURE_UPLOAD_LOST);
    } finally {
      setUploading(false);
    }
  }

  return (
    <div className="flex flex-col gap-3 sm:col-span-2">
      <Field data-invalid={error ? true : undefined}>
        <FieldLabel htmlFor={fileId}>Signature image</FieldLabel>
        <div id={`${ids}-current`} className="flex flex-wrap items-center gap-3">
          {image ? (
            <>
              {/* eslint-disable-next-line @next/next/no-img-element -- a private image only its route serves */}
              <img
                src={`${SIGNATURE_IMAGE_PATH}?v=${image.id}`}
                alt="The director’s signature image, as uploaded"
                className="h-16 w-auto max-w-full rounded-md border border-line bg-white object-contain p-1"
              />
              <span className="text-sm text-ink-muted tabular-nums">
                {image.width} × {image.height} pixels, {kilobytes(image.byteSize)}, uploaded{' '}
                {formatDateTime(image.uploadedAt)}
              </span>
            </>
          ) : (
            <span className="text-sm text-ink-muted">None uploaded</span>
          )}
        </div>
        <input
          ref={input}
          id={fileId}
          type="file"
          accept=".png,image/png"
          disabled={uploading}
          aria-invalid={error ? true : undefined}
          aria-describedby={[`${ids}-current`, `${ids}-hint`, error && `${ids}-error`]
            .filter(Boolean)
            .join(' ')}
          onChange={() => setError(null)}
          className="block w-full text-sm text-ink file:mr-3 file:h-11 file:rounded-lg file:border file:border-input file:bg-surface file:px-3 file:text-sm file:font-medium file:text-ink md:file:h-9"
        />
        <FieldDescription id={`${ids}-hint`}>{SIGNATURE_IMAGE_HINT}</FieldDescription>
        <FieldError id={`${ids}-error`}>{error}</FieldError>
      </Field>
      {/* Its own button, not the settings' Save: the image is stored as soon as it is uploaded. */}
      <Button
        type="button"
        variant="outline"
        size="touch"
        className="w-fit"
        disabled={uploading}
        onClick={upload}
      >
        <Upload aria-hidden />
        {uploading ? 'Uploading…' : image ? 'Replace image' : 'Upload image'}
      </Button>
    </div>
  );
}
