import { isRegionCaptureActive } from './region-capture';
import { safeSendRuntimeMessage } from './runtime';

const MAX_SELECTION_CHARS = 8000;
const TEXT_INPUT_TYPES = new Set(['text', 'search', 'url', 'email', 'tel', 'number']);
const SENSITIVE_AUTOCOMPLETE_RE =
  /\b(current-password|new-password|cc-number|cc-csc|cc-exp|cc-exp-month|cc-exp-year)\b/i;

let selectionTrackingEnabled = false;
let selectionListenersAttached = false;
let selectionDebounceTimer: ReturnType<typeof setTimeout> | null = null;
let lastReportedSelection: string | null = null;

function readSafePageSelection(): string {
  const active = document.activeElement;
  if (active instanceof HTMLInputElement) {
    const type = (active.type || 'text').toLowerCase();
    const autocomplete = active.autocomplete || '';
    if (type === 'password' || SENSITIVE_AUTOCOMPLETE_RE.test(autocomplete)) {
      return '';
    }
    if (
      TEXT_INPUT_TYPES.has(type) &&
      active.selectionStart !== null &&
      active.selectionEnd !== null &&
      active.selectionEnd > active.selectionStart
    ) {
      return active.value
        .slice(active.selectionStart, active.selectionEnd)
        .trim()
        .slice(0, MAX_SELECTION_CHARS);
    }
  } else if (active instanceof HTMLTextAreaElement) {
    const autocomplete = active.autocomplete || '';
    if (SENSITIVE_AUTOCOMPLETE_RE.test(autocomplete)) {
      return '';
    }
    if (
      active.selectionStart !== null &&
      active.selectionEnd !== null &&
      active.selectionEnd > active.selectionStart
    ) {
      return active.value
        .slice(active.selectionStart, active.selectionEnd)
        .trim()
        .slice(0, MAX_SELECTION_CHARS);
    }
  }

  const raw = window.getSelection()?.toString() ?? '';
  return raw.trim().slice(0, MAX_SELECTION_CHARS);
}

function reportCurrentSelection(force = false): void {
  if (!selectionTrackingEnabled || isRegionCaptureActive()) {
    return;
  }
  const text = readSafePageSelection();
  if (!force && text === lastReportedSelection) {
    return;
  }
  lastReportedSelection = text;
  safeSendRuntimeMessage({
    type: 'PAGE_SELECTION_CHANGED',
    text,
    url: window.location.href,
    title: document.title || '',
  });
}

function scheduleSelectionReport(delayMs: number): void {
  if (!selectionTrackingEnabled) {
    return;
  }
  if (selectionDebounceTimer !== null) {
    clearTimeout(selectionDebounceTimer);
  }
  selectionDebounceTimer = setTimeout(() => {
    selectionDebounceTimer = null;
    reportCurrentSelection(false);
  }, delayMs);
}

const handleSelectionChange = (): void => {
  scheduleSelectionReport(140);
};

const handleSelectionInteractionEnd = (): void => {
  scheduleSelectionReport(80);
};

export function setSelectionTrackingEnabled(enabled: boolean): void {
  selectionTrackingEnabled = enabled;
  if (selectionDebounceTimer !== null) {
    clearTimeout(selectionDebounceTimer);
    selectionDebounceTimer = null;
  }

  if (enabled) {
    if (!selectionListenersAttached) {
      selectionListenersAttached = true;
      document.addEventListener('selectionchange', handleSelectionChange);
      document.addEventListener('mouseup', handleSelectionInteractionEnd, true);
      document.addEventListener('keyup', handleSelectionInteractionEnd, true);
    }
    lastReportedSelection = null;
    reportCurrentSelection(true);
  } else {
    if (selectionListenersAttached) {
      selectionListenersAttached = false;
      document.removeEventListener('selectionchange', handleSelectionChange);
      document.removeEventListener('mouseup', handleSelectionInteractionEnd, true);
      document.removeEventListener('keyup', handleSelectionInteractionEnd, true);
    }
    lastReportedSelection = null;
  }
}
