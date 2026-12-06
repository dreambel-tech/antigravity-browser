/**
 * Shared multi-agent session identity, label normalization, and color allocation
 * primitives for Browser (Community). Zero third-party dependencies.
 */

export const AGENT_TAB_GROUP_COLORS = Object.freeze([
  'blue',
  'purple',
  'cyan',
  'green',
  'orange',
  'pink',
  'yellow',
  'red',
]);

export const DEFAULT_SOLO_SESSION_KEY = 'default';
export const DEFAULT_TAB_GROUP_TITLE = 'Antigravity';
const MAX_AGENT_LABEL_CHARS = 22;
const VALID_CONVERSATION_ID_RE = /^[a-zA-Z0-9_-]{4,128}$/;

/**
 * Sanitizes and clips a short agent/session label for Tab Group titles and badges.
 * @param {unknown} raw
 * @param {number} [maxLen]
 * @returns {string | null}
 */
export function normalizeAgentLabel(raw, maxLen = MAX_AGENT_LABEL_CHARS) {
  if (typeof raw !== 'string') {
    return null;
  }
  const clean = raw
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) {
    return null;
  }
  if (clean.length <= maxLen) {
    return clean;
  }
  const limit = Math.max(2, maxLen);
  return `${clean.slice(0, limit - 1).trimEnd()}…`;
}

/**
 * Produces a deterministic ASCII slug for grouping explicit session labels.
 * @param {string} label
 * @returns {string}
 */
export function slugifySessionLabel(label) {
  return String(label ?? '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
}

const BOILERPLATE_SECTION_RE =
  /^(?:objectifs?|contexte?|goals?|summary|r[ée]sum[ée]|[ée]tat|status|t[âa]ches?|tasks?|brief|prompt|notes?|introduction|intro)$/i;
const INLINE_BOILERPLATE_PREFIX_RE =
  /^(?:objectifs?|contexte?|goals?|summary|r[ée]sum[ée]|[ée]tat|status|t[âa]ches?|tasks?|brief|prompt)\s*[:\-—–]\s+/i;
const RELAY_PREFIX_RE =
  /^(?:reprise\s+de\s+session|session\s+relay|relay\s+brief|brief\s+de\s+relais|handoff)(?:\s*\([^)]*\))?\s*[:\-—–]?\s*/i;
const PRODUCT_PREFIX_RE =
  /^(?:antigravity(?:\s+browser)?|agy)\s*(?:[—–\-:·•|/]+)\s*/i;
const TRAILING_DANGLING_WORD_RE =
  /\s+(?:&|de|du|des|d'|la|le|les|l'|un|une|et|ou|[àa]|pour|avec|sur|dans|en|par|and|or|the|for|of|to|in|on|with|from|by|at)$/i;

const KNOWN_SITE_LABELS = Object.freeze({
  github: 'GitHub',
  gitlab: 'GitLab',
  youtube: 'YouTube',
  linkedin: 'LinkedIn',
  whatsapp: 'WhatsApp',
  chatgpt: 'ChatGPT',
  openai: 'OpenAI',
  stackoverflow: 'Stack Overflow',
  npmjs: 'npm',
  cloudflare: 'Cloudflare',
  figma: 'Figma',
  penpot: 'Penpot',
  instagram: 'Instagram',
  facebook: 'Facebook',
  reddit: 'Reddit',
  notion: 'Notion',
  linear: 'Linear',
  vercel: 'Vercel',
  netlify: 'Netlify',
  render: 'Render',
  neon: 'Neon',
  x: 'X',
});

function stripMarkdownLine(line) {
  return String(line ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/^\s*>+\s*/g, '')
    .replace(/^\s*#+\s*/g, '')
    .replace(/^\s*(?:[-*•]\s+|\d+[.)]\s+)/g, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/__([^_]+)__/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

function cleanTitleCandidate(rawTitle) {
  if (typeof rawTitle !== 'string') {
    return null;
  }

  const lines = rawTitle.split(/\r?\n/);
  let chosen = '';
  for (const rawLine of lines) {
    let line = stripMarkdownLine(rawLine);
    if (!line) {
      continue;
    }
    if (BOILERPLATE_SECTION_RE.test(line)) {
      continue;
    }
    line = line.replace(INLINE_BOILERPLATE_PREFIX_RE, '').trim();
    line = line.replace(RELAY_PREFIX_RE, '').trim();
    line = line.replace(PRODUCT_PREFIX_RE, '').trim();
    if (!line || BOILERPLATE_SECTION_RE.test(line)) {
      continue;
    }
    chosen = line;
    break;
  }

  if (!chosen) {
    return null;
  }

  // Handle single-line collapsed strings such as "## 1. Objectif Concevoir ..."
  chosen = chosen
    .replace(
      /^(?:objectifs?|contexte?|goals?|summary|r[ée]sum[ée]|[ée]tat|status|t[âa]ches?|tasks?|brief)\s+/i,
      ''
    )
    .replace(RELAY_PREFIX_RE, '')
    .replace(PRODUCT_PREFIX_RE, '')
    .replace(/\s*\(v?\d+(?:\.\d+)*[^)]*\)\s*/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  return chosen && !BOILERPLATE_SECTION_RE.test(chosen) ? chosen : null;
}

/**
 * Derives a compact, human-readable Tab Group label (<= 18 chars) from a
 * conversation title, stripping Markdown headings, relay boilerplate, and
 * redundant leading `Antigravity` product prefixes.
 * @param {unknown} rawTitle
 * @param {string | null} [fallback]
 * @returns {string | null}
 */
export function deriveShortLabelFromTitle(rawTitle, fallback = null) {
  const cleaned = cleanTitleCandidate(rawTitle);
  const clean = cleaned ? normalizeAgentLabel(cleaned, 80) : null;
  if (!clean) {
    return fallback ? normalizeAgentLabel(fallback, 18) : null;
  }

  // Prefer the first clause before major separators when the full title is long.
  let source = clean;
  if (source.length > 18) {
    const firstClause = source.split(/\s*(?:[—–|]|:\s+|,\s+)\s*/)[0]?.trim() ?? '';
    if (firstClause.length >= 4) {
      source = firstClause;
    }
  }

  let result = '';
  if (source.length <= 18) {
    result = source;
  } else {
    const words = source.split(' ');
    let acc = '';
    for (const word of words) {
      const candidate = acc ? `${acc} ${word}` : word;
      if (candidate.length <= 18) {
        acc = candidate;
      } else {
        break;
      }
    }
    result = acc.length >= 4 ? acc : normalizeAgentLabel(source, 18) ?? '';
  }

  // Trim trailing punctuation, open parens, and dangling prepositions/connectors.
  let trimmed = result.replace(/[\s,;:(\[{—–\-/&·•]+$/g, '').trim();
  while (TRAILING_DANGLING_WORD_RE.test(trimmed)) {
    const next = trimmed.replace(TRAILING_DANGLING_WORD_RE, '').trim();
    if (next.length < 4) {
      break;
    }
    trimmed = next.replace(/[\s,;:(\[{—–\-/&·•]+$/g, '').trim();
  }

  if (trimmed.length >= 2) {
    return trimmed;
  }
  return fallback ? normalizeAgentLabel(fallback, 18) : null;
}

/**
 * Derives a compact site label from an HTTP(S) URL (e.g., `Instagram`, `GitHub`,
 * `localhost:3000`) as a clean fallback when no conversation title exists yet.
 * @param {unknown} rawUrl
 * @returns {string | null}
 */
export function deriveLabelFromUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return null;
  }
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    const host = parsed.hostname.toLowerCase();
    if (!host) {
      return null;
    }
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1') {
      return normalizeAgentLabel(parsed.port ? `localhost:${parsed.port}` : 'localhost', 18);
    }
    const parts = host.replace(/^www\./, '').split('.').filter(Boolean);
    if (parts.length === 0) {
      return null;
    }
    // Use the registrable domain label (e.g. `mail.google.com` -> `google` or `docs.github.com` -> `github`),
    // while keeping meaningful app subdomains like `docs` only when registrable is generic.
    const base =
      parts.length >= 3 && parts.at(-1).length === 2 && parts.at(-2).length <= 3
        ? parts.at(-3)
        : parts.length >= 2
          ? parts.at(-2)
          : parts[0];
    if (!base) {
      return null;
    }
    if (KNOWN_SITE_LABELS[base]) {
      return KNOWN_SITE_LABELS[base];
    }
    const formatted = base
      .split(/[-_]+/)
      .filter(Boolean)
      .map((seg) => seg.charAt(0).toUpperCase() + seg.slice(1))
      .join(' ');
    return normalizeAgentLabel(formatted, 18);
  } catch {
    return null;
  }
}

/**
 * Allocates a distinct Chrome Tab Group color from the native 8-color palette.
 * Picks `'blue'` first, then unused colors, then least-used colors when > 8 exist.
 *
 * @param {Iterable<string>} usedColors
 * @returns {'blue' | 'purple' | 'cyan' | 'green' | 'orange' | 'pink' | 'yellow' | 'red'}
 */
export function allocateAgentColor(usedColors = []) {
  const counts = new Map();
  for (const color of AGENT_TAB_GROUP_COLORS) {
    counts.set(color, 0);
  }
  for (const raw of usedColors) {
    if (typeof raw === 'string' && counts.has(raw)) {
      counts.set(raw, (counts.get(raw) ?? 0) + 1);
    }
  }

  for (const color of AGENT_TAB_GROUP_COLORS) {
    if ((counts.get(color) ?? 0) === 0) {
      return color;
    }
  }

  let bestColor = AGENT_TAB_GROUP_COLORS[0];
  let bestCount = counts.get(bestColor) ?? 0;
  for (const color of AGENT_TAB_GROUP_COLORS) {
    const c = counts.get(color) ?? 0;
    if (c < bestCount) {
      bestColor = color;
      bestCount = c;
    }
  }
  return bestColor;
}

function readNonEmptyString(value, maxLen = 128) {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed.slice(0, maxLen) : null;
}

/**
 * Extracts caller identity and session hints from MCP JSON-RPC `params`, tool
 * arguments, test context, and stdio process environment.
 *
 * @param {{
 *   params?: Record<string, unknown>,
 *   toolArgs?: Record<string, unknown>,
 *   context?: Record<string, unknown>,
 *   env?: Record<string, string | undefined>,
 *   defaultShimId?: string | null,
 * }} [input]
 */
export function extractCallerSessionHints({
  params = {},
  toolArgs = {},
  context = {},
  env = process.env,
  defaultShimId = null,
} = {}) {
  const meta =
    params &&
    typeof params === 'object' &&
    params._meta &&
    typeof params._meta === 'object' &&
    !Array.isArray(params._meta)
      ? /** @type {Record<string, unknown>} */ (params._meta)
      : {};

  const rawConvId =
    readNonEmptyString(context.callerConversationId) ??
    readNonEmptyString(meta.conversationId) ??
    readNonEmptyString(meta.callerConversationId) ??
    readNonEmptyString(env?.ANTIGRAVITY_CONVERSATION_ID);
  const callerConversationId =
    rawConvId && VALID_CONVERSATION_ID_RE.test(rawConvId) ? rawConvId : null;

  const rawRootConvId = readNonEmptyString(meta.rootConversationId);
  const rootConversationId =
    rawRootConvId && VALID_CONVERSATION_ID_RE.test(rawRootConvId)
      ? rawRootConvId
      : null;

  const metaSessionId =
    readNonEmptyString(context.metaSessionId) ??
    readNonEmptyString(meta.sessionId) ??
    readNonEmptyString(meta.agentId) ??
    readNonEmptyString(meta.subagentId);

  const sessionLabel =
    normalizeAgentLabel(toolArgs?.session) ??
    normalizeAgentLabel(toolArgs?.agentLabel) ??
    normalizeAgentLabel(meta.agentLabel) ??
    normalizeAgentLabel(meta.agentName) ??
    normalizeAgentLabel(meta.label);

  const shimInstanceId =
    readNonEmptyString(context.shimInstanceId) ??
    readNonEmptyString(defaultShimId);

  const callerSource =
    context.callerSource === 'sidepanel' ||
    env?.ANTIGRAVITY_BROWSER_CALLER_SOURCE === 'sidepanel'
      ? 'sidepanel'
      : 'mcp';

  return {
    callerConversationId,
    rootConversationId,
    metaSessionId,
    sessionLabel,
    shimInstanceId,
    callerSource,
  };
}
