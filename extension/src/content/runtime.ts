import type { ExtensionRuntimeMessage } from '../shared/messages';

export function safeSendRuntimeMessage(message: ExtensionRuntimeMessage): void {
  try {
    const maybePromise = chrome.runtime.sendMessage(message) as unknown;
    if (
      maybePromise &&
      typeof (maybePromise as Promise<unknown>).catch === 'function'
    ) {
      void (maybePromise as Promise<unknown>).catch(() => {});
    }
  } catch {
    // Extension context may be invalidated during reloads.
  }
}
