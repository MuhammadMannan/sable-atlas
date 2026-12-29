/**
 * Platform-independent ArchiveCodec interface and pure-TS PKZIP (stored method 0) codec.
 *
 * Security checks performed on decode:
 * - Strict path validation (rejects `..`, leading `/`, `\`, null bytes, empty segments).
 * - Rejects duplicate entry names.
 * - Verifies CRC-32 checksums and local/central header agreement.
 * - Enforces max archive bytes, max entry count, and max per-entry bytes.
 */

import { crc32 } from './crypto';
import { utf8Decode, utf8Encode } from './utf8';

export type ArchiveLimits = {
  maxArchiveBytes: number;
  maxFiles: number;
  maxFileBytes: number;
  maxTotalUncompressedBytes: number;
};

export const DEFAULT_ARCHIVE_LIMITS: ArchiveLimits = {
  maxArchiveBytes: 256 * 1024 * 1024,
  maxFiles: 10_000,
  maxFileBytes: 32 * 1024 * 1024,
  maxTotalUncompressedBytes: 256 * 1024 * 1024,
};

export interface ArchiveCodec {
  encode(entries: ReadonlyMap<string, Uint8Array>): Uint8Array;
  decode(bytes: Uint8Array, limits?: ArchiveLimits): Map<string, Uint8Array>;
}

const LOCAL_FILE_SIG = 0x04034b50;
const CENTRAL_DIR_SIG = 0x02014b50;
const END_OF_CD_SIG = 0x06054b50;

export function isSafeArchivePath(path: string): boolean {
  if (!path || path.startsWith('/') || path.endsWith('/')) return false;
  if (path.includes('\\') || path.includes('\0') || path.includes(':')) return false;
  for (let i = 0; i < path.length; i += 1) {
    const code = path.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  const parts = path.split('/');
  return parts.every((seg) => seg.length > 0 && seg !== '.' && seg !== '..');
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/** Pure TypeScript PKZIP codec using store (compression method 0) with CRC-32 verification. */
export const zipArchiveCodec: ArchiveCodec = {
  encode(entries) {
    const sortedPaths = [...entries.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    if (sortedPaths.length > 0xffff) {
      throw new Error('ZIP archive cannot hold more than 65535 entries.');
    }
    const seenLower = new Set<string>();
    const localParts: Uint8Array[] = [];
    const centralParts: Uint8Array[] = [];
    let offset = 0;

    for (const path of sortedPaths) {
      if (!isSafeArchivePath(path)) {
        throw new Error(`Unsafe archive path "${path}".`);
      }
      const lower = path.toLowerCase();
      if (seenLower.has(lower)) {
        throw new Error(`Duplicate (case-insensitive) archive path "${path}".`);
      }
      seenLower.add(lower);

      const nameBytes = utf8Encode(path);
      if (nameBytes.length > 0xffff) {
        throw new Error(`Archive path "${path}" exceeds maximum ZIP filename length.`);
      }
      const data = entries.get(path) ?? new Uint8Array(0);
      if (data.length > 0xffffffff) {
        throw new Error(`Archive entry "${path}" exceeds 32-bit ZIP size limit.`);
      }
      if (offset > 0xffffffff) {
        throw new Error('Archive exceeds 32-bit ZIP offset limit.');
      }
      const checksum = crc32(data);

      // Local file header (30 bytes + name + data)
      const localHeader = new Uint8Array(30 + nameBytes.length);
      const lv = new DataView(localHeader.buffer);
      lv.setUint32(0, LOCAL_FILE_SIG, true);
      lv.setUint16(4, 20, true); // version needed
      lv.setUint16(6, 0x0800, true); // UTF-8 filename flag
      lv.setUint16(8, 0, true); // compression method 0 (stored)
      lv.setUint16(10, 0, true); // mod time
      lv.setUint16(12, 0, true); // mod date
      lv.setUint32(14, checksum, true);
      lv.setUint32(18, data.length, true); // compressed size
      lv.setUint32(22, data.length, true); // uncompressed size
      lv.setUint16(26, nameBytes.length, true);
      lv.setUint16(28, 0, true); // extra length
      localHeader.set(nameBytes, 30);

      localParts.push(localHeader, data);

      // Central directory header (46 bytes + name)
      const central = new Uint8Array(46 + nameBytes.length);
      const cv = new DataView(central.buffer);
      cv.setUint32(0, CENTRAL_DIR_SIG, true);
      cv.setUint16(4, 20, true); // version made by
      cv.setUint16(6, 20, true); // version needed
      cv.setUint16(8, 0x0800, true); // UTF-8
      cv.setUint16(10, 0, true); // method 0 (stored)
      cv.setUint16(12, 0, true);
      cv.setUint16(14, 0, true);
      cv.setUint32(16, checksum, true);
      cv.setUint32(20, data.length, true);
      cv.setUint32(24, data.length, true);
      cv.setUint16(28, nameBytes.length, true);
      cv.setUint16(30, 0, true); // extra length
      cv.setUint16(32, 0, true); // comment length
      cv.setUint16(34, 0, true); // disk number start
      cv.setUint16(36, 0, true); // internal file attrs
      cv.setUint32(38, 0, true); // external file attrs
      cv.setUint32(42, offset, true); // relative offset of local header
      central.set(nameBytes, 46);

      centralParts.push(central);
      offset += localHeader.length + data.length;
    }

    const centralSize = centralParts.reduce((sum, p) => sum + p.length, 0);
    const eocd = new Uint8Array(22);
    const ev = new DataView(eocd.buffer);
    ev.setUint32(0, END_OF_CD_SIG, true);
    ev.setUint16(4, 0, true); // disk number
    ev.setUint16(6, 0, true); // cd start disk
    ev.setUint16(8, sortedPaths.length, true);
    ev.setUint16(10, sortedPaths.length, true);
    ev.setUint32(12, centralSize, true);
    ev.setUint32(16, offset, true);
    ev.setUint16(20, 0, true); // comment length

    const totalSize = offset + centralSize + eocd.length;
    const result = new Uint8Array(totalSize);
    let cursor = 0;
    for (const part of localParts) {
      result.set(part, cursor);
      cursor += part.length;
    }
    for (const part of centralParts) {
      result.set(part, cursor);
      cursor += part.length;
    }
    result.set(eocd, cursor);
    return result;
  },

  decode(bytes, limits = DEFAULT_ARCHIVE_LIMITS) {
    if (bytes.length > limits.maxArchiveBytes) {
      throw new Error('Archive exceeds maximum allowed size.');
    }
    if (bytes.length < 22) {
      throw new Error('Archive is truncated or not a valid ZIP file.');
    }

    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    // Locate EOCD record (scan back up to max comment length 65535 + 22).
    const minPos = Math.max(0, bytes.length - 65557);
    let eocdPos = -1;
    for (let p = bytes.length - 22; p >= minPos; p -= 1) {
      if (view.getUint32(p, true) === END_OF_CD_SIG) {
        eocdPos = p;
        break;
      }
    }
    if (eocdPos < 0) {
      throw new Error('Archive is missing ZIP end-of-central-directory record.');
    }

    const diskNumber = view.getUint16(eocdPos + 4, true);
    const cdStartDisk = view.getUint16(eocdPos + 6, true);
    const entriesOnDisk = view.getUint16(eocdPos + 8, true);
    const entryCount = view.getUint16(eocdPos + 10, true);
    const cdSize = view.getUint32(eocdPos + 12, true);
    const cdOffset = view.getUint32(eocdPos + 16, true);
    const eocdCommentLen = view.getUint16(eocdPos + 20, true);

    if (eocdPos + 22 + eocdCommentLen !== bytes.length) {
      throw new Error('Archive contains trailing bytes after end-of-central-directory.');
    }
    if (diskNumber !== 0 || cdStartDisk !== 0 || entriesOnDisk !== entryCount) {
      throw new Error('Multi-disk ZIP archives are not supported.');
    }
    if (entryCount > limits.maxFiles) {
      throw new Error('Archive exceeds maximum allowed file count.');
    }
    if (
      cdOffset > eocdPos ||
      cdSize > eocdPos - cdOffset ||
      cdOffset + cdSize !== eocdPos
    ) {
      throw new Error('Archive central directory bounds are invalid.');
    }

    const files = new Map<string, Uint8Array>();
    const seenLower = new Set<string>();
    const ranges: { start: number; end: number }[] = [];
    let totalUncompressed = 0;
    let cdCursor = cdOffset;

    for (let i = 0; i < entryCount; i += 1) {
      if (cdCursor + 46 > eocdPos || view.getUint32(cdCursor, true) !== CENTRAL_DIR_SIG) {
        throw new Error('Archive central directory entry is corrupt.');
      }
      const cdFlags = view.getUint16(cdCursor + 8, true);
      if ((cdFlags & 0x0001) !== 0) {
        throw new Error('Encrypted ZIP entries are not supported.');
      }
      if ((cdFlags & 0x0008) !== 0) {
        throw new Error('ZIP data-descriptor entries are not supported.');
      }
      const method = view.getUint16(cdCursor + 10, true);
      if (method !== 0) {
        throw new Error(`Unsupported ZIP compression method ${String(method)}.`);
      }
      const expectedCrc = view.getUint32(cdCursor + 16, true);
      const compSize = view.getUint32(cdCursor + 20, true);
      const uncompSize = view.getUint32(cdCursor + 24, true);
      const nameLen = view.getUint16(cdCursor + 28, true);
      const extraLen = view.getUint16(cdCursor + 30, true);
      const commentLen = view.getUint16(cdCursor + 32, true);
      const entryDisk = view.getUint16(cdCursor + 34, true);
      const localOffset = view.getUint32(cdCursor + 42, true);

      if (entryDisk !== 0) {
        throw new Error('Multi-disk ZIP entries are not supported.');
      }
      if (compSize !== uncompSize) {
        throw new Error('Archive entry size mismatch.');
      }
      if (uncompSize > limits.maxFileBytes) {
        throw new Error('Archive entry exceeds maximum file size.');
      }
      if (totalUncompressed > limits.maxTotalUncompressedBytes - uncompSize) {
        throw new Error('Archive uncompressed content exceeds maximum allowed size.');
      }
      totalUncompressed += uncompSize;

      const nameStart = cdCursor + 46;
      const nameEnd = nameStart + nameLen;
      const nextCdCursor = nameEnd + extraLen + commentLen;
      if (nameEnd > eocdPos || nextCdCursor > eocdPos) {
        throw new Error('Archive entry metadata is truncated.');
      }
      const cdNameBytes = bytes.subarray(nameStart, nameEnd);
      const path = utf8Decode(cdNameBytes);
      if (!isSafeArchivePath(path)) {
        throw new Error(`Unsafe archive path "${path}".`);
      }
      const lower = path.toLowerCase();
      if (files.has(path) || seenLower.has(lower)) {
        throw new Error(`Duplicate archive entry "${path}".`);
      }
      seenLower.add(lower);

      if (
        localOffset + 30 > cdOffset ||
        view.getUint32(localOffset, true) !== LOCAL_FILE_SIG
      ) {
        throw new Error(`Archive local header for "${path}" is corrupt.`);
      }
      const localFlags = view.getUint16(localOffset + 6, true);
      const localMethod = view.getUint16(localOffset + 8, true);
      const localCrc = view.getUint32(localOffset + 14, true);
      const localCompSize = view.getUint32(localOffset + 18, true);
      const localUncompSize = view.getUint32(localOffset + 22, true);
      const localNameLen = view.getUint16(localOffset + 26, true);
      const localExtraLen = view.getUint16(localOffset + 28, true);

      if (localMethod !== 0 || localFlags !== cdFlags) {
        throw new Error(`Archive local header flags mismatch for "${path}".`);
      }
      if (
        localCrc !== expectedCrc ||
        localCompSize !== compSize ||
        localUncompSize !== uncompSize
      ) {
        throw new Error(`Archive local header metadata mismatch for "${path}".`);
      }
      const localNameStart = localOffset + 30;
      const localNameEnd = localNameStart + localNameLen;
      const dataStart = localNameEnd + localExtraLen;
      if (dataStart > cdOffset || uncompSize > cdOffset - dataStart) {
        throw new Error(`Archive data for "${path}" is truncated or corrupt.`);
      }
      if (!bytesEqual(cdNameBytes, bytes.subarray(localNameStart, localNameEnd))) {
        throw new Error(`Archive local filename mismatch for "${path}".`);
      }
      const dataEnd = dataStart + uncompSize;
      ranges.push({ start: localOffset, end: dataEnd });

      const data = bytes.slice(dataStart, dataEnd);
      if (crc32(data) !== expectedCrc) {
        throw new Error(`CRC-32 checksum mismatch for "${path}".`);
      }
      files.set(path, data);
      cdCursor = nextCdCursor;
    }

    if (cdCursor !== eocdPos) {
      throw new Error('Archive central directory has unexpected trailing bytes.');
    }

    // Reject overlapping local entries.
    ranges.sort((a, b) => a.start - b.start);
    for (let i = 1; i < ranges.length; i += 1) {
      const prev = ranges[i - 1];
      const curr = ranges[i];
      if (prev && curr && curr.start < prev.end) {
        throw new Error('Archive contains overlapping local entries.');
      }
    }

    return files;
  },
};
