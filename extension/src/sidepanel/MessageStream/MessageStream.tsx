import { useEffect, useRef } from 'react';
import { t } from '../../i18n';
import type { ChatMessage } from '../../shared/messages';
import './MessageStream.scss';

export interface MessageStreamProps {
  messages: ChatMessage[];
  isStreaming: boolean;
  isReadOnly: boolean;
  isConnected: boolean;
  onReconnect: () => void;
}

type ToolHue = 'read' | 'search' | 'act';

function classifyToolHue(toolName: string): ToolHue {
  const lower = toolName.toLowerCase();
  if (
    lower.includes('list') ||
    lower.includes('console') ||
    lower.includes('network') ||
    lower.includes('wait') ||
    lower.includes('search')
  ) {
    return 'search';
  }
  if (
    lower.includes('click') ||
    lower.includes('type') ||
    lower.includes('press') ||
    lower.includes('select') ||
    lower.includes('scroll') ||
    lower.includes('navigate') ||
    lower.includes('open_tab') ||
    lower.includes('close_tab')
  ) {
    return 'act';
  }
  return 'read';
}

export function MessageStream({
  messages,
  isStreaming,
  isReadOnly,
  isConnected,
  onReconnect,
}: MessageStreamProps) {
  const endRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [messages, isStreaming]);

  return (
    <section
      className="message-stream"
      aria-label={t('sidePanel.chatFeedAria')}
    >
      {isReadOnly ? (
        <div className="message-stream__readonly-banner" role="status">
          <p className="message-stream__readonly-copy">
            {t('sidePanel.readOnlyBanner')}
          </p>
        </div>
      ) : null}

      {messages.length > 0 && !isConnected ? (
        <div className="message-stream__offline-bar" role="status">
          <span className="message-stream__offline-copy">
            {t('sidePanel.offlineInline')}
          </span>
          <button
            type="button"
            className="message-stream__reconnect-button"
            onClick={onReconnect}
          >
            {t('actions.reconnect')}
          </button>
        </div>
      ) : null}

      {messages.length === 0 ? (
        <div className="message-stream__empty">
          {!isConnected ? (
            <>
              <h2 className="message-stream__empty-title">
                {t('sidePanel.offlineTitle')}
              </h2>
              <p className="message-stream__empty-subtitle">
                {t('sidePanel.offlineSubtitle')}
              </p>
              <button
                type="button"
                className="message-stream__reconnect-button message-stream__reconnect-button--centered"
                onClick={onReconnect}
              >
                {t('actions.reconnect')}
              </button>
            </>
          ) : (
            <>
              <h2 className="message-stream__empty-title">
                {t('sidePanel.emptyTitle')}
              </h2>
              <p className="message-stream__empty-subtitle">
                {t('sidePanel.emptySubtitle')}
              </p>
            </>
          )}
        </div>
      ) : (
        <div className="message-stream__list">
          {messages.map((message, index) => {
            const isLast = index === messages.length - 1;
            const isPendingPlaceholder =
              isStreaming &&
              isLast &&
              message.role === 'assistant' &&
              message.content.length === 0;

            return (
              <article
                key={message.id}
                className={`message-stream__item message-stream__item--${message.role}`}
              >
                {message.role === 'user' ? (
                  <p className="message-stream__user-bubble">{message.content}</p>
                ) : (
                  <div className="message-stream__assistant-block">
                    {message.tools && message.tools.length > 0 ? (
                      <div className="message-stream__tools">
                        {message.tools.map((tool, toolIdx) => {
                          const hue = classifyToolHue(tool.name);
                          return (
                            <span
                              key={`${message.id}-tool-${toolIdx}`}
                              className={`message-stream__tool-badge message-stream__tool-badge--${hue}`}
                            >
                              <span
                                className="message-stream__tool-dot"
                                aria-hidden="true"
                              />
                              <span className="message-stream__tool-name">
                                {tool.name}
                              </span>
                            </span>
                          );
                        })}
                      </div>
                    ) : null}

                    {isPendingPlaceholder ? (
                      <p className="message-stream__pending">
                        {t('sidePanel.streamingPending')}
                      </p>
                    ) : (
                      <div className="message-stream__assistant-text">
                        {message.content}
                      </div>
                    )}
                  </div>
                )}
              </article>
            );
          })}
          <div ref={endRef} />
        </div>
      )}
    </section>
  );
}
