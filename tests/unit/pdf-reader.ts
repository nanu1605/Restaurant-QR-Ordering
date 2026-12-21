import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  getDocument,
  GlobalWorkerOptions,
  OPS,
  VerbosityLevel,
} from 'pdfjs-dist/legacy/build/pdf.mjs';

/**
 * Reads a PDF back the way a viewer does, with pdf.js (the legacy build, for Node; its worker runs
 * in this thread), for the invoice PDF tests and the end-to-end invoice spec: the pages, their
 * sizes, and each piece of text with where it sits. pdf.js warnings (a cross-reference table it had
 * to rebuild, a broken font) are collected, so a test can require a clean file.
 */

// Found from the repository's root, where Vitest and Playwright both run: Playwright loads this file
// as CommonJS, which has no import.meta.
GlobalWorkerOptions.workerSrc = pathToFileURL(
  createRequire(join(process.cwd(), 'package.json')).resolve(
    'pdfjs-dist/legacy/build/pdf.worker.mjs',
  ),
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

/** Text not level with the page's foot (a watermark): how far it is turned, anticlockwise. */
export type PdfTurnedText = PdfTextItem & { degrees: number };

export type ReadPdf = {
  pages: number;
  /** [x1, y1, x2, y2] of page 1. */
  view: number[];
  /** Page 1's level text. */
  items: PdfTextItem[];
  /** All of that text in drawing order, one space between pieces. */
  text: string;
  turned: PdfTurnedText[];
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
    const turned: PdfTurnedText[] = [];
    for (const item of content.items) {
      // pdf.js adds a space of its own between pieces of text on one line: not drawn text.
      if (!('str' in item) || item.str.trim() === '') continue;
      const [a, b] = item.transform as [number, number];
      const read = {
        text: item.str,
        x: item.transform[4] as number,
        y: item.transform[5] as number,
        width: item.width,
        size: item.height,
        fontName: item.fontName,
      };
      if (b === 0) items.push(read);
      else turned.push({ ...read, degrees: (Math.atan2(b, a) * 180) / Math.PI });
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
      turned,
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

/** An image page 1 paints: its rectangle in points from the page's bottom-left corner. */
export type PdfImage = { x: number; y: number; width: number; height: number };

/** [a b c d e f] then [a b c d e f]: the first applied in the space the second makes. */
function concat(m: number[], ctm: number[]): number[] {
  const [a, b, c, d, e, f] = m as [number, number, number, number, number, number];
  const [A, B, C, D, E, F] = ctm as [number, number, number, number, number, number];
  return [
    a * A + b * C,
    a * B + b * D,
    c * A + d * C,
    c * B + d * D,
    e * A + f * C + E,
    e * B + f * D + F,
  ];
}

/**
 * What page 1 paints, as a viewer paints it: pdf.js's operators for the page, each with the
 * transformation and the fill colour it is painted under.
 */
async function pagePainting(
  bytes: Uint8Array,
): Promise<{ fn: number; args: unknown[]; ctm: number[]; fill: string }[]> {
  const task = getDocument({
    data: new Uint8Array(bytes),
    verbosity: VerbosityLevel.ERRORS,
    stopAtErrors: true,
    useSystemFonts: false,
    disableFontFace: true,
  });
  try {
    const page = await (await task.promise).getPage(1);
    const { fnArray, argsArray } = await page.getOperatorList();
    const painted: { fn: number; args: unknown[]; ctm: number[]; fill: string }[] = [];
    let state = { ctm: [1, 0, 0, 1, 0, 0], fill: '#000000' };
    const saved: (typeof state)[] = [];
    fnArray.forEach((fn, index) => {
      const args = (argsArray[index] ?? []) as unknown[];
      if (fn === OPS.save) saved.push(state);
      else if (fn === OPS.restore) state = saved.pop() ?? state;
      else if (fn === OPS.transform) {
        state = { ...state, ctm: concat(Array.from(args as number[]), state.ctm) };
      } else if (fn === OPS.setFillRGBColor) state = { ...state, fill: args[0] as string };
      else painted.push({ fn, args, ...state });
    });
    return painted;
  } finally {
    await task.destroy();
  }
}

/** The images page 1 paints: each fills its unit square, unrotated here. */
export async function readPdfImages(bytes: Uint8Array): Promise<PdfImage[]> {
  return (await pagePainting(bytes))
    .filter(({ fn }) => fn === OPS.paintImageXObject)
    .map(({ ctm }) => ({ x: ctm[4]!, y: ctm[5]!, width: ctm[0]!, height: ctm[3]! }));
}

/** A shape page 1 fills: its bounds, as an image's rectangle, and its colour. */
export type PdfShape = PdfImage & { fill: string };

export async function readPdfShapes(bytes: Uint8Array): Promise<PdfShape[]> {
  return (await pagePainting(bytes))
    .filter(({ fn, args }) => fn === OPS.constructPath && args[0] === OPS.fill)
    .map(({ args, ctm, fill }) => {
      const [x1, y1, x2, y2] = Array.from(args[2] as Iterable<number>) as [
        number,
        number,
        number,
        number,
      ];
      const from = concat([1, 0, 0, 1, x1, y1], ctm);
      const to = concat([1, 0, 0, 1, x2, y2], ctm);
      const [left, right] = [from[4]!, to[4]!].sort((a, b) => a - b) as [number, number];
      const [bottom, top] = [from[5]!, to[5]!].sort((a, b) => a - b) as [number, number];
      return { x: left, y: bottom, width: right - left, height: top - bottom, fill };
    });
}
