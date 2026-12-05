import { Fragment, type ReactNode } from 'react';
import { Icon } from '../../components/Icon';
import {
  type InlineNode,
  parseMarkdownBlocks,
} from './markdownParser';
import './MarkdownText.scss';

export interface MarkdownTextProps {
  content: string;
  onOpenLocalFile?: (filePath: string, reveal?: boolean) => void;
}

function renderInlineNodes(
  nodes: InlineNode[],
  keyPrefix: string,
  onOpenLocalFile?: (filePath: string, reveal?: boolean) => void
): ReactNode[] {
  return nodes.map((node, index) => {
    const key = `${keyPrefix}-n-${index}`;
    switch (node.type) {
      case 'text':
        return <Fragment key={key}>{node.text}</Fragment>;
      case 'code':
        return (
          <code key={key} className="markdown-text__inline-code">
            {node.text}
          </code>
        );
      case 'strong':
        return (
          <strong key={key} className="markdown-text__strong">
            {renderInlineNodes(node.children, key, onOpenLocalFile)}
          </strong>
        );
      case 'em':
        return (
          <em key={key} className="markdown-text__em">
            {renderInlineNodes(node.children, key, onOpenLocalFile)}
          </em>
        );
      case 'link':
        return (
          <a
            key={key}
            className="markdown-text__link"
            href={node.href}
            target="_blank"
            rel="noopener noreferrer"
            title={node.href}
          >
            {renderInlineNodes(node.children, key, onOpenLocalFile)}
          </a>
        );
      case 'file':
        return (
          <button
            key={key}
            type="button"
            className="markdown-text__file-link"
            title={node.filePath}
            onClick={(event) =>
              onOpenLocalFile?.(node.filePath, event.shiftKey || event.altKey)
            }
          >
            <Icon
              name="description"
              size={15}
              className="markdown-text__file-icon"
            />
            <span className="markdown-text__file-label">
              {renderInlineNodes(node.children, key, onOpenLocalFile)}
            </span>
          </button>
        );
    }
  });
}

export function MarkdownText({ content, onOpenLocalFile }: MarkdownTextProps) {
  const blocks = parseMarkdownBlocks(content);

  return (
    <div className="markdown-text">
      {blocks.map((block, blockIdx) => {
        const key = `b-${blockIdx}`;
        switch (block.type) {
          case 'code':
            return (
              <pre key={key} className="markdown-text__code-block">
                <code>{block.text}</code>
              </pre>
            );
          case 'heading': {
            const children = renderInlineNodes(block.children, key, onOpenLocalFile);
            if (block.level === 1) {
              return (
                <h1 key={key} className="markdown-text__heading markdown-text__heading--1">
                  {children}
                </h1>
              );
            }
            if (block.level === 2) {
              return (
                <h2 key={key} className="markdown-text__heading markdown-text__heading--2">
                  {children}
                </h2>
              );
            }
            if (block.level === 3) {
              return (
                <h3 key={key} className="markdown-text__heading markdown-text__heading--3">
                  {children}
                </h3>
              );
            }
            return (
              <h4 key={key} className="markdown-text__heading markdown-text__heading--4">
                {children}
              </h4>
            );
          }
          case 'hr':
            return <hr key={key} className="markdown-text__hr" />;
          case 'quote':
            return (
              <blockquote key={key} className="markdown-text__quote">
                {block.lines.map((lineNodes, qIdx) => (
                  <Fragment key={`${key}-q-${qIdx}`}>
                    {qIdx > 0 ? <br /> : null}
                    {renderInlineNodes(lineNodes, `${key}-q-${qIdx}`, onOpenLocalFile)}
                  </Fragment>
                ))}
              </blockquote>
            );
          case 'ul':
            return (
              <ul key={key} className="markdown-text__list markdown-text__list--ul">
                {block.items.map((item, idx) => (
                  <li
                    key={`${key}-li-${idx}`}
                    className={`markdown-text__list-item${
                      item.nested ? ' markdown-text__list-item--nested' : ''
                    }`}
                  >
                    {renderInlineNodes(item.children, `${key}-li-${idx}`, onOpenLocalFile)}
                  </li>
                ))}
              </ul>
            );
          case 'ol':
            return (
              <ol key={key} className="markdown-text__list markdown-text__list--ol">
                {block.items.map((item, idx) => (
                  <li
                    key={`${key}-li-${idx}`}
                    className={`markdown-text__list-item${
                      item.nested ? ' markdown-text__list-item--nested' : ''
                    }`}
                  >
                    {renderInlineNodes(item.children, `${key}-li-${idx}`, onOpenLocalFile)}
                  </li>
                ))}
              </ol>
            );
          case 'paragraph':
            return (
              <p key={key} className="markdown-text__paragraph">
                {block.lines.map((lineNodes, pIdx) => (
                  <Fragment key={`${key}-p-${pIdx}`}>
                    {pIdx > 0 ? <br /> : null}
                    {renderInlineNodes(lineNodes, `${key}-p-${pIdx}`, onOpenLocalFile)}
                  </Fragment>
                ))}
              </p>
            );
        }
      })}
    </div>
  );
}
