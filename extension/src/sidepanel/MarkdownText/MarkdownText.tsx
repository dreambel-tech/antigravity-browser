import { Fragment, type ReactNode } from 'react';
import './MarkdownText.scss';

export interface MarkdownTextProps {
  content: string;
}

function sanitizeHref(rawUrl: string): string | null {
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

const INLINE_TOKEN_RE =
  /(`[^`]+`|\*\*[^*\n]+?\*\*|__[^_\n]+?__|(?<!\*)\*[^*\n]+?\*(?!\*)|\[[^\]]+\]\([^)\s]+\))/g;

function renderInline(text: string, keyPrefix: string): ReactNode[] {
  const nodes: ReactNode[] = [];
  let lastIndex = 0;
  let tokenIndex = 0;

  INLINE_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = INLINE_TOKEN_RE.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }
    const token = match[0];
    const key = `${keyPrefix}-t-${tokenIndex++}`;

    if (token.startsWith('`') && token.endsWith('`')) {
      nodes.push(
        <code key={key} className="markdown-text__inline-code">
          {token.slice(1, -1)}
        </code>
      );
    } else if (
      (token.startsWith('**') && token.endsWith('**')) ||
      (token.startsWith('__') && token.endsWith('__'))
    ) {
      nodes.push(
        <strong key={key} className="markdown-text__strong">
          {renderInline(token.slice(2, -2), key)}
        </strong>
      );
    } else if (token.startsWith('*') && token.endsWith('*')) {
      nodes.push(
        <em key={key} className="markdown-text__em">
          {renderInline(token.slice(1, -1), key)}
        </em>
      );
    } else if (token.startsWith('[')) {
      const splitIdx = token.indexOf('](');
      if (splitIdx > 0 && token.endsWith(')')) {
        const label = token.slice(1, splitIdx);
        const href = sanitizeHref(token.slice(splitIdx + 2, -1));
        if (href) {
          nodes.push(
            <a
              key={key}
              className="markdown-text__link"
              href={href}
              target="_blank"
              rel="noopener noreferrer"
            >
              {renderInline(label, key)}
            </a>
          );
        } else {
          nodes.push(token);
        }
      } else {
        nodes.push(token);
      }
    } else {
      nodes.push(token);
    }

    lastIndex = match.index + token.length;
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }

  return nodes;
}

function isBlockStarter(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return true;
  if (/^```/.test(trimmed)) return true;
  if (/^#{1,4}\s+/.test(trimmed)) return true;
  if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) return true;
  if (/^>\s?/.test(trimmed)) return true;
  if (/^\s*[-*]\s+/.test(line)) return true;
  if (/^\s*\d+\.\s+/.test(line)) return true;
  return false;
}

export function MarkdownText({ content }: MarkdownTextProps) {
  const lines = content.replace(/\r\n?/g, '\n').split('\n');
  const blocks: ReactNode[] = [];
  let i = 0;
  let blockKey = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    // Fenced code block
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
      blocks.push(
        <pre key={`b-${blockKey++}`} className="markdown-text__code-block">
          <code>{codeLines.join('\n')}</code>
        </pre>
      );
      continue;
    }

    // Heading
    const headingMatch = /^(#{1,4})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const key = `b-${blockKey++}`;
      const children = renderInline(headingMatch[2], key);
      if (level === 1) {
        blocks.push(
          <h1 key={key} className="markdown-text__heading markdown-text__heading--1">
            {children}
          </h1>
        );
      } else if (level === 2) {
        blocks.push(
          <h2 key={key} className="markdown-text__heading markdown-text__heading--2">
            {children}
          </h2>
        );
      } else if (level === 3) {
        blocks.push(
          <h3 key={key} className="markdown-text__heading markdown-text__heading--3">
            {children}
          </h3>
        );
      } else {
        blocks.push(
          <h4 key={key} className="markdown-text__heading markdown-text__heading--4">
            {children}
          </h4>
        );
      }
      i += 1;
      continue;
    }

    // Horizontal rule
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      blocks.push(<hr key={`b-${blockKey++}`} className="markdown-text__hr" />);
      i += 1;
      continue;
    }

    // Blockquote
    if (/^>\s?/.test(trimmed)) {
      const quoteLines: string[] = [];
      while (i < lines.length && /^>\s?/.test(lines[i].trim())) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ''));
        i += 1;
      }
      const key = `b-${blockKey++}`;
      blocks.push(
        <blockquote key={key} className="markdown-text__quote">
          {quoteLines.map((qLine, qIdx) => (
            <Fragment key={`${key}-q-${qIdx}`}>
              {qIdx > 0 ? <br /> : null}
              {renderInline(qLine, `${key}-q-${qIdx}`)}
            </Fragment>
          ))}
        </blockquote>
      );
      continue;
    }

    // Unordered list
    if (/^\s*[-*]\s+/.test(line)) {
      const items: Array<{ text: string; nested: boolean }> = [];
      while (i < lines.length) {
        const ulMatch = /^(\s*)[-*]\s+(.+)$/.exec(lines[i]);
        if (!ulMatch) break;
        items.push({
          nested: ulMatch[1].length >= 2,
          text: ulMatch[2],
        });
        i += 1;
      }
      const key = `b-${blockKey++}`;
      blocks.push(
        <ul key={key} className="markdown-text__list markdown-text__list--ul">
          {items.map((item, idx) => (
            <li
              key={`${key}-li-${idx}`}
              className={`markdown-text__list-item${
                item.nested ? ' markdown-text__list-item--nested' : ''
              }`}
            >
              {renderInline(item.text, `${key}-li-${idx}`)}
            </li>
          ))}
        </ul>
      );
      continue;
    }

    // Ordered list
    if (/^\s*\d+\.\s+/.test(line)) {
      const items: Array<{ text: string; nested: boolean }> = [];
      while (i < lines.length) {
        const olMatch = /^(\s*)\d+\.\s+(.+)$/.exec(lines[i]);
        if (!olMatch) break;
        items.push({
          nested: olMatch[1].length >= 2,
          text: olMatch[2],
        });
        i += 1;
      }
      const key = `b-${blockKey++}`;
      blocks.push(
        <ol key={key} className="markdown-text__list markdown-text__list--ol">
          {items.map((item, idx) => (
            <li
              key={`${key}-li-${idx}`}
              className={`markdown-text__list-item${
                item.nested ? ' markdown-text__list-item--nested' : ''
              }`}
            >
              {renderInline(item.text, `${key}-li-${idx}`)}
            </li>
          ))}
        </ol>
      );
      continue;
    }

    // Paragraph (join consecutive non-block lines)
    const paraLines: string[] = [line];
    i += 1;
    while (i < lines.length && !isBlockStarter(lines[i])) {
      paraLines.push(lines[i]);
      i += 1;
    }
    const key = `b-${blockKey++}`;
    blocks.push(
      <p key={key} className="markdown-text__paragraph">
        {paraLines.map((pLine, pIdx) => (
          <Fragment key={`${key}-p-${pIdx}`}>
            {pIdx > 0 ? <br /> : null}
            {renderInline(pLine, `${key}-p-${pIdx}`)}
          </Fragment>
        ))}
      </p>
    );
  }

  return <div className="markdown-text">{blocks}</div>;
}
