import { type FormEvent, type KeyboardEvent, useState } from 'react';
import { t } from '../../i18n';
import './PromptComposer.scss';

export interface PromptComposerProps {
  disabled: boolean;
  isStreaming: boolean;
  lit: boolean;
  isReadOnly: boolean;
  onSubmit: (content: string) => void;
  onStop: () => void;
  onStartNewChat: () => void;
}

export function PromptComposer({
  disabled,
  isStreaming,
  lit,
  isReadOnly,
  onSubmit,
  onStop,
  onStartNewChat,
}: PromptComposerProps) {
  const [draft, setDraft] = useState('');

  if (isReadOnly) {
    return (
      <div className="prompt-composer prompt-composer--readonly">
        <button
          type="button"
          className="prompt-composer__readonly-button"
          onClick={onStartNewChat}
        >
          {t('sidePanel.startInteractiveChat')}
        </button>
      </div>
    );
  }

  const submitCurrent = () => {
    const trimmed = draft.trim();
    if (!trimmed || disabled || isStreaming) {
      return;
    }
    setDraft('');
    onSubmit(trimmed);
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    submitCurrent();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      submitCurrent();
    }
  };

  return (
    <div className={`prompt-composer${lit ? ' en-lit' : ''}`}>
      {lit ? (
        <span className="en-lit__glow" aria-hidden="true">
          <i />
        </span>
      ) : null}

      <form
        className={`prompt-composer__pill${lit ? ' en-rim' : ''}`}
        onSubmit={handleSubmit}
      >
        <textarea
          className="prompt-composer__input"
          rows={1}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={t('sidePanel.composerPlaceholder')}
          aria-label={t('sidePanel.composerAriaLabel')}
          disabled={disabled}
        />

        {isStreaming ? (
          <button
            type="button"
            className="en-stop-iconbtn"
            aria-label={t('actions.stopAriaLabel')}
            title={t('actions.stopTakeOver')}
            onClick={onStop}
          >
            <svg width="12" height="12" viewBox="0 0 24 24" aria-hidden="true">
              <rect x="4" y="4" width="16" height="16" rx="3" fill="currentColor" />
            </svg>
          </button>
        ) : (
          <button
            type="submit"
            className="prompt-composer__send-button"
            aria-label={t('actions.sendMessage')}
            title={t('actions.sendMessage')}
            disabled={disabled || draft.trim().length === 0}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true">
              <path
                d="M12 5l6 6M12 5l-6 6M12 5v14"
                fill="none"
                stroke="currentColor"
                strokeWidth="2.2"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </svg>
          </button>
        )}
      </form>
    </div>
  );
}
