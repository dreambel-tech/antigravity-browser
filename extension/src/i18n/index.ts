import { en, type MessageKey } from './en';

export type { MessageKey };

/**
 * Resolves a localized UI string by key with simple `{token}` interpolation.
 */
export function t(
  key: MessageKey,
  params?: Record<string, string | number>
): string {
  const template: string = en[key];
  if (!params) {
    return template;
  }

  return template.replace(/\{(\w+)\}/g, (_match, token: string) => {
    const value = params[token];
    return value === undefined ? `{${token}}` : String(value);
  });
}
