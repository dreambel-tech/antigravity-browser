/**
 * Validated region-capture attachment storage & Side Panel prompt context formatting.
 * Zero third-party dependencies (Node.js built-ins only).
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { wrapUntrustedPageContent } from './constants.mjs';

export const MAX_IMAGE_CAPTURE_BYTES = 8 * 1024 * 1024;
export const MAX_IMAGE_CAPTURES_PER_TURN = 4;
export const MAX_SELECTION_CHARS = 8000;
export const MAX_ATTACHMENT_FILES = 40;
export const ATTACHMENT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

const DATA_URL_IMAGE_RE = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=]+)$/;
const CAPTURE_FILE_RE = /^capture-.*\.(png|jpe?g|webp)$/i;

/**
 * Verifies binary magic bytes for PNG, JPEG, and WEBP payloads.
 * @param {Buffer} buffer
 * @param {string} subtype
 * @returns {boolean}
 */
export function hasValidImageMagic(buffer, subtype) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4) {
    return false;
  }
  if (subtype === 'png') {
    return (
      buffer.length >= 8 &&
      buffer[0] === 0x89 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x4e &&
      buffer[3] === 0x47
    );
  }
  if (subtype === 'jpeg') {
    return buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
  }
  if (subtype === 'webp') {
    return (
      buffer.length >= 12 &&
      buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buffer.subarray(8, 12).toString('ascii') === 'WEBP'
    );
  }
  return false;
}

/**
 * Removes expired capture files (>24h by default) and enforces the max file cap.
 * @param {string} attachmentsDir
 * @param {{ maxFiles?: number, maxAgeMs?: number }} [options]
 */
export function pruneAttachmentsDir(
  attachmentsDir,
  { maxFiles = MAX_ATTACHMENT_FILES, maxAgeMs = ATTACHMENT_MAX_AGE_MS } = {}
) {
  let entries;
  try {
    entries = fs.readdirSync(attachmentsDir, { withFileTypes: true });
  } catch {
    return;
  }
  const now = Date.now();
  const kept = [];
  for (const entry of entries) {
    if (!entry.isFile() || !CAPTURE_FILE_RE.test(entry.name)) {
      continue;
    }
    const fullPath = path.join(attachmentsDir, entry.name);
    let stat;
    try {
      stat = fs.statSync(fullPath);
    } catch {
      continue;
    }
    if (maxAgeMs > 0 && now - stat.mtimeMs > maxAgeMs) {
      try {
        fs.unlinkSync(fullPath);
      } catch {
        // Best-effort cleanup.
      }
      continue;
    }
    kept.push({ fullPath, mtimeMs: stat.mtimeMs, name: entry.name });
  }

  if (kept.length > maxFiles) {
    kept.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
    for (const stale of kept.slice(maxFiles)) {
      try {
        fs.unlinkSync(stale.fullPath);
      } catch {
        // Best-effort cleanup.
      }
    }
  }
}

/**
 * Validates and persists a cropped browser region screenshot PNG/JPEG/WEBP into `<stateDir>/attachments`.
 * Returns `null` when validation fails.
 *
 * @param {string} stateDir
 * @param {{ dataUrl?: unknown, width?: unknown, height?: unknown, url?: unknown, title?: unknown }} capture
 * @param {{ maxFiles?: number, maxAgeMs?: number }} [options]
 * @returns {{ filePath: string, width: number | null, height: number | null, url: string, title: string } | null}
 */
export function saveImageCaptureAttachment(stateDir, capture, options = {}) {
  if (!stateDir || !capture || typeof capture.dataUrl !== 'string') {
    return null;
  }
  const match = DATA_URL_IMAGE_RE.exec(capture.dataUrl.trim());
  if (!match) {
    return null;
  }
  const subtype = match[1].toLowerCase();
  const base64Body = match[2];
  const buffer = Buffer.from(base64Body, 'base64');
  if (
    buffer.length === 0 ||
    buffer.length > MAX_IMAGE_CAPTURE_BYTES ||
    !hasValidImageMagic(buffer, subtype)
  ) {
    return null;
  }

  const attachmentsDir = path.join(stateDir, 'attachments');
  fs.mkdirSync(attachmentsDir, { recursive: true });

  const ext = subtype === 'jpeg' ? 'jpg' : subtype;
  const filename = `capture-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.${ext}`;
  const filePath = path.join(attachmentsDir, filename);
  fs.writeFileSync(filePath, buffer, { mode: 0o600 });
  pruneAttachmentsDir(attachmentsDir, options);

  const width =
    typeof capture.width === 'number' && Number.isFinite(capture.width) && capture.width > 0
      ? Math.round(capture.width)
      : null;
  const height =
    typeof capture.height === 'number' && Number.isFinite(capture.height) && capture.height > 0
      ? Math.round(capture.height)
      : null;
  const url =
    typeof capture.url === 'string'
      ? capture.url.replace(/[\r\n]/g, ' ').trim().slice(0, 512)
      : '';
  const title =
    typeof capture.title === 'string'
      ? capture.title.replace(/[\r\n]/g, ' ').trim().slice(0, 120)
      : '';

  return { filePath, width, height, url, title };
}

function tryOriginFromUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return 'unknown';
  }
  try {
    return new URL(rawUrl.trim()).origin;
  } catch {
    return 'unknown';
  }
}

/**
 * Formats a Side Panel prompt with shared tabs, selected page text (wrapped in
 * `<untrusted_page_content>`), and saved local paths of captured screen regions.
 *
 * @param {string} content
 * @param {{
 *   sharedTabs?: Array<{ id?: unknown, title?: unknown }>,
 *   textSelection?: { text?: unknown, url?: unknown, title?: unknown } | null,
 *   savedImages?: Array<{ filePath: string, width: number | null, height: number | null, url: string, title: string }>,
 * }} [context]
 * @returns {string}
 */
export function formatPromptWithContext(
  content,
  { sharedTabs, textSelection, savedImages } = {}
) {
  const blocks = [];

  if (Array.isArray(sharedTabs) && sharedTabs.length > 0) {
    const items = sharedTabs
      .filter((tab) => tab && typeof tab.id === 'number')
      .slice(0, 6)
      .map((tab) => {
        const title = String(tab.title || 'Untitled')
          .replace(/[\r\n]/g, ' ')
          .slice(0, 48);
        return `tabId=${tab.id} (${title})`;
      });
    if (items.length > 0) {
      blocks.push(`[Shared Antigravity tabs: ${items.join(', ')}]`);
    }
  }

  if (textSelection && typeof textSelection.text === 'string') {
    const selectedText = textSelection.text.trim().slice(0, MAX_SELECTION_CHARS);
    if (selectedText.length > 0) {
      const rawUrl =
        typeof textSelection.url === 'string'
          ? textSelection.url.replace(/[\r\n]/g, ' ').trim().slice(0, 512)
          : '';
      const rawTitle =
        typeof textSelection.title === 'string'
          ? textSelection.title.replace(/[\r\n]/g, ' ').trim().slice(0, 120)
          : '';
      const origin = tryOriginFromUrl(rawUrl);
      const sourceLabel = rawTitle || 'Untitled';
      const sourceUrl = rawUrl || origin;
      blocks.push(
        `[User-selected text from browser tab ("${sourceLabel}", ${sourceUrl})]:\n${wrapUntrustedPageContent(origin, selectedText)}`
      );
    }
  }

  if (Array.isArray(savedImages) && savedImages.length > 0) {
    const lines = savedImages
      .filter((img) => img && typeof img.filePath === 'string' && img.filePath.length > 0)
      .map((img) => {
        const dims =
          img.width && img.height ? `${img.width}x${img.height}, ` : '';
        const title = img.title || 'Untitled';
        const source = img.url ? `, ${img.url}` : '';
        return `- ${img.filePath} (${dims}from "${title}"${source})`;
      });
    if (lines.length > 0) {
      blocks.push(
        `[User-captured browser region screenshot(s) — inspect visually using read_file before answering]:\n${lines.join('\n')}`
      );
    }
  }

  if (blocks.length === 0) {
    return content;
  }
  return `${blocks.join('\n\n')}\n\n${content}`;
}
