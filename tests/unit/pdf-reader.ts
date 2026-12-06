import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';

import { getDocument, GlobalWorkerOptions, VerbosityLevel } from 'pdfjs-dist/legacy/build/pdf.mjs';

/**
 * Reads a PDF back the way a viewer does, with pdf.js (the legacy build, for Node; its worker runs
 * in this thread), for the invoice PDF tests: the pages, their sizes, and each piece of text with
 * where it sits. pdf.js warnings (a cross-reference table it had to rebuild, a broken font) are
 * collected, so a test can require a clean file.
 */

GlobalWorkerOptions.workerSrc = pathToFileURL(
  createRequire(import.meta.url).resolve('pdfjs-dist/legacy/build/pdf.worker.mjs'),
).href;

export type PdfTextItem = {
  text: string;
  /** Baseline start, in points from the page's bottom-left corner. */
  x: number;
  y: number;
  width: number;
  /** The font size. */
  size: number;
  fontName: string;
};

export type ReadPdf = {
  pages: number;
  /** [x1, y1, x2, y2] of page 1. */
  view: number[];
  items: PdfTextItem[];
  /** All of page 1's text in drawing order, one space between pieces. */
  text: string;
  /** What pdf.js warned about while reading it. */
  warnings: string[];
  info: Record<string, unknown>;
  /** Page 1's annotations (a signature's widget, say): kind, form field type, [x1, y1, x2, y2]. */
  annotations: { subtype: string; fieldType: string | null; rect: number[] }[];
};

export async function readPdf(bytes: Uint8Array): Promise<ReadPdf> {
  const warnings: string[] = [];
  const log = console.log;
  console.log = (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  };
  try {
    const task = getDocument({
      data: new Uint8Array(bytes),
      verbosity: VerbosityLevel.WARNINGS,
      stopAtErrors: true,
      useSystemFonts: false,
      disableFontFace: true,
    });
    const pdf = await task.promise;
    const page = await pdf.getPage(1);
    const content = await page.getTextContent();
    const items: PdfTextItem[] = [];
    for (const item of content.items) {
      // pdf.js adds a space of its own between pieces of text on one line: not drawn text.
      if (!('str' in item) || item.str.trim() === '') continue;
      items.push({
        text: item.str,
        x: item.transform[4] as number,
        y: item.transform[5] as number,
        width: item.width,
        size: item.height,
        fontName: item.fontName,
      });
    }
    const { info } = await pdf.getMetadata();
    const annotations = (await page.getAnnotations()) as {
      subtype: string;
      fieldType?: string;
      rect: number[];
    }[];
    const result: ReadPdf = {
      pages: pdf.numPages,
      view: page.view,
      items,
      text: items
        .map((item) => item.text)
        .join(' ')
        .replace(/\s+/g, ' '),
      warnings,
      info: info as Record<string, unknown>,
      annotations: annotations.map((annotation) => ({
        subtype: annotation.subtype,
        fieldType: annotation.fieldType ?? null,
        rect: annotation.rect,
      })),
    };
    await task.destroy();
    return result;
  } finally {
    console.log = log;
  }
}
