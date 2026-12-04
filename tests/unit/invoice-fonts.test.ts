import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import * as fontkitModule from '@pdf-lib/fontkit';
import { describe, expect, it } from 'vitest';

// The fonts GST invoices and credit notes are drawn with (docs/DECISIONS.md SA-107): Noto Sans
// Regular and Bold, hinted TTF, from the Noto project's own site repository
// (notofonts.github.io, fonts/NotoSans/hinted/ttf), under the SIL Open Font License 1.1, whose
// text ships beside them. Pinned by their bytes: an issued document must draw the same again.

const fontkit = ((fontkitModule as unknown as { default?: typeof fontkitModule }).default ??
  fontkitModule) as typeof fontkitModule;

const FOLDER = 'src/features/invoices/fonts';

const FILES = {
  'NotoSans-Regular.ttf': {
    bytes: 621_572,
    sha256: '478c558ea716033cd60c03438f628dfa75694dcf6b5f6d505a2f05fd2b4f3823',
    postscriptName: 'NotoSans-Regular',
  },
  'NotoSans-Bold.ttf': {
    bytes: 631_484,
    sha256: '1df075a380fc7cb898acf64c1f7b3b4dd780de3caa860178bf929de35817a913',
    postscriptName: 'NotoSans-Bold',
  },
} as const;

describe('the invoice fonts', () => {
  for (const [file, expected] of Object.entries(FILES)) {
    it(`${file} is the pinned file, and draws the rupee sign`, () => {
      const bytes = readFileSync(`${FOLDER}/${file}`);
      expect(bytes.length).toBe(expected.bytes);
      expect(createHash('sha256').update(bytes).digest('hex')).toBe(expected.sha256);
      const font = fontkit.create(bytes);
      expect(font.postscriptName).toBe(expected.postscriptName);
      // ₹, U+20B9: amounts print with it, not "Rs.".
      expect(font.hasGlyphForCodePoint(0x20b9)).toBe(true);
      expect(font.glyphForCodePoint(0x20b9).id).toBeGreaterThan(0);
      // Every printable ASCII character the documents' copies hold, and the few others the layout
      // prints: the en dash (a tax that doesn't apply), the middle dot, the typographic apostrophe.
      for (let code = 0x20; code <= 0x7e; code += 1) {
        expect(font.hasGlyphForCodePoint(code), String.fromCharCode(code)).toBe(true);
      }
      for (const code of [0x2013, 0x00b7, 0x2019]) {
        expect(font.hasGlyphForCodePoint(code)).toBe(true);
      }
      // Hindi is out of reach: billing details are printable ASCII (SA-105).
      expect(font.hasGlyphForCodePoint(0x0915)).toBe(false);
    });
  }

  it('ship with the SIL Open Font License 1.1 and the Noto project’s copyright', () => {
    const licence = readFileSync(`${FOLDER}/OFL.txt`, 'utf8');
    expect(licence.length).toBe(4374);
    expect(licence).toMatch(
      /^Copyright 2022 The Noto Project Authors \(https:\/\/github\.com\/notofonts\/\)/,
    );
    expect(licence).toContain('SIL OPEN FONT LICENSE Version 1.1 - 26 February 2007');
  });
});
