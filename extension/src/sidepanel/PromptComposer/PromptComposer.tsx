import {
  type FormEvent,
  type KeyboardEvent,
  useEffect,
  useRef,
  useState,
} from 'react';
import { t } from '../../i18n';
import type { ModelOption } from '../../shared/messages';
import './PromptComposer.scss';

export interface PromptComposerProps {
  disabled: boolean;
  isConnected: boolean;
  isStreaming: boolean;
  isAgentActive: boolean;
  lit: boolean;
  isReadOnly: boolean;
  isBusy: boolean;
  activeTabShared: boolean;
  sharedTabCount: number;
  models: ModelOption[];
  selectedModel: string;
  onSelectModel: (modelId: string) => void;
  onShareActiveTab: () => void;
  onSelectQuickPrompt: (prompt: string) => void;
  onSubmit: (content: string) => void;
  onStop: () => void;
}

export function PromptComposer({
  disabled,
  isConnected,
  isStreaming,
  isAgentActive,
  lit,
  isReadOnly,
  isBusy,
  activeTabShared,
  sharedTabCount,
  models,
  selectedModel,
  onSelectModel,
  onShareActiveTab,
  onSelectQuickPrompt,
  onSubmit,
  onStop,
}: PromptComposerProps) {
  const [draft, setDraft] = useState('');
  const [openPopover, setOpenPopover] = useState<'plus' | 'model' | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!openPopover) return;
    const handlePointerDown = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setOpenPopover(null);
      }
    };
    const handleEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpenPopover(null);
      }
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleEscape);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleEscape);
    };
  }, [openPopover]);

  const inputDisabled = disabled || !isConnected;
  const showStopButton = isStreaming || isAgentActive;

  const activeModelObj = models.find((m) => m.id === selectedModel);
  const activeModelLabel =
    activeModelObj?.label ??
    (selectedModel === 'auto' ? t('sidePanel.modelAuto') : selectedModel);

  const quickPrompts = [
    t('sidePanel.starterInspect'),
    t('sidePanel.starterConsole'),
    t('sidePanel.starterScreenshot'),
  ];

  const submitCurrent = () => {
    const trimmed = draft.trim();
    if (!trimmed || inputDisabled || isStreaming) {
      return;
    }
    setDraft('');
    setOpenPopover(null);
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
    <div
      ref={rootRef}
      className={`prompt-composer${lit ? ' en-lit' : ''}${
        !isConnected ? ' prompt-composer--offline' : ''
      }`}
    >
      {lit ? (
        <span className="en-lit__glow" aria-hidden="true">
          <i />
        </span>
      ) : null}

      <form
        className={`prompt-composer__card${lit ? ' en-rim' : ''}`}
        onSubmit={handleSubmit}
      >
        <textarea
          className="prompt-composer__input"
          rows={2}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={t(
            isReadOnly
              ? 'sidePanel.continuePlaceholder'
              : 'sidePanel.composerPlaceholder'
          )}
          aria-label={t('sidePanel.composerAriaLabel')}
          disabled={inputDisabled}
        />

        <div className="prompt-composer__toolbar">
          <div className="prompt-composer__left">
            <div className="prompt-composer__menu-anchor">
              <button
                type="button"
                className="prompt-composer__plus-button"
                aria-label={t('sidePanel.plusMenuAria')}
                aria-expanded={openPopover === 'plus'}
                title={t('sidePanel.plusMenuAria')}
                onClick={() =>
                  setOpenPopover((prev) => (prev === 'plus' ? null : 'plus'))
                }
              >
                <svg width="16" height="16" viewBox="0 0 24 24" aria-hidden="true">
                  <path
                    d="M12 5v14M5 12h14"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                  />
                </svg>
              </button>

              {openPopover === 'plus' ? (
                <div
                  className="prompt-composer__popover prompt-composer__popover--left"
                  role="menu"
                >
                  <button
                    type="button"
                    className="prompt-composer__popover-item"
                    role="menuitem"
                    disabled={isBusy}
                    onClick={() => {
                      setOpenPopover(null);
                      onShareActiveTab();
                    }}
                  >
                    <span>
                      {activeTabShared
                        ? t('actions.activeTabShared')
                        : t('actions.shareActiveTab')}
                    </span>
                    {activeTabShared ? (
                      <span className="prompt-composer__check" aria-hidden="true">
                        ✓
                      </span>
                    ) : null}
                  </button>

                  <div className="prompt-composer__popover-divider" />
                  <div className="prompt-composer__popover-label">
                    {t('sidePanel.quickPromptsLabel')}
                  </div>

                  {quickPrompts.map((prompt) => (
                    <button
                      key={prompt}
                      type="button"
                      className="prompt-composer__popover-item"
                      role="menuitem"
                      disabled={inputDisabled || isStreaming}
                      onClick={() => {
                        setOpenPopover(null);
                        onSelectQuickPrompt(prompt);
                      }}
                    >
                      <span>{prompt}</span>
                    </button>
                  ))}
                </div>
              ) : null}
            </div>

            {sharedTabCount > 0 ? (
              <span className="prompt-composer__tab-chip">
                {t('sidePanel.sharedTabBadge', { count: sharedTabCount })}
              </span>
            ) : null}
          </div>

          <div className="prompt-composer__right">
            <div className="prompt-composer__menu-anchor">
              <button
                type="button"
                className="prompt-composer__model-trigger"
                aria-label={t('sidePanel.modelSelectorAria')}
                aria-expanded={openPopover === 'model'}
                disabled={!isConnected}
                onClick={() =>
                  setOpenPopover((prev) => (prev === 'model' ? null : 'model'))
                }
              >
                <span className="prompt-composer__model-label">
                  {activeModelLabel}
                </span>
                <svg width="12" height="12" viewBox="0 0 24 24" aria-hidden="true">
                  <path
                    d="M6 9l6 6 6-6"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                  />
                </svg>
              </button>

              {openPopover === 'model' ? (
                <div
                  className="prompt-composer__popover prompt-composer__popover--right prompt-composer__popover--scrollable"
                  role="listbox"
                  aria-label={t('sidePanel.modelSelectorAria')}
                >
                  {models.map((item) => {
                    const isSelected = item.id === selectedModel;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        role="option"
                        aria-selected={isSelected}
                        className={`prompt-composer__popover-item${
                          isSelected
                            ? ' prompt-composer__popover-item--selected'
                            : ''
                        }`}
                        onClick={() => {
                          onSelectModel(item.id);
                          setOpenPopover(null);
                        }}
                      >
                        <span className="prompt-composer__popover-item-label">
                          {item.label}
                        </span>
                        {isSelected ? (
                          <span className="prompt-composer__check" aria-hidden="true">
                            ✓
                          </span>
                        ) : null}
                      </button>
                    );
                  })}
                </div>
              ) : null}
            </div>

            {showStopButton ? (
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
                disabled={inputDisabled || draft.trim().length === 0}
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
          </div>
        </div>
      </form>
    </div>
  );
}
