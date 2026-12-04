import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';

import { describe, expect, it } from 'vitest';

import { renderTaxDocumentPdf } from '@/features/invoices/pdf/render';
import { zipArchive, zipBinaryEntry, zipEntry } from '@/lib/zip';

import { readZipFiles } from '../read-zip';
import { intraInvoice } from './tax-document-fixtures';

// The ZIP writer's binary files (the signing batch's PDFs, docs/DECISIONS.md SA-108): each file's
// CRC-32 and sizes are its bytes' own, so any unzip gives the bytes back exactly.

/**
 * Info-ZIP's unzip: on PATH, or on Windows the one Git for Windows ships beside the git that holds
 * this repository. Null where there is none (CI's Ubuntu has it, and the test then insists).
 */
function infoZip(): string | null {
  const candidates =
    process.platform === 'win32'
      ? [
          join(
            execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim(),
            '../../../usr/bin/unzip.exe',
          ),
        ]
      : ['unzip'];
  for (const candidate of candidates) {
    if (process.platform === 'win32' && !existsSync(candidate)) continue;
    try {
      execFileSync(candidate, ['-v'], { stdio: 'ignore' });
      return candidate;
    } catch {
      // not this one
    }
  }
  return null;
}

async function sampleFiles(): Promise<Record<string, Uint8Array>> {
  const everyByte = new Uint8Array(4096).map((_, index) => (index * 37 + (index >> 8)) % 256);
  return {
    'MM-2026-27-00001.pdf': await renderTaxDocumentPdf(intraInvoice()),
    'every-byte.bin': everyByte,
    'empty.bin': new Uint8Array(0),
  };
}

describe('binary ZIP entries', () => {
  it('keep each file’s CRC-32 and size, and read back byte for byte', async () => {
    const files = await sampleFiles();
    const entries = await Promise.all(
      Object.entries(files).map(([name, bytes]) => zipBinaryEntry(name, bytes)),
    );
    for (const [index, bytes] of Object.values(files).entries()) {
      expect(entries[index]!.crc).toBe(crc32(bytes));
      expect(entries[index]!.size).toBe(bytes.length);
    }
    entries.push(await zipEntry('manifest.csv', 'File,Number\r\n'));
    const zip = zipArchive(entries, new Date('2026-12-05T04:30:00Z'));
    const read = readZipFiles(zip);
    expect(Object.keys(read)).toEqual([...Object.keys(files), 'manifest.csv']);
    for (const [name, bytes] of Object.entries(files)) {
      expect(new Uint8Array(read[name]!)).toEqual(bytes);
    }
  });

  it('a part of a larger buffer is written as just its own bytes', async () => {
    const whole = new TextEncoder().encode('xx%PDF-1.7 the file yy');
    const part = whole.subarray(2, whole.length - 3);
    const zip = zipArchive([await zipBinaryEntry('part.pdf', part)]);
    expect(readZipFiles(zip)['part.pdf']!.toString('latin1')).toBe('%PDF-1.7 the file');
  });

  const unzip = infoZip();
  it.runIf(unzip !== null || process.env.CI)(
    'Info-ZIP’s unzip tests the archive and gives every file back byte for byte',
    async () => {
      expect(unzip, 'unzip is on the CI runner').not.toBeNull();
      const files = await sampleFiles();
      const zip = zipArchive(
        await Promise.all(
          Object.entries(files).map(([name, bytes]) => zipBinaryEntry(name, bytes)),
        ),
      );
      const folder = mkdtempSync(join(tmpdir(), 'menumesh-zip-'));
      try {
        const archive = join(folder, 'batch.zip');
        writeFileSync(archive, zip);
        expect(execFileSync(unzip!, ['-t', archive], { encoding: 'utf8' })).toContain(
          'No errors detected',
        );
        for (const [name, bytes] of Object.entries(files)) {
          const out = execFileSync(unzip!, ['-p', archive, name], { maxBuffer: 16 << 20 });
          expect(new Uint8Array(out)).toEqual(bytes);
        }
      } finally {
        rmSync(folder, { recursive: true, force: true });
      }
    },
  );
});
