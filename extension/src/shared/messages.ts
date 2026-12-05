export const STORAGE_TOKEN_KEY = 'antigravityExtensionToken';
export const STORAGE_MODEL_KEY = 'antigravitySelectedModel';
export const STORAGE_CHAT_FONT_SIZE_KEY = 'antigravityChatFontSize';

export interface ModelOption {
  id: string;
  label: string;
}

export interface SharedTabSummary {
  id: number;
  title: string;
  url: string;
}

export interface ExtensionStatus {
  bridgeConnected: boolean;
  paired: boolean;
  sharedTabCount: number;
  activeTabShared: boolean;
  sharedTabs: SharedTabSummary[];
  groupId: number | null;
  activeAction: string | null;
}

export interface ChatToolStep {
  name: string;
  label?: string;
  info?: string;
  status: 'running' | 'done' | 'error';
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  timestamp: string;
  durationSeconds?: number;
  tools?: ChatToolStep[];
}

export interface ConversationSummary {
  id: string;
  title: string;
  source: 'cli' | 'app';
  readOnly: boolean;
  updatedAt: string;
  preview: string;
}

export type ExtensionRuntimeMessage =
  | { type: 'GET_STATUS' }
  | { type: 'SHARE_ACTIVE_TAB' }
  | { type: 'UNSHARE_TAB'; tabId?: number }
  | { type: 'UNSHARE_ALL_TABS' }
  | { type: 'OPEN_SIDE_PANEL' }
  | { type: 'EMERGENCY_STOP' }
  | { type: 'PAIR_WITH_CODE'; code: string }
  | { type: 'UNPAIR' }
  | { type: 'RECONNECT_BRIDGE' }
  | { type: 'OVERLAY_SHOW'; label?: string }
  | { type: 'OVERLAY_HIDE' }
  | { type: 'OVERLAY_ACTION'; action: 'click' | 'focus'; x: number; y: number };

export interface ExtensionActionResponse {
  ok: boolean;
  status?: ExtensionStatus;
  error?: string;
}
