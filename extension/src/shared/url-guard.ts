const BLOCKED_SCHEMES = new Set([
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

const DEFAULT_PROTECTED_DOMAINS = [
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
 * Validates that a tab URL uses http: or https: and is outside blocked domains.
 */
export function isUrlAllowed(
  rawUrl: string
): { allowed: true; origin: string } | { allowed: false; reason: string } {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    return { allowed: false, reason: 'URL must be a non-empty string.' };
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { allowed: false, reason: 'Invalid URL syntax.' };
  }

  const scheme = parsed.protocol.toLowerCase();
  if (BLOCKED_SCHEMES.has(scheme) || (scheme !== 'http:' && scheme !== 'https:')) {
    return {
      allowed: false,
      reason: `URL_BLOCKED: Scheme "${scheme}" is not permitted.`,
    };
  }

  const hostname = parsed.hostname.toLowerCase().replace(/\.+$/, '');
  for (const domain of DEFAULT_PROTECTED_DOMAINS) {
    if (hostname === domain || hostname.endsWith(`.${domain}`)) {
      return {
        allowed: false,
        reason: `URL_BLOCKED: Domain "${hostname}" is protected by security policy.`,
      };
    }
  }

  return { allowed: true, origin: parsed.origin };
}
