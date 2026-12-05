export type InlineNode =
  | { type: 'text'; text: string }
  | { type: 'code'; text: string }
  | { type: 'strong'; children: InlineNode[] }
  | { type: 'em'; children: InlineNode[] }
  | { type: 'link'; href: string; children: InlineNode[] }
  | { type: 'file'; href: string; filePath: string; children: InlineNode[] };

export interface ListItemNode {
  nested: boolean;
  children: InlineNode[];
}

export type MarkdownBlock =
  | { type: 'code'; text: string }
  | { type: 'heading'; level: 1 | 2 | 3 | 4; children: InlineNode[] }
  | { type: 'hr' }
  | { type: 'quote'; lines: InlineNode[][] }
  | { type: 'ul'; items: ListItemNode[] }
  | { type: 'ol'; items: ListItemNode[] }
  | { type: 'paragraph'; lines: InlineNode[][] };

const MAX_INLINE_DEPTH = 6;
const INLINE_TOKEN_SOURCE =
  '(`[^`]+`|\\*\\*[^*\\n]+?\\*\\*|__[^_\\n]+?__|(?<!\\*)\\*[^*\\n]+?\\*(?!\\*)|\\[[^\\]]+\\]\\([^)\\s]+\\)|https?:\\/\\/[^\\s<>"\'`]+)';

const HEADING_RE = /^(#{1,4})\s+(.+)$/;
const HR_RE = /^(-{3,}|\*{3,}|_{3,})$/;
const QUOTE_RE = /^>\s?/;
const UL_ITEM_RE = /^(\s*)[-*]\s+(.*)$/;
const OL_ITEM_RE = /^(\s*)\d+\.\s+(.*)$/;
const CONTROL_CHAR_RE = /[\u0000-\u001f]/;

export function sanitizeHref(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.href;
    }
  } catch {
    // Ignore malformed URLs.
  }
  return null;
}

export function parseFileHref(
  rawUrl: string
): { href: string; filePath: string } | null {
  try {
    const trimmed = rawUrl.trim();
    if (!trimmed || CONTROL_CHAR_RE.test(trimmed)) {
      return null;
    }
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'file:') {
      return null;
    }
    let decoded = decodeURIComponent(parsed.pathname);
    if (CONTROL_CHAR_RE.test(decoded)) {
      return null;
    }
    if (/^\/[a-zA-Z]:\//.test(decoded)) {
      decoded = decoded.slice(1);
    }
    if (!decoded) {
      return null;
    }
    return { href: parsed.href, filePath: decoded };
  } catch {
    return null;
  }
}

function splitBareUrlTrailing(token: string): { cleanUrl: string; trailingText: string } {
  let cleanUrl = token;
  while (cleanUrl.length > 0) {
    const lastChar = cleanUrl[cleanUrl.length - 1];
    if ('.,;:!?'.includes(lastChar)) {
      cleanUrl = cleanUrl.slice(0, -1);
      continue;
    }
    if (lastChar === ')') {
      const openParens = (cleanUrl.match(/\(/g) ?? []).length;
      const closeParens = (cleanUrl.match(/\)/g) ?? []).length;
      if (closeParens > openParens) {
        cleanUrl = cleanUrl.slice(0, -1);
        continue;
      }
    }
    break;
  }
  return {
    cleanUrl,
    trailingText: token.slice(cleanUrl.length),
  };
}

export function parseInlineTokens(text: string, depth = 0): InlineNode[] {
  if (!text) {
    return [];
  }
  if (depth >= MAX_INLINE_DEPTH) {
    return [{ type: 'text', text }];
  }

  const nodes: InlineNode[] = [];
  // Fresh RegExp instance per call so recursive calls never reset an outer loop's lastIndex.
  const tokenRe = new RegExp(INLINE_TOKEN_SOURCE, 'g');
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = tokenRe.exec(text)) !== null) {
    const token = match[0];
    if (token.length === 0) {
      tokenRe.lastIndex = match.index + 1;
      continue;
    }

    if (match.index > lastIndex) {
      nodes.push({ type: 'text', text: text.slice(lastIndex, match.index) });
    }

    if (token.startsWith('`') && token.endsWith('`')) {
      nodes.push({ type: 'code', text: token.slice(1, -1) });
    } else if (
      (token.startsWith('**') && token.endsWith('**')) ||
      (token.startsWith('__') && token.endsWith('__'))
    ) {
      nodes.push({
        type: 'strong',
        children: parseInlineTokens(token.slice(2, -2), depth + 1),
      });
    } else if (token.startsWith('*') && token.endsWith('*')) {
      nodes.push({
        type: 'em',
        children: parseInlineTokens(token.slice(1, -1), depth + 1),
      });
    } else if (token.startsWith('[')) {
      const splitIdx = token.indexOf('](');
      if (splitIdx > 0 && token.endsWith(')')) {
        const label = token.slice(1, splitIdx);
        const rawTarget = token.slice(splitIdx + 2, -1);
        const href = sanitizeHref(rawTarget);
        if (href) {
          nodes.push({
            type: 'link',
            href,
            children: parseInlineTokens(label, depth + 1),
          });
        } else {
          const fileTarget = parseFileHref(rawTarget);
          if (fileTarget) {
            nodes.push({
              type: 'file',
              href: fileTarget.href,
              filePath: fileTarget.filePath,
              children: parseInlineTokens(label, depth + 1),
            });
          } else {
            nodes.push({ type: 'text', text: token });
          }
        }
      } else {
        nodes.push({ type: 'text', text: token });
      }
    } else if (token.startsWith('http://') || token.startsWith('https://')) {
      const { cleanUrl, trailingText } = splitBareUrlTrailing(token);
      const href = sanitizeHref(cleanUrl);
      if (href) {
        nodes.push({
          type: 'link',
          href,
          children: [{ type: 'text', text: cleanUrl }],
        });
        if (trailingText) {
          nodes.push({ type: 'text', text: trailingText });
        }
      } else {
        nodes.push({ type: 'text', text: token });
      }
    } else {
      nodes.push({ type: 'text', text: token });
    }

    lastIndex = match.index + token.length;
  }

  if (lastIndex < text.length) {
    nodes.push({ type: 'text', text: text.slice(lastIndex) });
  }

  return nodes;
}

function isBlockStarter(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return true;
  if (trimmed.startsWith('```')) return true;
  if (HEADING_RE.test(trimmed)) return true;
  if (HR_RE.test(trimmed)) return true;
  if (QUOTE_RE.test(trimmed)) return true;
  if (UL_ITEM_RE.test(line)) return true;
  if (OL_ITEM_RE.test(line)) return true;
  return false;
}

export function parseMarkdownBlocks(content: string): MarkdownBlock[] {
  const lines = content.replace(/\r\n?/g, '\n').split('\n');
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const startIndex = i;
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    if (trimmed.startsWith('```')) {
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length && lines[i].trim().startsWith('```')) {
        i += 1;
      }
      blocks.push({ type: 'code', text: codeLines.join('\n') });
      continue;
    }

    const headingMatch = HEADING_RE.exec(trimmed);
    if (headingMatch) {
      const level = Math.min(4, Math.max(1, headingMatch[1].length)) as 1 | 2 | 3 | 4;
      blocks.push({
        type: 'heading',
        level,
        children: parseInlineTokens(headingMatch[2]),
      });
      i += 1;
      continue;
    }

    if (HR_RE.test(trimmed)) {
      blocks.push({ type: 'hr' });
      i += 1;
      continue;
    }

    if (QUOTE_RE.test(trimmed)) {
      const quoteLines: InlineNode[][] = [];
      while (i < lines.length && QUOTE_RE.test(lines[i].trim())) {
        quoteLines.push(parseInlineTokens(lines[i].trim().replace(QUOTE_RE, '')));
        i += 1;
      }
      blocks.push({ type: 'quote', lines: quoteLines });
      continue;
    }

    if (UL_ITEM_RE.test(line)) {
      const items: ListItemNode[] = [];
      while (i < lines.length) {
        const ulMatch = UL_ITEM_RE.exec(lines[i]);
        if (!ulMatch) break;
        const itemText = ulMatch[2].trim();
        if (itemText.length > 0) {
          items.push({
            nested: ulMatch[1].length >= 2,
            children: parseInlineTokens(ulMatch[2]),
          });
        }
        i += 1;
      }
      if (items.length > 0) {
        blocks.push({ type: 'ul', items });
      }
      continue;
    }

    if (OL_ITEM_RE.test(line)) {
      const items: ListItemNode[] = [];
      while (i < lines.length) {
        const olMatch = OL_ITEM_RE.exec(lines[i]);
        if (!olMatch) break;
        const itemText = olMatch[2].trim();
        if (itemText.length > 0) {
          items.push({
            nested: olMatch[1].length >= 2,
            children: parseInlineTokens(olMatch[2]),
          });
        }
        i += 1;
      }
      if (items.length > 0) {
        blocks.push({ type: 'ol', items });
      }
      continue;
    }

    const paraLines: InlineNode[][] = [parseInlineTokens(line)];
    i += 1;
    while (i < lines.length && !isBlockStarter(lines[i])) {
      paraLines.push(parseInlineTokens(lines[i]));
      i += 1;
    }
    blocks.push({ type: 'paragraph', lines: paraLines });

    if (i <= startIndex) {
      i = startIndex + 1;
    }
  }

  return blocks;
}
