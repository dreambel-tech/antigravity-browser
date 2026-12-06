import { t } from '../i18n';
import type { AgentTabGroupColor } from '../shared/messages';
import { safeSendRuntimeMessage } from './runtime';

const ACCESS_REQUEST_ROOT_ID = 'antigravity-access-request-root';

interface AccessRequestBannerState {
  requestId: string;
  host: HTMLDivElement;
  cleanup: () => void;
}

let accessRequestState: AccessRequestBannerState | null = null;

function buildAccessRequestStyles(): string {
  return `
    :host {
      all: initial;
      position: fixed;
      top: 18px;
      right: 18px;
      z-index: 2147483647;
      pointer-events: auto;
      --en-font: system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif;
      --canvas: #ffffff;
      --elevated: #ffffff;
      --ink: #16181b;
      --ink-2: #474c54;
      --hairline: rgba(22, 24, 27, 0.12);
      --tonal: rgba(22, 24, 27, 0.07);
      --tonal-hover: rgba(22, 24, 27, 0.13);
      --focus: oklch(0.50 0.20 264);
      --shadow-card: 0 14px 40px rgba(16, 24, 40, 0.2), 0 2px 6px rgba(16, 24, 40, 0.08);
      font-family: var(--en-font);
    }

    @media (prefers-color-scheme: dark) {
      :host {
        --canvas: #0b0c10;
        --elevated: #171a22;
        --ink: #eef0f4;
        --ink-2: #b8bec9;
        --hairline: rgba(255, 255, 255, 0.12);
        --tonal: rgba(255, 255, 255, 0.1);
        --tonal-hover: rgba(255, 255, 255, 0.18);
        --focus: oklch(0.72 0.15 238);
        --shadow-card: inset 0 1px 0 rgba(255, 255, 255, 0.08), 0 18px 48px rgba(0, 0, 0, 0.65);
      }
    }

    .en-access-card {
      width: min(352px, calc(100vw - 36px));
      padding: 16px;
      border-radius: 18px;
      background: var(--elevated);
      border: 1px solid var(--hairline);
      box-shadow: var(--shadow-card);
      color: var(--ink);
      box-sizing: border-box;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }

    .en-access-title {
      margin: 0;
      font-size: 14px;
      font-weight: 600;
      line-height: 19px;
      color: var(--ink);
    }

    .en-access-copy {
      margin: 0;
      font-size: 13px;
      line-height: 18px;
      color: var(--ink-2);
      word-break: break-word;
    }

    .en-access-reason {
      margin: 0;
      padding: 8px 10px;
      border-radius: 10px;
      background: var(--tonal);
      font-size: 12.5px;
      line-height: 17px;
      color: var(--ink);
      word-break: break-word;
    }

    .en-access-actions {
      display: flex;
      align-items: center;
      justify-content: flex-end;
      gap: 8px;
      margin-top: 2px;
    }

    .en-access-btn {
      appearance: none;
      height: 34px;
      padding: 0 14px;
      border: 0;
      border-radius: 999px;
      font-family: inherit;
      font-size: 13px;
      font-weight: 500;
      cursor: pointer;
      transition: background 160ms ease, opacity 120ms ease, transform 120ms ease;
    }

    .en-access-btn:active {
      transform: scale(0.97);
    }

    .en-access-btn:focus-visible {
      outline: 2px solid var(--focus);
      outline-offset: 2px;
    }

    .en-access-btn--deny {
      background: var(--tonal);
      color: var(--ink);
    }

    .en-access-btn--deny:hover {
      background: var(--tonal-hover);
    }

    .en-access-btn--allow {
      background: var(--ink);
      color: var(--canvas);
    }

    .en-access-btn--allow:hover {
      opacity: 0.88;
    }
  `;
}

export function unmountAccessRequestBanner(requestId?: string): void {
  if (accessRequestState) {
    if (requestId && accessRequestState.requestId !== requestId) {
      return;
    }
    accessRequestState.cleanup();
    accessRequestState.host.remove();
    accessRequestState = null;
    return;
  }
  if (!requestId) {
    document.getElementById(ACCESS_REQUEST_ROOT_ID)?.remove();
  }
}

export function showAccessRequestBanner(
  requestId: string,
  reason: string | null,
  options?: { agentLabel?: string | null; color?: AgentTabGroupColor }
): void {
  unmountAccessRequestBanner();

  const host = document.createElement('div');
  host.id = ACCESS_REQUEST_ROOT_ID;
  const shadow = host.attachShadow({ mode: 'closed' });

  const style = document.createElement('style');
  style.textContent = buildAccessRequestStyles();

  const card = document.createElement('section');
  card.className = 'en-access-card';
  card.setAttribute('role', 'dialog');
  const agentLabel =
    typeof options?.agentLabel === 'string' && options.agentLabel.trim()
      ? options.agentLabel.trim()
      : null;
  const headingText = agentLabel
    ? t('accessRequest.agentTitle', { agent: agentLabel })
    : t('accessRequest.title');
  card.setAttribute('aria-label', headingText);

  const title = document.createElement('h2');
  title.className = 'en-access-title';
  title.textContent = headingText;

  const copy = document.createElement('p');
  copy.className = 'en-access-copy';
  copy.textContent = t('accessRequest.subtitle');

  const actions = document.createElement('div');
  actions.className = 'en-access-actions';

  const sendDecision = (approved: boolean) => {
    unmountAccessRequestBanner(requestId);
    safeSendRuntimeMessage({
      type: 'ACCESS_REQUEST_DECISION',
      requestId,
      approved,
    });
  };

  const denyBtn = document.createElement('button');
  denyBtn.type = 'button';
  denyBtn.className = 'en-access-btn en-access-btn--deny';
  denyBtn.setAttribute('aria-label', t('accessRequest.denyAria'));
  denyBtn.textContent = t('accessRequest.deny');
  denyBtn.addEventListener('click', () => sendDecision(false));

  const allowBtn = document.createElement('button');
  allowBtn.type = 'button';
  allowBtn.className = 'en-access-btn en-access-btn--allow';
  allowBtn.setAttribute('aria-label', t('accessRequest.allowAria'));
  allowBtn.textContent = t('accessRequest.allow');
  allowBtn.addEventListener('click', () => sendDecision(true));

  actions.append(denyBtn, allowBtn);

  card.append(title, copy);
  if (reason && reason.trim().length > 0) {
    const reasonEl = document.createElement('p');
    reasonEl.className = 'en-access-reason';
    reasonEl.textContent = reason.trim();
    card.append(reasonEl);
  }
  card.append(actions);
  shadow.append(style, card);

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      sendDecision(false);
    }
  };
  window.addEventListener('keydown', onKeyDown, true);

  (document.documentElement || document.body).appendChild(host);
  accessRequestState = {
    requestId,
    host,
    cleanup: () => {
      window.removeEventListener('keydown', onKeyDown, true);
    },
  };
}
