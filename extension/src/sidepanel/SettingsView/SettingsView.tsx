import { useEffect, useState } from 'react';
import { Icon } from '../../components/Icon';
import { t } from '../../i18n';
import type { TabGroupNameFormat } from '../../shared/messages';
import './SettingsView.scss';

export interface SettingsViewProps {
  version: string;
  chatFontSize: number;
  minFontSize: number;
  maxFontSize: number;
  defaultFontSize: number;
  tabGroupFormat: TabGroupNameFormat;
  muteGroupTabs: boolean;
  collapseNewGroups: boolean;
  isConnected: boolean;
  isWsConnected: boolean;
  isBusy: boolean;
  onChangeFontSize: (next: number) => void;
  onChangeTabGroupFormat: (next: TabGroupNameFormat) => void;
  onChangeMuteGroupTabs: (next: boolean) => void;
  onChangeCollapseNewGroups: (next: boolean) => void;
  onRestartBridge: () => void;
  onUnpair: () => void;
  onClose: () => void;
}

function formatPreviewGroupLabel(format: TabGroupNameFormat): string {
  const sample = t('settings.tabGroupPreviewSample');
  if (format === 'agy_dot') {
    return `AGY • ${sample}`;
  }
  if (format === 'label_agy') {
    return `${sample} (AGY)`;
  }
  return `Antigravity • ${sample}`;
}

export function SettingsView({
  version,
  chatFontSize,
  minFontSize,
  maxFontSize,
  defaultFontSize,
  tabGroupFormat,
  muteGroupTabs,
  collapseNewGroups,
  isConnected,
  isWsConnected,
  isBusy,
  onChangeFontSize,
  onChangeTabGroupFormat,
  onChangeMuteGroupTabs,
  onChangeCollapseNewGroups,
  onRestartBridge,
  onUnpair,
  onClose,
}: SettingsViewProps) {
  const [confirmUnpair, setConfirmUnpair] = useState(false);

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

  const formatOptions: ReadonlyArray<{ id: TabGroupNameFormat; label: string }> = [
    { id: 'antigravity_dot', label: t('settings.tabGroupFormatAntigravityDot') },
    { id: 'agy_dot', label: t('settings.tabGroupFormatAgyDot') },
    { id: 'label_agy', label: t('settings.tabGroupFormatLabelAgy') },
  ];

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
                aria-label={t('settings.tabGroupFormatAria')}
              >
                {formatOptions.map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    className={`settings-view__segment${
                      tabGroupFormat === opt.id
                        ? ' settings-view__segment--active'
                        : ''
                    }`}
                    aria-pressed={tabGroupFormat === opt.id}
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
                  {formatPreviewGroupLabel(tabGroupFormat)}
                </span>
                <span className="settings-view__preview-tab">
                  <span>{t('settings.tabGroupPreviewTab')}</span>
                  {muteGroupTabs ? <Icon name="volume_off" size={13} /> : null}
                </span>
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
