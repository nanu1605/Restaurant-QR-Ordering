import { promisify } from 'node:util';
import { crc32, deflateRaw } from 'node:zlib';

const deflate = promisify(deflateRaw);

export type ZipEntry = { name: Buffer; crc: number; size: number; data: Buffer };

/** One file, compressed, ready for zipArchive. */
export async function zipEntry(name: string, text: string): Promise<ZipEntry> {
  return zipBinaryEntry(name, Buffer.from(text));
}

/**
 * One file of bytes (a PDF, say), compressed, ready for zipArchive: its CRC-32 and size are the
 * bytes' own, so an unzip gives them back exactly.
 */
export async function zipBinaryEntry(name: string, bytes: Uint8Array): Promise<ZipEntry> {
  const raw = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { name: Buffer.from(name), crc: crc32(raw), size: raw.length, data: await deflate(raw) };
}

const UTF8_NAMES = 0x0800;
const DEFLATE = 8;
const VERSION = 20;

/** What a clock in a time zone (an IANA name) shows at an instant; UTC's without one. */
function wallClock(at: Date, timeZone?: string) {
  if (!timeZone) {
    return {
      year: at.getUTCFullYear(),
      month: at.getUTCMonth() + 1,
      day: at.getUTCDate(),
      hour: at.getUTCHours(),
      minute: at.getUTCMinutes(),
      second: at.getUTCSeconds(),
    };
  }
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
    hourCycle: 'h23',
  }).formatToParts(at);
  const get = (type: Intl.DateTimeFormatPartTypes) =>
    Number(parts.find((part) => part.type === type)?.value ?? 0);
  return {
    year: get('year'),
    month: get('month'),
    day: get('day'),
    hour: get('hour'),
    minute: get('minute'),
    second: get('second'),
  };
}

/**
 * A ZIP file: each file's header and data, then the directory of them and its
 * end record (PKWARE APPNOTE §4.3). Its files are dated `at`: a ZIP's dates have
 * no time zone and unzip tools show them as local time, so `timeZone` writes them
 * as that zone's clock shows `at` (UTC's when not given).
 * ponytail: no ZIP64, so under 4 GiB and 65,535 files; the export bucket
 * refuses anything over 50 MiB first.
 */
export function zipArchive(entries: ZipEntry[], at = new Date(), timeZone?: string): Buffer {
  const clock = wallClock(at, timeZone);
  const time = (clock.hour << 11) | (clock.minute << 5) | Math.floor(clock.second / 2);
  const date = ((clock.year - 1980) << 9) | (clock.month << 5) | clock.day;

  const files: Buffer[] = [];
  const directory: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(VERSION, 4);
    header.writeUInt16LE(UTF8_NAMES, 6);
    header.writeUInt16LE(DEFLATE, 8);
    header.writeUInt16LE(time, 10);
    header.writeUInt16LE(date, 12);
    header.writeUInt32LE(entry.crc, 14);
    header.writeUInt32LE(entry.data.length, 18);
    header.writeUInt32LE(entry.size, 22);
    header.writeUInt16LE(entry.name.length, 26);
    files.push(header, entry.name, entry.data);

    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50, 0);
    record.writeUInt16LE(VERSION, 4);
    record.writeUInt16LE(VERSION, 6);
    record.writeUInt16LE(UTF8_NAMES, 8);
    record.writeUInt16LE(DEFLATE, 10);
    record.writeUInt16LE(time, 12);
    record.writeUInt16LE(date, 14);
    record.writeUInt32LE(entry.crc, 16);
    record.writeUInt32LE(entry.data.length, 20);
    record.writeUInt32LE(entry.size, 24);
    record.writeUInt16LE(entry.name.length, 28);
    record.writeUInt32LE(offset, 42);
    directory.push(record, entry.name);

    offset += header.length + entry.name.length + entry.data.length;
  }

  const listing = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(listing.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...files, listing, end]);
}
