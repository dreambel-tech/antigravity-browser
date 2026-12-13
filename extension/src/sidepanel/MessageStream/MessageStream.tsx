import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Icon } from '../../components/Icon';
import { t } from '../../i18n';
import type {
  AgentSessionSummary,
  ChatMessage,
  ChatToolStep,
  ExternalAppHandoff,
  SharedTabSummary,
} from '../../shared/messages';
import { AppHandoffCard } from '../AppHandoffCard';
import { MarkdownText } from '../MarkdownText';
import './MessageStream.scss';

export interface MessageStreamProps {
  conversationId?: string | null;
  messages: ChatMessage[];
  externalHandoff?: ExternalAppHandoff | null;
  externalHandoffs?: ExternalAppHandoff[];
  activeSessions?: AgentSessionSummary[];
  sharedTabs?: SharedTabSummary[];
  isStreaming: boolean;
  isConnected: boolean;
  onReconnect: () => void;
  onOpenLocalFile?: (filePath: string, reveal?: boolean) => void;
  onOpenHandoffInExtension?: (conversationId: string) => void;
  onOpenHandoffInApp?: (conversationId: string | null) => void;
  onStartNewChatFromHandoff?: () => void;
  onDismissHandoff?: (sessionKey?: string) => void;
  onRemoveHandoffAction?: (
    actionId: string,
    index: number,
    sessionKey?: string
  ) => void;
  onFocusTab?: (tabId: number) => void;
}

function getStepDisplayText(step: ChatToolStep): string {
  if (step.label && step.label.trim()) {
    return step.label.trim();
  }
  const readable = step.name.replace(/_/g, ' ').trim();
  if (!readable) return 'Working';
  return `${readable[0].toUpperCase()}${readable.slice(1)}`;
}

function getActiveStepLabel(tools?: ChatToolStep[]): string {
  if (!tools || tools.length === 0) {
    return t('sidePanel.thinkingLabel');
  }
  const running = [...tools].reverse().find((step) => step.status === 'running');
  if (running) {
    return getStepDisplayText(running);
  }
  return t('sidePanel.thinkingLabel');
}

function formatDuration(seconds: number, minSeconds = 1): string {
  const total = Math.max(minSeconds, Math.round(seconds));
  if (total < 60) {
    return `${total}s`;
  }
  const mins = Math.floor(total / 60);
  const rem = total % 60;
  return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
}

function formatWorkedSummary(
  stepCount: number,
  durationSeconds?: number
): string {
  const duration =
    typeof durationSeconds === 'number' && Number.isFinite(durationSeconds)
      ? formatDuration(durationSeconds)
      : null;

  if (stepCount > 0 && duration !== null) {
    return t('sidePanel.workedSteps', { count: stepCount, duration });
  }
  if (duration !== null) {
    return t('sidePanel.workedFor', { duration });
  }
  return t('sidePanel.stepsCompleted', { count: stepCount });
}

export function MessageStream({
  conversationId = null,
  messages,
  externalHandoff = null,
  externalHandoffs = [],
  activeSessions = [],
  sharedTabs = [],
  isStreaming,
  isConnected,
  onReconnect,
  onOpenLocalFile,
  onOpenHandoffInExtension,
  onOpenHandoffInApp,
  onStartNewChatFromHandoff,
  onDismissHandoff,
  onRemoveHandoffAction,
  onFocusTab,
}: MessageStreamProps) {
  const containerRef = useRef<HTMLElement | null>(null);
  const lastScrolledStateRef = useRef<{
    conversationId: string | null;
    firstMessageId: string | null;
    count: number;
  }>({
    conversationId: null,
    firstMessageId: null,
    count: 0,
  });
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [expandedSteps, setExpandedSteps] = useState<Record<string, boolean>>({});

  useLayoutEffect(() => {
    const container = containerRef.current;
    const prev = lastScrolledStateRef.current;
    const firstMessageId = messages[0]?.id ?? null;
    const nextState = {
      conversationId,
      firstMessageId,
      count: messages.length,
    };
    lastScrolledStateRef.current = nextState;

    if (!container || messages.length === 0) {
      return;
    }

    const isConversationLoad =
      prev.count === 0 ||
      prev.conversationId !== conversationId ||
      prev.firstMessageId !== firstMessageId;

    if (isConversationLoad) {
      container.scrollTop = container.scrollHeight;
      return;
    }

    const distanceFromBottom =
      container.scrollHeight - container.scrollTop - container.clientHeight;
    const isNewTurn = messages.length > prev.count;

    if (isNewTurn) {
      container.scrollTop = container.scrollHeight;
    } else if (isStreaming && distanceFromBottom < 120) {
      container.scrollTop = container.scrollHeight;
    }
  }, [conversationId, messages, isStreaming]);

  useEffect(() => {
    setExpandedSteps({});
  }, [conversationId]);

  useEffect(() => {
    if (!isStreaming) {
      setElapsedSeconds(0);
      return;
    }
    setElapsedSeconds(0);
    const timer = setInterval(() => {
      setElapsedSeconds((prev) => prev + 1);
    }, 1000);
    return () => {
      clearInterval(timer);
    };
  }, [isStreaming]);

  const toggleSteps = (messageId: string) => {
    setExpandedSteps((prev) => ({
      ...prev,
      [messageId]: !prev[messageId],
    }));
  };

  const renderStepsList = (
    messageId: string,
    steps: ChatToolStep[],
    isLive: boolean
  ) => (
    <ul className="message-stream__steps">
      {steps.map((step, stepIdx) => {
        const isStepRunning = step.status === 'running' && isLive;
        const stepModifier =
          step.status === 'running' && !isLive ? 'stopped' : step.status;
        const iconName =
          step.status === 'done'
            ? 'check'
            : step.status === 'error'
              ? 'error'
              : isLive
                ? 'progress_activity'
                : 'more_horiz';
        return (
          <li
            key={`${messageId}-step-${stepIdx}`}
            className={`message-stream__step message-stream__step--${stepModifier}`}
          >
            <span className="message-stream__step-icon" aria-hidden="true">
              <Icon
                name={iconName}
                size={15}
                className={
                  isStepRunning ? 'message-stream__spinner' : undefined
                }
              />
            </span>
            <span className="message-stream__step-label">
              {getStepDisplayText(step)}
            </span>
          </li>
        );
      })}
    </ul>
  );

  const hasMultiAgentBadge =
    externalHandoffs.length >= 2 || activeSessions.length >= 2;

  return (
    <section
      ref={containerRef}
      className="message-stream"
      aria-label={t('sidePanel.chatFeedAria')}
    >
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
        !isConnected ? (
          <div className="message-stream__empty">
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
          </div>
        ) : externalHandoff &&
          onOpenHandoffInExtension &&
          onOpenHandoffInApp ? (
          <AppHandoffCard
            handoff={externalHandoff}
            variant="hero"
            sharedTabs={sharedTabs}
            showAgentBadge={hasMultiAgentBadge}
            onOpenInExtension={onOpenHandoffInExtension}
            onOpenInApp={onOpenHandoffInApp}
            onStartNewChat={onStartNewChatFromHandoff}
            onDismiss={onDismissHandoff}
            onRemoveAction={onRemoveHandoffAction}
            onFocusTab={onFocusTab}
          />
        ) : (
          <div className="message-stream__empty">
            <h2 className="message-stream__empty-title">
              {t('sidePanel.emptyTitle')}
            </h2>
            <p className="message-stream__empty-subtitle">
              {t('sidePanel.emptySubtitle')}
            </p>
          </div>
        )
      ) : (
        <>
          {externalHandoff &&
          onOpenHandoffInExtension &&
          onOpenHandoffInApp ? (
            <AppHandoffCard
              handoff={externalHandoff}
              variant="compact"
              sharedTabs={sharedTabs}
              showAgentBadge={hasMultiAgentBadge}
              onOpenInExtension={onOpenHandoffInExtension}
              onOpenInApp={onOpenHandoffInApp}
              onDismiss={onDismissHandoff}
              onRemoveAction={onRemoveHandoffAction}
              onFocusTab={onFocusTab}
            />
          ) : null}
          <div className="message-stream__list">
          {messages.map((message, index) => {
            const isLast = index === messages.length - 1;
            const isActiveStream =
              isStreaming && isLast && message.role === 'assistant';
            const steps = message.tools ?? [];
            const hasStepsOrDuration =
              steps.length > 0 || typeof message.durationSeconds === 'number';
            const isExpanded = Boolean(expandedSteps[message.id]);

            return (
              <article
                key={message.id}
                className={`message-stream__item message-stream__item--${message.role}`}
              >
                {message.role === 'user' ? (
                  <>
                    {message.attachments && message.attachments.length > 0 ? (
                      <div className="message-stream__user-attachments">
                        {message.attachments.map((att, attIdx) => (
                          <span
                            key={`${message.id}-att-${attIdx}`}
                            className={`message-stream__attachment-chip${
                              att.kind === 'image'
                                ? ' message-stream__attachment-chip--image'
                                : ''
                            }`}
                            title={att.preview || att.label}
                          >
                            {att.kind === 'image' && att.dataUrl ? (
                              <img
                                className="message-stream__attachment-thumb"
                                src={att.dataUrl}
                                alt=""
                              />
                            ) : (
                              <Icon name="format_quote" size={13} />
                            )}
                            <span>{att.label}</span>
                          </span>
                        ))}
                      </div>
                    ) : null}
                    <p className="message-stream__user-bubble">{message.content}</p>
                  </>
                ) : (
                  <div className="message-stream__assistant-block">
                    {isActiveStream ? (
                      <div className="message-stream__activity" role="status">
                        {steps.length > 0 ? (
                          <button
                            type="button"
                            className="message-stream__activity-toggle message-stream__activity-toggle--live"
                            aria-expanded={isExpanded}
                            aria-label={t('sidePanel.toggleLiveStepsAria')}
                            onClick={() => toggleSteps(message.id)}
                          >
                            <span
                              className="message-stream__live-loader"
                              aria-hidden="true"
                            >
                              <Icon
                                name="progress_activity"
                                size={15}
                                className="message-stream__spinner"
                              />
                            </span>
                            <span className="message-stream__pending">
                              {t('sidePanel.workingElapsed', {
                                label: getActiveStepLabel(steps),
                                duration: formatDuration(elapsedSeconds, 0),
                              })}
                            </span>
                            <span className="message-stream__step-count">
                              {steps.length}
                            </span>
                            <Icon
                              name="chevron_right"
                              size={16}
                              className={`message-stream__chevron${
                                isExpanded
                                  ? ' message-stream__chevron--open'
                                  : ''
                              }`}
                            />
                          </button>
                        ) : (
                          <div className="message-stream__activity-live">
                            <span
                              className="message-stream__live-loader"
                              aria-hidden="true"
                            >
                              <Icon
                                name="progress_activity"
                                size={15}
                                className="message-stream__spinner"
                              />
                            </span>
                            <span className="message-stream__pending">
                              {t('sidePanel.workingElapsed', {
                                label: getActiveStepLabel(steps),
                                duration: formatDuration(elapsedSeconds, 0),
                              })}
                            </span>
                          </div>
                        )}

                        {isExpanded && steps.length > 0
                          ? renderStepsList(message.id, steps, true)
                          : null}
                      </div>
                    ) : hasStepsOrDuration ? (
                      <div className="message-stream__activity">
                        <button
                          type="button"
                          className="message-stream__activity-toggle"
                          aria-expanded={isExpanded}
                          aria-label={t('sidePanel.toggleStepsAria')}
                          onClick={() => toggleSteps(message.id)}
                        >
                          <span>
                            {formatWorkedSummary(
                              steps.length,
                              message.durationSeconds
                            )}
                          </span>
                          {steps.length > 0 ? (
                            <Icon
                              name="chevron_right"
                              size={17}
                              className={`message-stream__chevron${
                                isExpanded
                                  ? ' message-stream__chevron--open'
                                  : ''
                              }`}
                            />
                          ) : null}
                        </button>

                        {isExpanded && steps.length > 0
                          ? renderStepsList(message.id, steps, false)
                          : null}
                      </div>
                    ) : null}

                    {message.content ? (
                      <div className="message-stream__assistant-text">
                        <MarkdownText
                          content={message.content}
                          onOpenLocalFile={onOpenLocalFile}
                        />
                      </div>
                    ) : null}
                  </div>
                )}
              </article>
            );
          })}
          </div>
        </>
      )}
    </section>
  );
}
