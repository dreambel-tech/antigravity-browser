#!/usr/bin/env node
/**
 * Cross-platform Chromium MV3 extension packager (`antigravity-browser-extension-v<version>.zip`).
 * Zero third-party dependencies (Node.js built-ins only).
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { verifyVersionAlignment } from './check-versions.mjs';

const DEFAULT_ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

/**
 * Computes unsigned IEEE 802.3 CRC-32 for a Buffer.
 * @param {Buffer} buf
 * @returns {number}
 */
export function computeCrc32(buf) {
  if (typeof zlib.crc32 === 'function') {
    return zlib.crc32(buf) >>> 0;
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function toDosDateTime(date) {
  const safe = date instanceof Date && Number.isFinite(date.getTime()) ? date : new Date(Date.UTC(2026, 0, 1));
  const year = Math.max(1980, Math.min(2107, safe.getUTCFullYear()));
  const month = safe.getUTCMonth() + 1;
  const day = safe.getUTCDate();
  const hours = safe.getUTCHours();
  const minutes = safe.getUTCMinutes();
  const seconds = Math.floor(safe.getUTCSeconds() / 2);
  const dosTime = ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | (seconds & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f);
  return { dosTime, dosDate };
}

/**
 * Builds a standards-compliant PKZIP buffer from relative POSIX entries.
 *
 * @param {Array<{ name: string, data: Buffer, mtime?: Date }>} entries
 * @returns {Buffer}
 */
export function createZipBuffer(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const cleanName = String(entry.name).replace(/\\/g, '/').replace(/^\/+/, '');
    const nameBuf = Buffer.from(cleanName, 'utf8');
    const rawData = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data);
    const crc = computeCrc32(rawData);
    const deflated = zlib.deflateRawSync(rawData, { level: 9 });
    const useDeflate = deflated.length < rawData.length;
    const method = useDeflate ? 8 : 0;
    const payload = useDeflate ? deflated : rawData;
    const { dosTime, dosDate } = toDosDateTime(entry.mtime ?? new Date(Date.UTC(2026, 0, 1)));
    const flags = 0x0800; // UTF-8 filename encoding

    const localHeader = Buffer.allocUnsafe(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(flags, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(rawData.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, payload);

    const centralHeader = Buffer.allocUnsafe(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE((3 << 8) | 20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(flags, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(rawData.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + payload.length;
  }

  const centralDirectory = Buffer.concat(centralParts);
  const eocd = Buffer.allocUnsafe(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirectory.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDirectory, eocd]);
}

function collectDistFiles(distDir, relBase = '') {
  const items = fs.readdirSync(distDir, { withFileTypes: true });
  items.sort((a, b) => a.name.localeCompare(b.name));
  const files = [];
  for (const item of items) {
    const absPath = path.join(distDir, item.name);
    const relPath = relBase ? `${relBase}/${item.name}` : item.name;
    if (item.isDirectory()) {
      files.push(...collectDistFiles(absPath, relPath));
    } else if (item.isFile()) {
      const stat = fs.statSync(absPath);
      files.push({
        name: relPath,
        data: fs.readFileSync(absPath),
        mtime: stat.mtime,
      });
    }
  }
  return files;
}

/**
 * Packages `extension/dist` into `release/antigravity-browser-extension-v<version>.zip`.
 *
 * @param {{ rootDir?: string, outDir?: string }} [options]
 * @returns {Promise<{ zipPath: string, version: string, fileCount: number, bytes: number }>}
 */
export async function packageExtension({
  rootDir = DEFAULT_ROOT_DIR,
  outDir = path.join(rootDir, 'release'),
} = {}) {
  const { version } = await verifyVersionAlignment({ rootDir });
  const distDir = path.join(rootDir, 'extension', 'dist');
  const distManifestPath = path.join(distDir, 'manifest.json');
  if (!fs.existsSync(distManifestPath)) {
    throw new Error(
      `Built extension not found at ${distManifestPath}. Run "npm --prefix extension run build" first.`
    );
  }
  const distManifest = JSON.parse(fs.readFileSync(distManifestPath, 'utf8'));
  if (String(distManifest.version ?? '') !== version) {
    throw new Error(
      `Built extension manifest version (${String(distManifest.version ?? '')}) does not match ${version}. Rebuild extension first.`
    );
  }

  const entries = collectDistFiles(distDir);
  if (entries.length === 0) {
    throw new Error(`No files found in ${distDir}.`);
  }

  const zipBuffer = createZipBuffer(entries);
  fs.mkdirSync(outDir, { recursive: true });
  const zipPath = path.join(outDir, `antigravity-browser-extension-v${version}.zip`);
  fs.writeFileSync(zipPath, zipBuffer);

  return {
    zipPath,
    version,
    fileCount: entries.length,
    bytes: zipBuffer.length,
  };
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]).toLowerCase() ===
    fileURLToPath(import.meta.url).toLowerCase();

if (isMain) {
  const outIdx = process.argv.indexOf('--out-dir');
  const outDir = outIdx >= 0 && process.argv[outIdx + 1]
    ? path.resolve(process.argv[outIdx + 1])
    : undefined;

  packageExtension({ ...(outDir ? { outDir } : {}) })
    .then((result) => {
      process.stdout.write(
        `Packaged ${result.zipPath} (${result.bytes} bytes, ${result.fileCount} files, v${result.version}).\n`
      );
    })
    .catch((err) => {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      process.exitCode = 1;
    });
}
