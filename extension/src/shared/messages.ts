export const STORAGE_TOKEN_KEY = 'antigravityExtensionToken';
export const STORAGE_MODEL_KEY = 'antigravitySelectedModel';
export const STORAGE_CHAT_FONT_SIZE_KEY = 'antigravityChatFontSize';
export const STORAGE_TAB_GROUP_FORMAT_KEY = 'antigravityTabGroupFormat';
export const STORAGE_TAB_GROUP_PREFIX_KEY = 'antigravityTabGroupPrefix';
export const STORAGE_AGENT_PREFIX_POLICY_KEY = 'antigravityAgentTabGroupPrefixPolicy';
export const STORAGE_MUTE_GROUP_TABS_KEY = 'antigravityMuteGroupTabs';
export const STORAGE_COLLAPSE_NEW_GROUPS_KEY = 'antigravityCollapseNewGroups';

export type TabGroupNameFormat =
  | 'prefix_dot'
  | 'label_prefix'
  | 'antigravity_dot'
  | 'agy_dot'
  | 'label_agy';

export type AgentTabGroupPrefixPolicy = 'off' | 'temporary' | 'permanent';

export type AgentTabGroupColor =
  | 'blue'
  | 'purple'
  | 'cyan'
  | 'green'
  | 'orange'
  | 'pink'
  | 'yellow'
  | 'red';

export interface ToolSessionContext {
  sessionKey: string;
  label: string | null;
  color: AgentTabGroupColor;
  isSoloDefault?: boolean;
}

export interface AgentSessionSummary {
  sessionKey: string;
  label: string | null;
  color: AgentTabGroupColor;
  isMultiAgent: boolean;
  isRunning: boolean;
  activeTools: string[];
  tabIds: number[];
  appConversationId: string | null;
  appConversationTitle: string | null;
  updatedAt: string;
}

export interface ActiveSessionAction {
  sessionKey: string;
  label: string | null;
  color: AgentTabGroupColor;
  actionLabel: string;
}

export interface ModelOption {
  id: string;
  label: string;
}

export interface SharedTabSummary {
  id: number;
  title: string;
  url: string;
  windowId?: number;
  groupId?: number;
  sessionKey?: string | null;
  agentLabel?: string | null;
  groupColor?: AgentTabGroupColor;
}

export interface PendingAccessRequest {
  requestId: string;
  reason: string | null;
  tabTitle: string;
  tabOrigin: string;
  requestedAt: string;
  sessionKey?: string | null;
  agentLabel?: string | null;
  agentColor?: AgentTabGroupColor;
}

export interface WindowConfirmationPayload {
  requestId: string;
  mode: 'open_tab' | 'request_access';
  windowId: number;
  windowIndex: number;
  windowCount: number;
  targetUrl: string | null;
  targetOrigin: string | null;
  targetTabTitle: string | null;
  targetTabShareable: boolean;
  targetTabAlreadyShared: boolean;
  reason: string | null;
  hasAntigravityGroup: boolean;
  sharedTabCount: number;
  requestedAt: string;
  agentLabel?: string | null;
  agentColor?: AgentTabGroupColor;
}

export interface ExtensionStatus {
  bridgeConnected: boolean;
  paired: boolean;
  connectionSuperseded?: boolean;
  sharedTabCount: number;
  activeTabShared: boolean;
  activeTabId?: number | null;
  activeTabGroupId?: number | null;
  activeTabSessionKey?: string | null;
  activeTabGroupColor?: AgentTabGroupColor | null;
  activeTabGroupLabel?: string | null;
  sharedTabs: SharedTabSummary[];
  groupId: number | null;
  groupIds?: number[];
  activeAction: string | null;
  activeSessionActions?: ActiveSessionAction[];
  pendingAccessRequest: PendingAccessRequest | null;
  pendingAccessRequests?: PendingAccessRequest[];
  tabGroupFormat?: TabGroupNameFormat;
  tabGroupPrefix?: string;
  agentTabGroupPrefixPolicy?: AgentTabGroupPrefixPolicy;
  muteGroupTabs?: boolean;
  collapseNewGroups?: boolean;
}

export interface ChatToolStep {
  name: string;
  label?: string;
  info?: string;
  status: 'running' | 'done' | 'error';
}

export interface TextSelectionContext {
  text: string;
  url: string;
  title: string;
  tabId: number;
}

export interface RegionCaptureRect {
  x: number;
  y: number;
  width: number;
  height: number;
  viewportWidth: number;
  viewportHeight: number;
  dpr: number;
}

export interface RegionCaptureAttachment {
  id: string;
  dataUrl: string;
  width: number;
  height: number;
  url: string;
  title: string;
}

export interface ChatContextAttachments {
  textSelection?: { text: string; url: string; title: string } | null;
  imageCaptures?: RegionCaptureAttachment[];
}

export interface ChatMessageAttachmentSummary {
  kind: 'text' | 'image';
  label: string;
  preview?: string;
  dataUrl?: string;
}

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  timestamp: string;
  durationSeconds?: number;
  tools?: ChatToolStep[];
  attachments?: ChatMessageAttachmentSummary[];
}

export type ConversationFilterSource = 'all' | 'cli' | 'app';

export interface ConversationSummary {
  id: string;
  title: string;
  source: 'cli' | 'app';
  readOnly: boolean;
  updatedAt: string;
  preview: string;
}

export interface ExternalAppHandoffAction {
  id: string;
  summary: string;
  tabId?: number | null;
  tabUrl?: string | null;
  at?: string;
}

export interface ExternalAppHandoff {
  id: string;
  sessionKey?: string;
  agentLabel?: string | null;
  agentColor?: AgentTabGroupColor;
  appConversationId: string | null;
  appConversationTitle: string | null;
  appRequestPreview: string | null;
  actionSummary: string;
  actions: string[];
  actionItems?: ExternalAppHandoffAction[];
  tabId?: number | null;
  tabUrl: string | null;
  tabTitle: string | null;
  completedAt: string;
  updatedAt: string;
}

export type SidePanelPortMessage =
  | { type: 'TEXT_SELECTION_UPDATED'; selection: TextSelectionContext | null }
  | { type: 'REGION_CAPTURE_READY'; capture: RegionCaptureAttachment }
  | { type: 'REGION_CAPTURE_STATE'; active: boolean; error?: string }
  | {
      type: 'ACCESS_REQUEST_UPDATED';
      request: PendingAccessRequest | null;
      requests?: PendingAccessRequest[];
    }
  | {
      type: 'ACTIVE_ACTION_UPDATED';
      activeAction: string | null;
      activeSessionActions?: ActiveSessionAction[];
    }
  | { type: 'START_NEW_CONVERSATION' };

export type ExtensionRuntimeMessage =
  | { type: 'GET_STATUS' }
  | { type: 'SHARE_ACTIVE_TAB' }
  | { type: 'UNSHARE_TAB'; tabId?: number }
  | { type: 'FOCUS_TAB'; tabId: number }
  | { type: 'UNSHARE_ALL_TABS' }
  | { type: 'OPEN_SIDE_PANEL' }
  | { type: 'EMERGENCY_STOP'; sessionKey?: string }
  | { type: 'SET_TAB_GROUP_FORMAT'; format: TabGroupNameFormat }
  | { type: 'SET_TAB_GROUP_PREFIX'; prefix: string }
  | { type: 'SET_AGENT_PREFIX_POLICY'; policy: AgentTabGroupPrefixPolicy }
  | { type: 'SET_MUTE_GROUP_TABS'; enabled: boolean }
  | { type: 'SET_COLLAPSE_NEW_GROUPS'; enabled: boolean }
  | { type: 'PAIR_WITH_CODE'; code: string }
  | { type: 'UNPAIR' }
  | { type: 'RECONNECT_BRIDGE' }
  | { type: 'START_REGION_CAPTURE' }
  | { type: 'CANCEL_REGION_CAPTURE' }
  | { type: 'RESOLVE_ACCESS_REQUEST'; requestId: string; approved: boolean }
  | { type: 'GET_WINDOW_CONFIRMATION'; requestId: string; windowId: number }
  | {
      type: 'RESOLVE_WINDOW_CONFIRMATION';
      requestId: string;
      windowId: number;
      approved: boolean;
    }
  | {
      type: 'OVERLAY_SHOW';
      label?: string;
      agentLabel?: string | null;
      color?: AgentTabGroupColor;
    }
  | { type: 'OVERLAY_HIDE' }
  | {
      type: 'OVERLAY_ACTION';
      action: 'click' | 'focus' | 'hover';
      x: number;
      y: number;
      instant?: boolean;
      agentLabel?: string | null;
      color?: AgentTabGroupColor;
    }
  | { type: 'OVERLAY_START_REGION_CAPTURE' }
  | { type: 'OVERLAY_CANCEL_REGION_CAPTURE' }
  | { type: 'OVERLAY_ENABLE_SELECTION_TRACKING'; enabled: boolean }
  | {
      type: 'OVERLAY_SHOW_ACCESS_REQUEST';
      requestId: string;
      reason: string | null;
      agentLabel?: string | null;
      color?: AgentTabGroupColor;
    }
  | { type: 'OVERLAY_HIDE_ACCESS_REQUEST'; requestId?: string }
  | { type: 'ACCESS_REQUEST_DECISION'; requestId: string; approved: boolean }
  | { type: 'PAGE_SELECTION_CHANGED'; text: string; url: string; title: string }
  | {
      type: 'REGION_CAPTURE_SELECTED';
      rect: RegionCaptureRect;
      url: string;
      title: string;
    }
  | { type: 'REGION_CAPTURE_CANCELLED' };

export interface ExtensionActionResponse {
  ok: boolean;
  status?: ExtensionStatus;
  confirmation?: WindowConfirmationPayload | null;
  error?: string;
}
