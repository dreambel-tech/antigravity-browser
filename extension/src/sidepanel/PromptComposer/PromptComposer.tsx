import {
  type FormEvent,
  type KeyboardEvent,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Icon } from '../../components/Icon';
import { t } from '../../i18n';
import type {
  AgentTabGroupColor,
  ExternalAppHandoff,
  ModelOption,
  RegionCaptureAttachment,
  SharedTabSummary,
  TextSelectionContext,
} from '../../shared/messages';

export interface AgentGroupOption {
  sessionKey: string;
  label: string;
  color: AgentTabGroupColor;
  tabCount: number;
  firstTabId: number | null;
  appConversationId: string | null;
  hasHandoff: boolean;
  isRunning: boolean;
}
import { EffortSlider } from './EffortSlider';
import {
  type ModelFamily,
  findSelectionState,
  formatEffortLabel,
  groupModelFamilies,
  resolveModelForFamilySwitch,
} from './modelFamilies';
import './PromptComposer.scss';

export interface PromptComposerProps {
  disabled: boolean;
  isConnected: boolean;
  isStreaming: boolean;
  isAgentActive: boolean;
  isReadOnly: boolean;
  isForkUnlocked: boolean;
  isBusy: boolean;
  activeTabShared: boolean;
  sharedTabs: SharedTabSummary[];
  tabsTitle?: string | null;
  agentGroups?: AgentGroupOption[];
  selectedGroupKey?: string | null;
  onSelectGroup?: (group: AgentGroupOption) => void;
  onStopGroup?: (sessionKey: string) => void;
  textSelection: TextSelectionContext | null;
  regionCaptures: RegionCaptureAttachment[];
  handoffContext?: ExternalAppHandoff | null;
  focusSignal?: number;
  isCapturingRegion: boolean;
  models: ModelOption[];
  selectedModel: string;
  onUnlockFork: () => void;
  onCancelFork: () => void;
  onSelectModel: (modelId: string) => void;
  onToggleActiveTabShare: () => void;
  onFocusTab: (tabId: number) => void;
  onUnshareTab: (tabId: number) => void;
  onUnshareAllTabs: () => void;
  onDismissSelection: () => void;
  onDismissHandoffContext?: () => void;
  onRemoveCapture: (captureId: string) => void;
  onStartRegionCapture: () => void;
  onSelectQuickPrompt: (prompt: string) => void;
  onSubmit: (content: string) => void;
  onStop: () => void;
}

function tryHostname(rawUrl: string): string {
  if (!rawUrl) return '';
  try {
    return new URL(rawUrl).hostname;
  } catch {
    return '';
  }
}

export function PromptComposer({
  disabled,
  isConnected,
  isStreaming,
  isAgentActive,
  isReadOnly,
  isForkUnlocked,
  isBusy,
  activeTabShared,
  sharedTabs,
  tabsTitle = null,
  agentGroups = [],
  selectedGroupKey = null,
  onSelectGroup,
  onStopGroup,
  textSelection,
  regionCaptures,
  handoffContext = null,
  focusSignal = 0,
  isCapturingRegion,
  models,
  selectedModel,
  onUnlockFork,
  onCancelFork,
  onSelectModel,
  onToggleActiveTabShare,
  onFocusTab,
  onUnshareTab,
  onUnshareAllTabs,
  onDismissSelection,
  onDismissHandoffContext,
  onRemoveCapture,
  onStartRegionCapture,
  onSelectQuickPrompt,
  onSubmit,
  onStop,
}: PromptComposerProps) {
  const [draft, setDraft] = useState('');
  const [openPopover, setOpenPopover] = useState<
    'plus' | 'tabs' | 'groups' | 'model' | null
  >(null);
  const [showMoreModels, setShowMoreModels] = useState(false);
  const plusAnchorRef = useRef<HTMLDivElement | null>(null);
  const tabsAnchorRef = useRef<HTMLDivElement | null>(null);
  const groupsAnchorRef = useRef<HTMLDivElement | null>(null);
  const modelAnchorRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const families = useMemo(() => groupModelFamilies(models), [models]);
  const primaryFamilies = useMemo(
    () => families.filter((f) => !f.isSecondary),
    [families]
  );
  const secondaryFamilies = useMemo(
    () => families.filter((f) => f.isSecondary),
    [families]
  );

  const { family: activeFamily, variant: activeVariant } = useMemo(
    () => findSelectionState(families, selectedModel),
    [families, selectedModel]
  );

  useEffect(() => {
    if (sharedTabs.length === 0 && openPopover === 'tabs') {
      setOpenPopover(null);
    }
  }, [sharedTabs.length, openPopover]);

  useEffect(() => {
    if (agentGroups.length === 0 && openPopover === 'groups') {
      setOpenPopover(null);
    }
  }, [agentGroups.length, openPopover]);

  useEffect(() => {
    if (openPopover !== 'model') {
      setShowMoreModels(false);
      return;
    }
    if (activeFamily.isSecondary) {
      setShowMoreModels(true);
    }
  }, [openPopover, activeFamily.isSecondary]);

  useEffect(() => {
    if (!openPopover) return;
    const activeAnchor =
      openPopover === 'plus'
        ? plusAnchorRef.current
        : openPopover === 'tabs'
          ? tabsAnchorRef.current
          : openPopover === 'groups'
            ? groupsAnchorRef.current
            : modelAnchorRef.current;

    const handlePointerDown = (event: globalThis.PointerEvent) => {
      const target = event.target as Node | null;
      if (!activeAnchor || !target || !activeAnchor.contains(target)) {
        setOpenPopover(null);
      }
    };
    const handleEscape = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        setOpenPopover(null);
      }
    };
    const handleWindowBlur = () => {
      setOpenPopover(null);
    };

    document.addEventListener('pointerdown', handlePointerDown, { capture: true });
    document.addEventListener('keydown', handleEscape);
    window.addEventListener('blur', handleWindowBlur);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, {
        capture: true,
      });
      document.removeEventListener('keydown', handleEscape);
      window.removeEventListener('blur', handleWindowBlur);
    };
  }, [openPopover]);

  const isForkLocked = isReadOnly && !isForkUnlocked;
  const inputDisabled = disabled || !isConnected || isForkLocked;
  const showStopButton = isStreaming || isAgentActive;
  const hasAttachments =
    Boolean(handoffContext) || Boolean(textSelection) || regionCaptures.length > 0;

  useEffect(() => {
    if (isReadOnly && isForkUnlocked) {
      textareaRef.current?.focus();
    }
  }, [isReadOnly, isForkUnlocked]);

  useEffect(() => {
    if (focusSignal > 0 && !inputDisabled) {
      textareaRef.current?.focus();
    }
  }, [focusSignal, inputDisabled]);

  useEffect(() => {
    if (isForkLocked) {
      setOpenPopover(null);
      setDraft('');
    }
  }, [isForkLocked]);

  const activeVariantIdx = useMemo(() => {
    if (!activeVariant || activeFamily.variants.length === 0) {
      return 0;
    }
    const idx = activeFamily.variants.findIndex(
      (v) => v.effort === activeVariant.effort
    );
    return idx >= 0 ? idx : 0;
  }, [activeFamily.variants, activeVariant]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    if (draft.length === 0) {
      el.style.height = '';
      return;
    }
    el.style.height = '0px';
    el.style.height = `${Math.min(Math.max(el.scrollHeight, 24), 120)}px`;
  }, [draft]);

  const quickActions = [
    { icon: 'search' as const, prompt: t('sidePanel.starterInspect') },
    { icon: 'terminal' as const, prompt: t('sidePanel.starterConsole') },
    { icon: 'photo_camera' as const, prompt: t('sidePanel.starterScreenshot') },
  ];

  const handleSelectFamily = (targetFamily: ModelFamily) => {
    const nextModelId = resolveModelForFamilySwitch(
      targetFamily,
      activeVariant?.effort ?? null
    );
    onSelectModel(nextModelId);
    if (targetFamily.variants.length <= 1) {
      setOpenPopover(null);
    }
  };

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
      className={`prompt-composer${
        !isConnected ? ' prompt-composer--offline' : ''
      }${isForkLocked ? ' prompt-composer--locked' : ''}`}
    >
      {isForkLocked ? (
        <div
          className="prompt-composer__card prompt-composer__fork-gate"
          role="region"
          aria-label={t('sidePanel.appForkGateTitle')}
        >
          <div className="prompt-composer__fork-gate-copy">
            <span className="prompt-composer__fork-gate-title">
              <Icon name="call_split" size={15} />
              <span>{t('sidePanel.appForkGateTitle')}</span>
            </span>
            <p className="prompt-composer__fork-gate-body">
              {t('sidePanel.appForkGateBody')}
            </p>
          </div>
          <div className="prompt-composer__fork-gate-actions">
            <button
              type="button"
              className="prompt-composer__fork-gate-btn"
              disabled={disabled || !isConnected}
              onClick={onUnlockFork}
            >
              <Icon name="call_split" size={15} />
              <span>{t('actions.forkInPanel')}</span>
            </button>
          </div>
        </div>
      ) : (
        <form className="prompt-composer__card" onSubmit={handleSubmit}>
          {isReadOnly && isForkUnlocked ? (
            <div className="prompt-composer__fork-notice" role="status">
              <span className="prompt-composer__fork-notice-left">
                <Icon name="call_split" size={14} />
                <span>{t('sidePanel.appForkBanner')}</span>
              </span>
              <button
                type="button"
                className="prompt-composer__fork-notice-cancel"
                onClick={() => {
                  setDraft('');
                  onCancelFork();
                }}
              >
                {t('actions.cancel')}
              </button>
            </div>
          ) : null}
          {hasAttachments ? (
          <div className="prompt-composer__attachments">
            {handoffContext ? (
              <div className="prompt-composer__context-pill prompt-composer__context-pill--handoff">
                <span
                  className="prompt-composer__context-pill-body"
                  tabIndex={0}
                >
                  <Icon name="forum" size={14} />
                  <span className="prompt-composer__context-pill-label">
                    {handoffContext.appConversationTitle ||
                      handoffContext.appRequestPreview ||
                      t('handoff.contextChipFallback')}
                  </span>
                </span>
                {onDismissHandoffContext ? (
                  <button
                    type="button"
                    className="prompt-composer__context-pill-close"
                    aria-label={t('handoff.removeContextAria')}
                    title={t('handoff.removeContextAria')}
                    onClick={() => {
                      onDismissHandoffContext();
                      textareaRef.current?.focus();
                    }}
                  >
                    <Icon name="close" size={14} />
                  </button>
                ) : null}
                <div
                  className="prompt-composer__preview-tooltip"
                  role="tooltip"
                >
                  <p className="prompt-composer__preview-quote">
                    {handoffContext.actionSummary}
                  </p>
                  <span className="prompt-composer__preview-meta">
                    {handoffContext.appConversationTitle
                      ? t('handoff.fromConversation', {
                          title: handoffContext.appConversationTitle,
                        })
                      : t('handoff.contextTooltipSource')}
                  </span>
                </div>
              </div>
            ) : null}
            {textSelection ? (
              <div className="prompt-composer__context-pill">
                <span
                  className="prompt-composer__context-pill-body"
                  tabIndex={0}
                >
                  <Icon name="format_quote" size={14} />
                  <span>{t('sidePanel.textSelectionBadge')}</span>
                </span>
                <button
                  type="button"
                  className="prompt-composer__context-pill-close"
                  aria-label={t('actions.removeSelectionAria')}
                  title={t('actions.removeSelectionAria')}
                  onClick={onDismissSelection}
                >
                  <Icon name="close" size={14} />
                </button>
                <div
                  className="prompt-composer__preview-tooltip"
                  role="tooltip"
                >
                  <p className="prompt-composer__preview-quote">
                    {`“${textSelection.text.trim().slice(0, 260)}”`}
                  </p>
                  {tryHostname(textSelection.url) ? (
                    <span className="prompt-composer__preview-meta">
                      {tryHostname(textSelection.url)}
                    </span>
                  ) : null}
                </div>
              </div>
            ) : null}

            {regionCaptures.map((cap, idx) => {
              const label =
                regionCaptures.length > 1
                  ? `${t('sidePanel.regionCaptureBadge')} ${idx + 1}`
                  : t('sidePanel.regionCaptureBadge');
              const host = tryHostname(cap.url);
              return (
                <div
                  key={cap.id}
                  className="prompt-composer__context-pill prompt-composer__context-pill--image"
                >
                  <span
                    className="prompt-composer__context-pill-body"
                    tabIndex={0}
                  >
                    <img
                      className="prompt-composer__context-thumb"
                      src={cap.dataUrl}
                      alt=""
                    />
                    <span>{label}</span>
                  </span>
                  <button
                    type="button"
                    className="prompt-composer__context-pill-close"
                    aria-label={t('actions.removeCaptureAria')}
                    title={t('actions.removeCaptureAria')}
                    onClick={() => onRemoveCapture(cap.id)}
                  >
                    <Icon name="close" size={14} />
                  </button>
                  <div
                    className="prompt-composer__preview-tooltip prompt-composer__preview-tooltip--image"
                    role="tooltip"
                  >
                    <img
                      className="prompt-composer__preview-img"
                      src={cap.dataUrl}
                      alt={cap.title || label}
                    />
                    <span className="prompt-composer__preview-meta">
                      {`${cap.width}×${cap.height}${host ? ` · ${host}` : ''}`}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>
        ) : null}

        <textarea
          ref={textareaRef}
          className="prompt-composer__input"
          rows={1}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={t(
            isReadOnly
              ? 'sidePanel.continuePlaceholder'
              : handoffContext
                ? 'handoff.composerPlaceholder'
                : hasAttachments
                  ? 'sidePanel.selectionPlaceholder'
                  : 'sidePanel.composerPlaceholder'
          )}
          aria-label={t('sidePanel.composerAriaLabel')}
          disabled={inputDisabled}
        />

        <div className="prompt-composer__toolbar">
          <div className="prompt-composer__left">
            <div className="prompt-composer__menu-anchor" ref={plusAnchorRef}>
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
                <Icon name="add" size={20} />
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
                      onToggleActiveTabShare();
                    }}
                  >
                    <span className="prompt-composer__popover-item-left">
                      <Icon name="tab" size={17} />
                      <span>
                        {activeTabShared
                          ? t('actions.unshareActiveTab')
                          : t('actions.shareActiveTab')}
                      </span>
                    </span>
                    {activeTabShared ? (
                      <Icon
                        name="check"
                        size={17}
                        className="prompt-composer__check prompt-composer__check--active"
                      />
                    ) : null}
                  </button>

                  <button
                    type="button"
                    className="prompt-composer__popover-item"
                    role="menuitem"
                    disabled={isBusy || isCapturingRegion}
                    onClick={() => {
                      setOpenPopover(null);
                      onStartRegionCapture();
                    }}
                  >
                    <span className="prompt-composer__popover-item-left">
                      <Icon name="crop" size={17} />
                      <span>{t('actions.captureRegion')}</span>
                    </span>
                  </button>

                  <div className="prompt-composer__popover-divider" />
                  <div className="prompt-composer__popover-label">
                    {t('sidePanel.quickPromptsLabel')}
                  </div>

                  {quickActions.map((item) => (
                    <button
                      key={item.prompt}
                      type="button"
                      className="prompt-composer__popover-item"
                      role="menuitem"
                      disabled={inputDisabled || isStreaming}
                      onClick={() => {
                        setOpenPopover(null);
                        onSelectQuickPrompt(item.prompt);
                      }}
                    >
                      <span className="prompt-composer__popover-item-left">
                        <Icon name={item.icon} size={17} />
                        <span>{item.prompt}</span>
                      </span>
                    </button>
                  ))}
                </div>
              ) : null}
            </div>

            {sharedTabs.length > 0 ? (
              <div className="prompt-composer__menu-anchor" ref={tabsAnchorRef}>
                <div className="prompt-composer__tab-chip">
                  <button
                    type="button"
                    className="prompt-composer__tab-chip-trigger"
                    aria-expanded={openPopover === 'tabs'}
                    onClick={() =>
                      setOpenPopover((prev) => (prev === 'tabs' ? null : 'tabs'))
                    }
                  >
                    <Icon name="tab" size={15} />
                    <span>
                      {t('sidePanel.sharedTabBadge', { count: sharedTabs.length })}
                    </span>
                  </button>

                  {sharedTabs.length === 1 ? (
                    <button
                      type="button"
                      className="prompt-composer__tab-chip-close"
                      aria-label={t('actions.unshareTabAria')}
                      title={t('actions.unshareTabAria')}
                      disabled={isBusy}
                      onClick={() => onUnshareTab(sharedTabs[0].id)}
                    >
                      <Icon name="close" size={15} />
                    </button>
                  ) : null}
                </div>

                {openPopover === 'tabs' ? (
                  <div
                    className="prompt-composer__popover prompt-composer__popover--left prompt-composer__popover--tabs"
                    role="dialog"
                    aria-label={t('sidePanel.sharedTabsTitle')}
                  >
                    <div className="prompt-composer__tabs-header">
                      <span className="prompt-composer__popover-label">
                        {tabsTitle || t('sidePanel.sharedTabsTitle')}
                      </span>
                      {sharedTabs.length > 1 ? (
                        <button
                          type="button"
                          className="prompt-composer__unshare-all"
                          disabled={isBusy}
                          onClick={() => {
                            setOpenPopover(null);
                            onUnshareAllTabs();
                          }}
                        >
                          {t('actions.unshareAllTabs')}
                        </button>
                      ) : null}
                    </div>

                    <div className="prompt-composer__tabs-list">
                      {sharedTabs.map((tab) => {
                        const tabLabel = tab.title || tab.url || `Tab ${tab.id}`;
                        const showGroupSwatch =
                          Boolean(tab.agentLabel) ||
                          (tab.groupColor && tab.groupColor !== 'blue');
                        return (
                          <div key={tab.id} className="prompt-composer__tab-row">
                            <button
                              type="button"
                              className="prompt-composer__tab-row-trigger"
                              aria-label={t('actions.focusTabAria', {
                                title: tabLabel,
                              })}
                              title={tab.title || tab.url}
                              disabled={isBusy}
                              onClick={() => {
                                setOpenPopover(null);
                                onFocusTab(tab.id);
                              }}
                            >
                              {showGroupSwatch ? (
                                <span
                                  className={`prompt-composer__tab-swatch prompt-composer__tab-swatch--${
                                    tab.groupColor ?? 'blue'
                                  }`}
                                  aria-hidden="true"
                                />
                              ) : null}
                              <span className="prompt-composer__tab-row-title">
                                {tabLabel}
                              </span>
                              {showGroupSwatch && tab.agentLabel ? (
                                <span className="prompt-composer__tab-agent">
                                  {tab.agentLabel}
                                </span>
                              ) : null}
                            </button>
                            <button
                              type="button"
                              className="prompt-composer__tab-row-remove"
                              aria-label={t('actions.unshareTabAria')}
                              title={t('actions.unshareTabAria')}
                              disabled={isBusy}
                              onClick={() => onUnshareTab(tab.id)}
                            >
                              <Icon name="close" size={16} />
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                ) : null}
              </div>
            ) : null}

            {agentGroups.length > 0 ? (() => {
              const activeGroup =
                agentGroups.find((g) => g.sessionKey === selectedGroupKey) ??
                agentGroups[0];
              const hasAnyRunningGroup = agentGroups.some((g) => g.isRunning);
              const hasAnyFocusableGroup = agentGroups.some(
                (g) => g.firstTabId !== null
              );
              const hasAnyTabCount = agentGroups.some((g) => g.tabCount > 0);
              return (
                <div className="prompt-composer__menu-anchor" ref={groupsAnchorRef}>
                  <button
                    type="button"
                    className={`prompt-composer__group-chip${
                      openPopover === 'groups'
                        ? ' prompt-composer__group-chip--open'
                        : ''
                    }`}
                    aria-label={t('multiAgent.groupPillAria', {
                      group: activeGroup.label,
                    })}
                    aria-expanded={openPopover === 'groups'}
                    title={activeGroup.label}
                    onClick={() =>
                      setOpenPopover((prev) =>
                        prev === 'groups' ? null : 'groups'
                      )
                    }
                  >
                    <span
                      className={`prompt-composer__group-pill-color prompt-composer__group-pill-color--${activeGroup.color}`}
                      aria-hidden="true"
                    />
                    <Icon name="keyboard_arrow_down" size={15} />
                  </button>

                  {openPopover === 'groups' ? (
                    <div
                      className="prompt-composer__popover prompt-composer__popover--left prompt-composer__popover--groups"
                      role="dialog"
                      aria-label={t('multiAgent.groupsPopoverTitle')}
                    >
                      <div className="prompt-composer__popover-label">
                        {agentGroups.length >= 2
                          ? t('multiAgent.groupsPopoverTitle')
                          : t('multiAgent.singleGroupPopoverTitle')}
                      </div>

                      <div
                        className="prompt-composer__groups-list"
                        role="list"
                      >
                        {agentGroups.map((group) => {
                          const isSelected =
                            group.sessionKey === activeGroup.sessionKey;
                          const canFocusTab = group.firstTabId !== null;
                          const showStop =
                            group.isRunning && Boolean(onStopGroup);
                          return (
                            <div
                              key={group.sessionKey}
                              role="listitem"
                              className={`prompt-composer__group-row${
                                isSelected
                                  ? ' prompt-composer__group-row--selected'
                                  : ''
                              }${
                                group.isRunning
                                  ? ' prompt-composer__group-row--running'
                                  : ''
                              }`}
                            >
                              <button
                                type="button"
                                className="prompt-composer__group-row-trigger"
                                aria-pressed={isSelected}
                                title={group.label}
                                onClick={() => {
                                  setOpenPopover(null);
                                  onSelectGroup?.(group);
                                }}
                              >
                                <span
                                  className={`prompt-composer__tab-swatch prompt-composer__tab-swatch--${group.color}${
                                    group.isRunning
                                      ? ' prompt-composer__tab-swatch--running'
                                      : ''
                                  }`}
                                  aria-hidden="true"
                                />
                                <span className="prompt-composer__group-row-main">
                                  <span className="prompt-composer__group-row-name">
                                    {group.label}
                                  </span>
                                  {group.isRunning ? (
                                    <span
                                      className={`prompt-composer__group-running prompt-composer__group-running--${group.color}`}
                                      role="img"
                                      aria-label={t(
                                        'multiAgent.groupActiveAria',
                                        { group: group.label }
                                      )}
                                      title={t('multiAgent.groupActiveAria', {
                                        group: group.label,
                                      })}
                                    >
                                      <Icon name="progress_activity" size={13} />
                                    </span>
                                  ) : null}
                                </span>
                                {hasAnyTabCount ? (
                                  <span className="prompt-composer__group-row-count">
                                    {group.tabCount > 0 ? group.tabCount : ''}
                                  </span>
                                ) : null}
                              </button>

                              {hasAnyFocusableGroup ||
                              (hasAnyRunningGroup && onStopGroup) ? (
                                <div className="prompt-composer__group-row-actions">
                                  {hasAnyFocusableGroup ? (
                                    canFocusTab ? (
                                      <button
                                        type="button"
                                        className="prompt-composer__group-action-btn"
                                        aria-label={t(
                                          'multiAgent.focusGroupTabAria',
                                          { group: group.label }
                                        )}
                                        title={t(
                                          'multiAgent.focusGroupTabTitle'
                                        )}
                                        disabled={isBusy}
                                        onClick={() => {
                                          setOpenPopover(null);
                                          onFocusTab(group.firstTabId!);
                                        }}
                                      >
                                        <Icon name="open_in_new" size={14} />
                                      </button>
                                    ) : (
                                      <span
                                        className="prompt-composer__group-action-spacer"
                                        aria-hidden="true"
                                      />
                                    )
                                  ) : null}

                                  {hasAnyRunningGroup && onStopGroup ? (
                                    showStop ? (
                                      <button
                                        type="button"
                                        className="prompt-composer__group-action-btn prompt-composer__group-action-btn--stop"
                                        aria-label={t(
                                          'multiAgent.stopSessionAria',
                                          { agent: group.label }
                                        )}
                                        title={t('multiAgent.stopSession', {
                                          agent: group.label,
                                        })}
                                        disabled={isBusy}
                                        onClick={() =>
                                          onStopGroup(group.sessionKey)
                                        }
                                      >
                                        <Icon name="stop" size={14} filled />
                                      </button>
                                    ) : (
                                      <span
                                        className="prompt-composer__group-action-spacer"
                                        aria-hidden="true"
                                      />
                                    )
                                  ) : null}
                                </div>
                              ) : null}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  ) : null}
                </div>
              );
            })() : null}
          </div>

          <div className="prompt-composer__right">
            <div className="prompt-composer__menu-anchor" ref={modelAnchorRef}>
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
                  {activeFamily.label}
                </span>
                {activeVariant ? (
                  <span className="prompt-composer__model-effort">
                    {formatEffortLabel(activeVariant.effort)}
                  </span>
                ) : null}
                <Icon name="keyboard_arrow_down" size={17} />
              </button>

              {openPopover === 'model' ? (
                <div
                  className="prompt-composer__popover prompt-composer__popover--right prompt-composer__popover--model"
                  role="dialog"
                  aria-label={t('sidePanel.modelSelectorAria')}
                >
                  <div className="prompt-composer__popover-label">
                    {t('sidePanel.modelMenuTitle')}
                  </div>

                  <div
                    className="prompt-composer__model-list"
                    role="listbox"
                    aria-label={t('sidePanel.modelMenuTitle')}
                  >
                    {primaryFamilies.map((family) => {
                      const isSelected = family.key === activeFamily.key;
                      return (
                        <button
                          key={family.key}
                          type="button"
                          role="option"
                          aria-selected={isSelected}
                          className={`prompt-composer__popover-item${
                            isSelected
                              ? ' prompt-composer__popover-item--selected'
                              : ''
                          }`}
                          onClick={() => handleSelectFamily(family)}
                        >
                          <span className="prompt-composer__popover-item-label">
                            {family.label}
                          </span>
                          {isSelected ? (
                            <Icon
                              name="check"
                              size={17}
                              className="prompt-composer__check prompt-composer__check--active"
                            />
                          ) : null}
                        </button>
                      );
                    })}

                    {secondaryFamilies.length > 0 ? (
                      <>
                        <button
                          type="button"
                          className="prompt-composer__popover-item prompt-composer__more-toggle"
                          aria-expanded={showMoreModels}
                          onClick={() => setShowMoreModels((prev) => !prev)}
                        >
                          <span>{t('sidePanel.moreModels')}</span>
                          <Icon
                            name="chevron_right"
                            size={17}
                            className={`prompt-composer__more-chevron${
                              showMoreModels
                                ? ' prompt-composer__more-chevron--open'
                                : ''
                            }`}
                          />
                        </button>

                        {showMoreModels
                          ? secondaryFamilies.map((family) => {
                              const isSelected = family.key === activeFamily.key;
                              return (
                                <button
                                  key={family.key}
                                  type="button"
                                  role="option"
                                  aria-selected={isSelected}
                                  className={`prompt-composer__popover-item prompt-composer__popover-item--nested${
                                    isSelected
                                      ? ' prompt-composer__popover-item--selected'
                                      : ''
                                  }`}
                                  onClick={() => handleSelectFamily(family)}
                                >
                                  <span className="prompt-composer__popover-item-label">
                                    {family.label}
                                  </span>
                                  {isSelected ? (
                                    <Icon
                                      name="check"
                                      size={17}
                                      className="prompt-composer__check prompt-composer__check--active"
                                    />
                                  ) : null}
                                </button>
                              );
                            })
                          : null}
                      </>
                    ) : null}
                  </div>

                  {activeFamily.key === 'auto' ? (
                    <>
                      <div className="prompt-composer__popover-divider" />
                      <div className="prompt-composer__effort-auto-row">
                        <span className="prompt-composer__effort-title">
                          {t('sidePanel.effortLabel')}
                        </span>
                        <span className="prompt-composer__effort-value">
                          {t('sidePanel.effortAuto')}
                        </span>
                      </div>
                    </>
                  ) : activeFamily.variants.length > 1 ? (
                    <>
                      <div className="prompt-composer__popover-divider" />
                      <div className="prompt-composer__effort-section">
                        <EffortSlider
                          title={t('sidePanel.effortLabel')}
                          familyKey={activeFamily.key}
                          steps={activeFamily.variants.map((variant) => ({
                            key: variant.effort,
                            label: formatEffortLabel(variant.effort),
                          }))}
                          valueIndex={activeVariantIdx}
                          ariaLabel={t('sidePanel.effortSliderAria')}
                          onChange={(nextIdx) => {
                            const chosen = activeFamily.variants[nextIdx];
                            if (chosen) {
                              onSelectModel(chosen.modelId);
                            }
                          }}
                        />
                      </div>
                    </>
                  ) : null}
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
                <Icon name="stop" size={20} filled />
              </button>
            ) : (
              <button
                type="submit"
                className="prompt-composer__send-button"
                aria-label={t('actions.sendMessage')}
                title={t('actions.sendMessage')}
                disabled={inputDisabled || draft.trim().length === 0}
              >
                <Icon name="arrow_upward" size={20} weight={500} />
              </button>
            )}
          </div>
        </div>
      </form>
      )}
    </div>
  );
}
