/**
 * Shared protocol constants, security allowlists, and content wrappers.
 * Zero third-party dependencies (Node.js built-ins only).
 */

import os from 'node:os';
import path from 'node:path';

export const DEFAULT_HUB_HOST = '127.0.0.1';
export const DEFAULT_HUB_PORT = 18792;
export const TAB_GROUP_TITLE = 'Antigravity';
export const PROTOCOL_VERSION = '2024-11-05';

export const SERVER_INFO = {
  name: 'browser-community',
  version: '0.3.1',
};

export const BLOCKED_SCHEMES = new Set([
  'chrome:',
  'chrome-extension:',
  'edge:',
  'brave:',
  'file:',
  'about:',
  'devtools:',
  'javascript:',
  'data:',
]);

export const DEFAULT_PROTECTED_DOMAINS = [
  '1password.com',
  'bitwarden.com',
  'vault.bitwarden.com',
  'vault.proton.me',
  'dashlane.com',
  'lastpass.com',
  'keepersecurity.com',
  'nordpass.com',
];

/**
 * Returns the local state file path used by the Bridge Hub and MCP shims.
 * @returns {string}
 */
export function getHubStatePath() {
  return path.join(os.homedir(), '.antigravity-browser', 'hub.json');
}

/**
 * Validates whether a target URL uses an allowed HTTP(S) scheme and is not on
 * a blocked scheme or protected domain.
 *
 * @param {string} rawUrl
 * @param {string[]} [extraBlockedDomains]
 * @returns {{ allowed: true, origin: string } | { allowed: false, reason: string }}
 */
export function isUrlAllowed(rawUrl, extraBlockedDomains = []) {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    return { allowed: false, reason: 'URL must be a non-empty string.' };
  }

  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { allowed: false, reason: 'Invalid URL syntax.' };
  }

  const scheme = parsed.protocol.toLowerCase();
  if (BLOCKED_SCHEMES.has(scheme) || (scheme !== 'http:' && scheme !== 'https:')) {
    return {
      allowed: false,
      reason: `URL_BLOCKED: Scheme "${scheme}" is not permitted. Only http: and https: are allowed.`,
    };
  }

  const hostname = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  const blockedDomains = [...DEFAULT_PROTECTED_DOMAINS, ...extraBlockedDomains]
    .map((domain) => String(domain).trim().toLowerCase().replace(/^\.+|\.+$/g, ''))
    .filter(Boolean);

  for (const domain of blockedDomains) {
    if (hostname === domain || hostname.endsWith(`.${domain}`)) {
      return {
        allowed: false,
        reason: `URL_BLOCKED: Domain "${hostname}" is protected by security policy.`,
      };
    }
  }

  return { allowed: true, origin: parsed.origin };
}

/**
 * Wraps untrusted browser content in explicit XML-like delimiters while
 * neutralizing closing tag breakout attempts inside the content.
 *
 * @param {string} origin
 * @param {string} content
 * @returns {string}
 */
export function wrapUntrustedPageContent(origin, content) {
  const safeOrigin = String(origin ?? 'unknown').replace(/"/g, '&quot;');
  const safeContent = String(content ?? '').replace(
    /<\/untrusted_page_content>/gi,
    '<\\/untrusted_page_content>'
  );

  return `<untrusted_page_content origin="${safeOrigin}">\n${safeContent}\n</untrusted_page_content>`;
}
