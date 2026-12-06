/**
 * Safe OS file & Antigravity desktop App launchers (`shell: false`).
 * Zero third-party dependencies (Node.js built-ins only).
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isValidConversationId } from './conversations.mjs';

const CONTROL_CHAR_RE = /[\u0000-\u001f]/;

export const SAFE_DIRECT_OPEN_EXTENSIONS = new Set([
  '.mp4',
  '.mov',
  '.webm',
  '.mkv',
  '.avi',
  '.mp3',
  '.wav',
  '.flac',
  '.m4a',
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.svg',
  '.bmp',
  '.pdf',
  '.md',
  '.markdown',
  '.txt',
  '.rtf',
  '.csv',
  '.tsv',
  '.json',
  '.jsonc',
  '.yaml',
  '.yml',
  '.xml',
  '.fcpxml',
  '.toml',
  '.ini',
  '.log',
  '.html',
  '.htm',
  '.css',
  '.scss',
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.py',
  '.rs',
  '.go',
  '.java',
  '.kt',
  '.swift',
  '.c',
  '.cpp',
  '.h',
  '.hpp',
  '.sql',
  '.graphql',
]);

/**
 * Safely opens a local non-executable file or reveals executables/folders in the OS file manager.
 * @param {unknown} rawPath
 * @param {{
 *   reveal?: boolean,
 *   platform?: string,
 *   spawnFn?: typeof spawn,
 *   statSyncFn?: typeof fs.statSync,
 * }} [options]
 * @returns {{ ok: boolean, path?: string, action?: 'opened' | 'revealed', error?: string, message?: string }}
 */
export function openLocalFileSafe(
  rawPath,
  {
    reveal = false,
    platform = process.platform,
    spawnFn = spawn,
    statSyncFn = fs.statSync,
  } = {}
) {
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0) {
    return {
      ok: false,
      error: 'INVALID_PATH',
      message: 'Local file path is required.',
    };
  }

  let candidate = rawPath.trim();
  if (CONTROL_CHAR_RE.test(candidate)) {
    return {
      ok: false,
      error: 'INVALID_PATH',
      message: 'Local file path contains control characters.',
    };
  }

  if (/^file:\/\//i.test(candidate)) {
    try {
      const parsedUrl = new URL(candidate);
      parsedUrl.hash = '';
      candidate = fileURLToPath(parsedUrl);
    } catch {
      return {
        ok: false,
        error: 'INVALID_PATH',
        message: 'Invalid local file URL.',
      };
    }
  }

  const resolvedPath = path.resolve(candidate);
  let stats;
  try {
    stats = statSyncFn(resolvedPath);
  } catch {
    return {
      ok: false,
      error: 'FILE_NOT_FOUND',
      message: 'Local file does not exist.',
    };
  }

  const ext = path.extname(resolvedPath).toLowerCase();
  const shouldReveal =
    Boolean(reveal) || stats.isDirectory() || !SAFE_DIRECT_OPEN_EXTENSIONS.has(ext);

  try {
    const spawnOpts = {
      shell: false,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    };
    let child;
    if (platform === 'win32') {
      if (shouldReveal) {
        child = spawnFn(
          'explorer.exe',
          stats.isDirectory() ? [resolvedPath] : [`/select,${resolvedPath}`],
          spawnOpts
        );
      } else {
        child = spawnFn(
          'rundll32.exe',
          ['url.dll,FileProtocolHandler', resolvedPath],
          spawnOpts
        );
      }
    } else if (platform === 'darwin') {
      child = spawnFn(
        'open',
        shouldReveal && !stats.isDirectory() ? ['-R', resolvedPath] : [resolvedPath],
        spawnOpts
      );
    } else {
      child = spawnFn(
        'xdg-open',
        [shouldReveal && !stats.isDirectory() ? path.dirname(resolvedPath) : resolvedPath],
        spawnOpts
      );
    }
    child?.on?.('error', () => {});
    child?.unref?.();
    return {
      ok: true,
      path: resolvedPath,
      action: shouldReveal ? 'revealed' : 'opened',
    };
  } catch (err) {
    return {
      ok: false,
      error: 'OPEN_FAILED',
      message: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Safely brings the Antigravity desktop App into focus using the OS-registered
 * `antigravity://` protocol handler (`shell: false`, zero untrusted args).
 *
 * @param {{
 *   conversationId?: unknown,
 *   platform?: string,
 *   spawnFn?: typeof spawn,
 * }} [options]
 * @returns {{ ok: boolean, target?: string, conversationId?: string, error?: string, message?: string }}
 */
export function openAntigravityAppSafe({
  conversationId = null,
  platform = process.platform,
  spawnFn = spawn,
} = {}) {
  let normalizedId = null;
  if (conversationId !== null && conversationId !== undefined && conversationId !== '') {
    if (!isValidConversationId(conversationId)) {
      return {
        ok: false,
        error: 'INVALID_CONVERSATION',
        message: 'Invalid Antigravity conversation ID.',
      };
    }
    normalizedId = conversationId;
  }

  const targetUri = 'antigravity://';
  try {
    const spawnOpts = {
      shell: false,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    };
    let child;
    if (platform === 'win32') {
      child = spawnFn(
        'rundll32.exe',
        ['url.dll,FileProtocolHandler', targetUri],
        spawnOpts
      );
    } else if (platform === 'darwin') {
      child = spawnFn('open', [targetUri], spawnOpts);
    } else {
      child = spawnFn('xdg-open', [targetUri], spawnOpts);
    }
    child?.on?.('error', () => {});
    child?.unref?.();
    return {
      ok: true,
      target: targetUri,
      ...(normalizedId ? { conversationId: normalizedId } : {}),
    };
  } catch (err) {
    return {
      ok: false,
      error: 'OPEN_FAILED',
      message: err instanceof Error ? err.message : String(err),
    };
  }
}
