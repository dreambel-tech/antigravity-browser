import { useEffect, useRef, useState } from 'react';
import { Icon } from '../../components/Icon';
import { t } from '../../i18n';
import type {
  AgentTabGroupPrefixPolicy,
  TabGroupNameFormat,
} from '../../shared/messages';
import './SettingsView.scss';

const MAX_PREFIX_CHARS = 16;

export interface SettingsViewProps {
  version: string;
  chatFontSize: number;
  minFontSize: number;
  maxFontSize: number;
  defaultFontSize: number;
  tabGroupFormat: TabGroupNameFormat;
  tabGroupPrefix: string;
  agentTabGroupPrefixPolicy: AgentTabGroupPrefixPolicy;
  muteGroupTabs: boolean;
  collapseNewGroups: boolean;
  isConnected: boolean;
  isWsConnected: boolean;
  isBusy: boolean;
  onChangeFontSize: (next: number) => void;
  onChangeTabGroupFormat: (next: TabGroupNameFormat) => void;
  onChangeTabGroupPrefix: (next: string) => void;
  onChangeAgentTabGroupPrefixPolicy: (next: AgentTabGroupPrefixPolicy) => void;
  onChangeMuteGroupTabs: (next: boolean) => void;
  onChangeCollapseNewGroups: (next: boolean) => void;
  onRestartBridge: () => void;
  onUnpair: () => void;
  onClose: () => void;
}

function normalizeDraftPrefix(raw: string): string {
  const clean = raw
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return clean.length <= MAX_PREFIX_CHARS
    ? clean
    : clean.slice(0, MAX_PREFIX_CHARS).trimEnd();
}

function normalizeDisplayFormat(
  format: TabGroupNameFormat
): 'prefix_dot' | 'label_prefix' {
  return format === 'label_prefix' || format === 'label_agy'
    ? 'label_prefix'
    : 'prefix_dot';
}

function formatPreviewGroupLabel(
  format: TabGroupNameFormat,
  rawPrefix: string
): string {
  const sample = t('settings.tabGroupPreviewSample');
  const prefix = normalizeDraftPrefix(rawPrefix);
  if (!prefix) {
    return sample;
  }
  if (normalizeDisplayFormat(format) === 'label_prefix') {
    return `${sample} (${prefix})`;
  }
  return `${prefix} • ${sample}`;
}

export function SettingsView({
  version,
  chatFontSize,
  minFontSize,
  maxFontSize,
  defaultFontSize,
  tabGroupFormat,
  tabGroupPrefix,
  agentTabGroupPrefixPolicy,
  muteGroupTabs,
  collapseNewGroups,
  isConnected,
  isWsConnected,
  isBusy,
  onChangeFontSize,
  onChangeTabGroupFormat,
  onChangeTabGroupPrefix,
  onChangeAgentTabGroupPrefixPolicy,
  onChangeMuteGroupTabs,
  onChangeCollapseNewGroups,
  onRestartBridge,
  onUnpair,
  onClose,
}: SettingsViewProps) {
  const [confirmUnpair, setConfirmUnpair] = useState(false);
  const [prefixDraft, setPrefixDraft] = useState(tabGroupPrefix);
  const prefixTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastCommittedPrefixRef = useRef(tabGroupPrefix);

  useEffect(() => {
    lastCommittedPrefixRef.current = tabGroupPrefix;
    setPrefixDraft(tabGroupPrefix);
  }, [tabGroupPrefix]);

  useEffect(() => {
    return () => {
      if (prefixTimerRef.current !== null) {
        clearTimeout(prefixTimerRef.current);
      }
    };
  }, []);

  const commitPrefix = (raw: string) => {
    if (prefixTimerRef.current !== null) {
      clearTimeout(prefixTimerRef.current);
      prefixTimerRef.current = null;
    }
    const normalized = normalizeDraftPrefix(raw);
    if (normalized !== lastCommittedPrefixRef.current) {
      lastCommittedPrefixRef.current = normalized;
      onChangeTabGroupPrefix(normalized);
    }
  };

  const handlePrefixInputChange = (nextRaw: string) => {
    setPrefixDraft(nextRaw);
    if (prefixTimerRef.current !== null) {
      clearTimeout(prefixTimerRef.current);
    }
    prefixTimerRef.current = setTimeout(() => {
      prefixTimerRef.current = null;
      const normalized = normalizeDraftPrefix(nextRaw);
      if (normalized !== lastCommittedPrefixRef.current) {
        lastCommittedPrefixRef.current = normalized;
        onChangeTabGroupPrefix(normalized);
      }
    }, 220);
  };

  const handleSelectPresetPrefix = (presetValue: string) => {
    setPrefixDraft(presetValue);
    commitPrefix(presetValue);
  };

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') {
        return;
      }
      if (confirmUnpair) {
        setConfirmUnpair(false);
        return;
      }
      onClose();
    };
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [confirmUnpair, onClose]);

  const normalizedDraft = normalizeDraftPrefix(prefixDraft);
  const activeFormat = normalizeDisplayFormat(tabGroupFormat);

  const prefixPresets: ReadonlyArray<{ value: string; label: string }> = [
    { value: 'Antigravity', label: t('settings.tabGroupPrefixPresetAntigravity') },
    { value: 'AGY', label: t('settings.tabGroupPrefixPresetAgy') },
    { value: '', label: t('settings.tabGroupPrefixPresetNone') },
  ];

  const formatOptions: ReadonlyArray<{
    id: 'prefix_dot' | 'label_prefix';
    label: string;
  }> = [
    { id: 'prefix_dot', label: t('settings.tabGroupFormatPrefixDot') },
    { id: 'label_prefix', label: t('settings.tabGroupFormatLabelPrefix') },
  ];

  const agentPolicyOptions: ReadonlyArray<{
    id: AgentTabGroupPrefixPolicy;
    label: string;
  }> = [
    { id: 'off', label: t('settings.agentPrefixPolicyOff') },
    { id: 'temporary', label: t('settings.agentPrefixPolicyTemporary') },
    { id: 'permanent', label: t('settings.agentPrefixPolicyPermanent') },
  ];

  const agentPolicyHelper =
    agentTabGroupPrefixPolicy === 'off'
      ? t('settings.agentPrefixPolicyHelperOff')
      : agentTabGroupPrefixPolicy === 'permanent'
        ? t('settings.agentPrefixPolicyHelperPermanent')
        : t('settings.agentPrefixPolicyHelperTemporary');

  return (
    <section className="settings-view" aria-label={t('settings.title')}>
      <header className="settings-view__header">
        <div className="settings-view__header-left">
          <button
            type="button"
            className="settings-view__back-btn"
            aria-label={t('actions.back')}
            title={t('actions.back')}
            onClick={onClose}
          >
            <Icon name="arrow_back" size={18} />
          </button>
          <h1 className="settings-view__title">{t('settings.title')}</h1>
        </div>
        <span className="settings-view__version">v{version}</span>
      </header>

      <div className="settings-view__body">
        <div className="settings-view__section">
          <h2 className="settings-view__section-title">
            {t('settings.sectionAppearance')}
          </h2>
          <div className="settings-view__card">
            <div className="settings-view__row">
              <div className="settings-view__row-copy">
                <span className="settings-view__row-title">
                  {t('settings.textSize')}
                </span>
                <span className="settings-view__row-helper">
                  {t('settings.textSizeHelper')}
                </span>
              </div>
              <div
                className="settings-view__stepper"
                role="group"
                aria-label={t('settings.textSize')}
              >
                <button
                  type="button"
                  className="settings-view__stepper-btn"
                  aria-label={t('settings.decreaseTextSize')}
                  disabled={chatFontSize <= minFontSize}
                  onClick={() => onChangeFontSize(chatFontSize - 1)}
                >
                  <Icon name="remove" size={15} />
                </button>
                <button
                  type="button"
                  className="settings-view__stepper-value"
                  title={t('settings.resetTextSize')}
                  disabled={chatFontSize === defaultFontSize}
                  onClick={() => onChangeFontSize(defaultFontSize)}
                >
                  {chatFontSize}px
                </button>
                <button
                  type="button"
                  className="settings-view__stepper-btn"
                  aria-label={t('settings.increaseTextSize')}
                  disabled={chatFontSize >= maxFontSize}
                  onClick={() => onChangeFontSize(chatFontSize + 1)}
                >
                  <Icon name="add" size={15} />
                </button>
              </div>
            </div>
          </div>
        </div>

        <div className="settings-view__section">
          <h2 className="settings-view__section-title">
            {t('settings.sectionTabGroups')}
          </h2>
          <div className="settings-view__card">
            <div className="settings-view__block">
              <div className="settings-view__row-copy">
                <span className="settings-view__row-title">
                  {t('settings.tabGroupFormat')}
                </span>
                <span className="settings-view__row-helper">
                  {t('settings.tabGroupFormatHelper')}
                </span>
              </div>

              <div
                className="settings-view__segmented"
                role="group"
                aria-label={t('settings.tabGroupPrefixPresetsAria')}
              >
                {prefixPresets.map((preset) => (
                  <button
                    key={preset.label}
                    type="button"
                    className={`settings-view__segment${
                      normalizedDraft === preset.value
                        ? ' settings-view__segment--active'
                        : ''
                    }`}
                    aria-pressed={normalizedDraft === preset.value}
                    onClick={() => handleSelectPresetPrefix(preset.value)}
                  >
                    {preset.label}
                  </button>
                ))}
              </div>

              <div className="settings-view__input-row">
                <input
                  type="text"
                  className="settings-view__input"
                  value={prefixDraft}
                  maxLength={MAX_PREFIX_CHARS}
                  placeholder={t('settings.tabGroupPrefixPlaceholder')}
                  aria-label={t('settings.tabGroupPrefixInputAria')}
                  onChange={(event) => handlePrefixInputChange(event.target.value)}
                  onBlur={() => {
                    const normalized = normalizeDraftPrefix(prefixDraft);
                    setPrefixDraft(normalized);
                    commitPrefix(normalized);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') {
                      const normalized = normalizeDraftPrefix(prefixDraft);
                      setPrefixDraft(normalized);
                      commitPrefix(normalized);
                      event.currentTarget.blur();
                    }
                  }}
                />
                {prefixDraft.length > 0 ? (
                  <button
                    type="button"
                    className="settings-view__input-clear"
                    aria-label={t('settings.tabGroupPrefixClearAria')}
                    title={t('settings.tabGroupPrefixClearAria')}
                    onClick={() => handleSelectPresetPrefix('')}
                  >
                    <Icon name="close" size={14} />
                  </button>
                ) : null}
              </div>

              <div
                className={`settings-view__segmented settings-view__segmented--two${
                  !normalizedDraft ? ' settings-view__segmented--disabled' : ''
                }`}
                role="group"
                aria-label={t('settings.tabGroupFormatAria')}
              >
                {formatOptions.map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    className={`settings-view__segment${
                      activeFormat === opt.id ? ' settings-view__segment--active' : ''
                    }`}
                    aria-pressed={activeFormat === opt.id}
                    disabled={!normalizedDraft}
                    onClick={() => onChangeTabGroupFormat(opt.id)}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>

              <div className="settings-view__preview" aria-hidden="true">
                <span className="settings-view__preview-caption">
                  {t('settings.tabGroupPreviewLabel')}
                </span>
                <span className="settings-view__preview-group">
                  {formatPreviewGroupLabel(activeFormat, prefixDraft)}
                </span>
                <span className="settings-view__preview-tab">
                  <span>{t('settings.tabGroupPreviewTab')}</span>
                  {muteGroupTabs ? <Icon name="volume_off" size={13} /> : null}
                </span>
              </div>
            </div>

            <div className="settings-view__divider" />

            <div className="settings-view__block">
              <div className="settings-view__row-copy">
                <span className="settings-view__row-title">
                  {t('settings.agentPrefixPolicy')}
                </span>
                <span className="settings-view__row-helper">
                  {agentPolicyHelper}
                </span>
              </div>

              <div
                className="settings-view__segmented"
                role="group"
                aria-label={t('settings.agentPrefixPolicyAria')}
              >
                {agentPolicyOptions.map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    className={`settings-view__segment${
                      agentTabGroupPrefixPolicy === opt.id
                        ? ' settings-view__segment--active'
                        : ''
                    }`}
                    aria-pressed={agentTabGroupPrefixPolicy === opt.id}
                    onClick={() => onChangeAgentTabGroupPrefixPolicy(opt.id)}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="settings-view__divider" />

            <div className="settings-view__row">
              <div className="settings-view__row-copy">
                <span className="settings-view__row-title">
                  {t('settings.muteGroupTabs')}
                </span>
                <span className="settings-view__row-helper">
                  {t('settings.muteGroupTabsHelper')}
                </span>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={muteGroupTabs}
                aria-label={t('settings.muteGroupTabsAria')}
                className={`settings-view__switch${
                  muteGroupTabs ? ' settings-view__switch--on' : ''
                }`}
                onClick={() => onChangeMuteGroupTabs(!muteGroupTabs)}
              >
                <span className="settings-view__switch-thumb" />
              </button>
            </div>

            <div className="settings-view__divider" />

            <div className="settings-view__row">
              <div className="settings-view__row-copy">
                <span className="settings-view__row-title">
                  {t('settings.collapseNewGroups')}
                </span>
                <span className="settings-view__row-helper">
                  {t('settings.collapseNewGroupsHelper')}
                </span>
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={collapseNewGroups}
                aria-label={t('settings.collapseNewGroupsAria')}
                className={`settings-view__switch${
                  collapseNewGroups ? ' settings-view__switch--on' : ''
                }`}
                onClick={() => onChangeCollapseNewGroups(!collapseNewGroups)}
              >
                <span className="settings-view__switch-thumb" />
              </button>
            </div>
          </div>
        </div>

        <div className="settings-view__section">
          <h2 className="settings-view__section-title">
            {t('settings.sectionBridge')}
          </h2>
          <div className="settings-view__card">
            <div className="settings-view__row">
              <div className="settings-view__status-left">
                <span
                  className={`settings-view__status-dot${
                    isConnected
                      ? ' settings-view__status-dot--connected'
                      : ''
                  }`}
                  aria-hidden="true"
                />
                <div className="settings-view__row-copy">
                  <span className="settings-view__row-title">
                    {isConnected
                      ? t('status.bridgeConnected')
                      : t('status.bridgeDisconnected')}
                  </span>
                  <span className="settings-view__row-helper">
                    {isConnected
                      ? t('settings.bridgeMetaPaired')
                      : t('settings.bridgeMetaOffline')}
                  </span>
                </div>
              </div>
              <button
                type="button"
                className="settings-view__pill-btn"
                disabled={isBusy || !isWsConnected}
                onClick={onRestartBridge}
              >
                {t('settings.restartShort')}
              </button>
            </div>

            <div className="settings-view__divider" />

            {confirmUnpair ? (
              <div
                className="settings-view__unpair-confirm"
                role="group"
                aria-label={t('settings.confirmUnpairAria')}
              >
                <span className="settings-view__row-title">
                  {t('settings.unpairTitle')}
                </span>
                <div className="settings-view__confirm-box">
                  <span className="settings-view__confirm-prompt">
                    {t('settings.confirmUnpairPrompt')}
                  </span>
                  <div className="settings-view__confirm-actions">
                    <button
                      type="button"
                      className="settings-view__confirm-btn"
                      onClick={() => setConfirmUnpair(false)}
                    >
                      {t('actions.cancel')}
                    </button>
                    <button
                      type="button"
                      className="settings-view__confirm-btn settings-view__confirm-btn--danger"
                      disabled={isBusy}
                      onClick={onUnpair}
                    >
                      {t('pairing.unpair')}
                    </button>
                  </div>
                </div>
              </div>
            ) : (
              <div className="settings-view__row">
                <div className="settings-view__row-copy">
                  <span className="settings-view__row-title">
                    {t('settings.unpairTitle')}
                  </span>
                  <span className="settings-view__row-helper">
                    {t('settings.unpairHelper')}
                  </span>
                </div>
                <button
                  type="button"
                  className="settings-view__pill-btn settings-view__pill-btn--danger"
                  disabled={isBusy}
                  onClick={() => setConfirmUnpair(true)}
                >
                  {t('pairing.unpair')}
                </button>
              </div>
            )}
          </div>
        </div>
      </div>

      <footer className="settings-view__footer">{t('settings.footer')}</footer>
    </section>
  );
}
