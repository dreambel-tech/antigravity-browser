/**
 * Pure helper utilities for CDP accessibility snapshots, element geometry,
 * keyboard event mapping, and text chunking.
 */

export interface CdpAxProperty {
  name?: string;
  value?: { value?: unknown };
}

export interface CdpAxNode {
  nodeId?: string;
  ignored?: boolean;
  role?: { value?: string };
  name?: { value?: string };
  description?: { value?: string };
  value?: { value?: unknown };
  properties?: CdpAxProperty[];
  backendDOMNodeId?: number;
  childIds?: string[];
}

export interface FormatAxOptions {
  maxNodes?: number;
  interactiveOnly?: boolean;
}

export interface KeyDispatchSpec {
  key: string;
  code?: string;
  windowsVirtualKeyCode?: number;
  nativeVirtualKeyCode?: number;
  text?: string;
  unmodifiedText?: string;
  commands?: string[];
  useKeyDown: boolean;
}

const SKIPPED_ROLES = new Set([
  'none',
  'presentation',
  'InlineTextBox',
  'LineBreak',
  'LayoutTable',
  'LayoutTableRow',
  'LayoutTableCell',
]);

const INTERACTIVE_OR_ANCHOR_ROLES = new Set([
  'button',
  'link',
  'textbox',
  'searchbox',
  'combobox',
  'listbox',
  'option',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'checkbox',
  'radio',
  'switch',
  'tab',
  'slider',
  'spinbutton',
  'treeitem',
  'gridcell',
  'dialog',
  'alertdialog',
  'heading',
  'navigation',
  'main',
  'form',
]);

function getPropValue(node: CdpAxNode, propName: string): unknown {
  const prop = node.properties?.find((item) => item.name === propName);
  return prop?.value?.value;
}

function isTruthyProp(value: unknown): boolean {
  return value === true || value === 'true';
}

function formatNodeFlags(node: CdpAxNode): string {
  const flags: string[] = [];
  const disabled = getPropValue(node, 'disabled');
  const focused = getPropValue(node, 'focused');
  const editable = getPropValue(node, 'editable');
  const multiline = getPropValue(node, 'multiline');
  const readonly = getPropValue(node, 'readonly');
  const required = getPropValue(node, 'required');
  const selected = getPropValue(node, 'selected');
  const checked = getPropValue(node, 'checked');
  const expanded = getPropValue(node, 'expanded');
  const pressed = getPropValue(node, 'pressed');

  if (isTruthyProp(disabled)) flags.push('disabled');
  if (isTruthyProp(focused)) flags.push('focused');
  if (
    editable === true ||
    editable === 'plaintext' ||
    editable === 'richtext'
  ) {
    flags.push('editable');
  }
  if (isTruthyProp(multiline)) flags.push('multiline');
  if (isTruthyProp(readonly)) flags.push('readonly');
  if (isTruthyProp(required)) flags.push('required');
  if (isTruthyProp(selected)) flags.push('selected');
  if (checked === true || checked === 'true') flags.push('checked');
  else if (checked === 'mixed') flags.push('checked=mixed');
  if (expanded === true || expanded === 'true') flags.push('expanded=true');
  else if (expanded === false || expanded === 'false') flags.push('expanded=false');
  if (pressed === true || pressed === 'true') flags.push('pressed');

  return flags.length > 0 ? ` (${flags.join(', ')})` : '';
}

/**
 * Formats a CDP Accessibility tree into an indented text tree with stable [eN] refs.
 */
export function formatAxSnapshot(
  nodes: CdpAxNode[],
  options: number | FormatAxOptions = 400
): { text: string; refMap: Map<string, number> } {
  const maxNodes =
    typeof options === 'number'
      ? options
      : typeof options.maxNodes === 'number' && options.maxNodes > 0
        ? options.maxNodes
        : 400;
  const interactiveOnly =
    typeof options === 'object' && options !== null
      ? Boolean(options.interactiveOnly)
      : false;

  const nodeById = new Map<string, CdpAxNode>();
  for (const node of nodes) {
    if (node.nodeId) {
      nodeById.set(node.nodeId, node);
    }
  }

  const refMap = new Map<string, number>();
  const lines: string[] = [];
  const visited = new Set<string>();
  const MAX_AX_DEPTH = 64;
  let refCounter = 0;

  const visit = (nodeId: string, depth: number, parentPrintedName: string) => {
    if (lines.length >= maxNodes || depth > MAX_AX_DEPTH || visited.has(nodeId)) {
      return;
    }
    visited.add(nodeId);
    const node = nodeById.get(nodeId);
    if (!node) {
      return;
    }

    const role = node.role?.value ?? '';
    const name = typeof node.name?.value === 'string' ? node.name.value.trim() : '';
    const description =
      typeof node.description?.value === 'string'
        ? node.description.value.trim()
        : '';
    const rawVal = node.value?.value;
    const valStr =
      rawVal !== undefined && rawVal !== null && String(rawVal).trim().length > 0
        ? ` value=${JSON.stringify(String(rawVal).slice(0, 120))}`
        : '';
    const descStr =
      description.length > 0 && description !== name
        ? ` desc=${JSON.stringify(description.slice(0, 100))}`
        : '';

    const editable = getPropValue(node, 'editable');
    const isEditable =
      editable === true || editable === 'plaintext' || editable === 'richtext';
    const isFocusable = isTruthyProp(getPropValue(node, 'focusable'));
    const hasBackendId = typeof node.backendDOMNodeId === 'number';

    const isGenericNoise =
      role === 'generic' && !(isEditable || (isFocusable && hasBackendId));
    const isDuplicateStaticText =
      role === 'StaticText' &&
      name.length > 0 &&
      parentPrintedName.length > 0 &&
      name === parentPrintedName;

    let shouldPrint =
      !node.ignored &&
      role.length > 0 &&
      !SKIPPED_ROLES.has(role) &&
      !isGenericNoise &&
      !isDuplicateStaticText &&
      (name.length > 0 || hasBackendId);

    if (shouldPrint && interactiveOnly) {
      shouldPrint =
        INTERACTIVE_OR_ANCHOR_ROLES.has(role) || isEditable || isFocusable;
    }

    let nextDepth = depth;
    let nextParentName = parentPrintedName;
    if (shouldPrint) {
      let refBadge = '';
      if (hasBackendId) {
        refCounter += 1;
        const refId = `e${refCounter}`;
        refMap.set(refId, node.backendDOMNodeId as number);
        refBadge = `[${refId}] `;
      }
      const indent = '  '.repeat(Math.min(depth, 10));
      const labelPart = name ? ` ${JSON.stringify(name.slice(0, 160))}` : '';
      const flagsStr = formatNodeFlags(node);
      lines.push(`${indent}${refBadge}${role}${labelPart}${valStr}${descStr}${flagsStr}`);
      nextDepth = depth + 1;
      nextParentName = name || parentPrintedName;
    }

    for (const childId of node.childIds ?? []) {
      if (lines.length >= maxNodes) break;
      visit(childId, nextDepth, nextParentName);
    }
  };

  if (nodes[0]?.nodeId) {
    visit(nodes[0].nodeId, 0, '');
  }

  return { text: lines.join('\n'), refMap };
}

/**
 * Computes the center and dimensions of a CDP 8-point quad [x1,y1,...,x4,y4].
 */
export function quadToCenter(
  quad: number[]
): { x: number; y: number; width: number; height: number } | null {
  if (!Array.isArray(quad) || quad.length < 8) {
    return null;
  }
  const xs = [quad[0], quad[2], quad[4], quad[6]];
  const ys = [quad[1], quad[3], quad[5], quad[7]];
  if (xs.some((n) => !Number.isFinite(n)) || ys.some((n) => !Number.isFinite(n))) {
    return null;
  }
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  const width = maxX - minX;
  const height = maxY - minY;
  if (width <= 0 || height <= 0) {
    return null;
  }
  return {
    x: Math.round((minX + maxX) / 2),
    y: Math.round((minY + maxY) / 2),
    width,
    height,
  };
}

/**
 * Picks the first non-empty visible quad from DOM.getContentQuads.
 */
export function pickBestQuadCenter(
  quads: number[][]
): { x: number; y: number; width: number; height: number } | null {
  for (const quad of quads) {
    const center = quadToCenter(quad);
    if (center) {
      return center;
    }
  }
  return null;
}

/**
 * Converts modifier name strings into CDP's bitmask (Alt=1, Control=2, Meta=4, Shift=8).
 */
export function toModifierBitmask(rawModifiers: unknown): number {
  if (!Array.isArray(rawModifiers)) return 0;
  let mask = 0;
  for (const mod of rawModifiers) {
    if (mod === 'Alt') mask |= 1;
    else if (mod === 'Control') mask |= 2;
    else if (mod === 'Meta') mask |= 4;
    else if (mod === 'Shift') mask |= 8;
  }
  return mask;
}

const SPECIAL_KEYS: Record<
  string,
  { key: string; code: string; keyCode: number; text?: string; command?: string }
> = {
  Enter: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  Tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  Escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  Esc: { key: 'Escape', code: 'Escape', keyCode: 27 },
  Backspace: {
    key: 'Backspace',
    code: 'Backspace',
    keyCode: 8,
    command: 'deleteBackward',
  },
  Delete: {
    key: 'Delete',
    code: 'Delete',
    keyCode: 46,
    command: 'deleteForward',
  },
  Space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
  ' ': { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  Home: { key: 'Home', code: 'Home', keyCode: 36 },
  End: { key: 'End', code: 'End', keyCode: 35 },
  PageUp: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
  Insert: { key: 'Insert', code: 'Insert', keyCode: 45 },
};

/**
 * Resolves a DOM key name and modifier bitmask into complete CDP Input.dispatchKeyEvent fields.
 */
export function resolveKeySpec(rawKey: string, modifiersMask = 0): KeyDispatchSpec {
  const key = String(rawKey ?? '');
  const hasControlOrMeta = (modifiersMask & (2 | 4)) !== 0;
  const hasNonShiftModifier = (modifiersMask & (1 | 2 | 4)) !== 0;

  const special = SPECIAL_KEYS[key];
  if (special) {
    const includeText = Boolean(special.text && !hasNonShiftModifier);
    const commands =
      special.command && !hasNonShiftModifier ? [special.command] : undefined;
    return {
      key: special.key,
      code: special.code,
      windowsVirtualKeyCode: special.keyCode,
      nativeVirtualKeyCode: special.keyCode,
      ...(includeText
        ? { text: special.text, unmodifiedText: special.text }
        : {}),
      ...(commands ? { commands } : {}),
      useKeyDown: includeText,
    };
  }

  const fnMatch = /^F([1-9]|1[0-2])$/.exec(key);
  if (fnMatch) {
    const num = Number.parseInt(fnMatch[1], 10);
    const keyCode = 111 + num;
    return {
      key,
      code: key,
      windowsVirtualKeyCode: keyCode,
      nativeVirtualKeyCode: keyCode,
      useKeyDown: false,
    };
  }

  if (key.length === 1) {
    const upper = key.toUpperCase();
    const charCode = upper.charCodeAt(0);
    if (upper >= 'A' && upper <= 'Z') {
      const commands =
        hasControlOrMeta && upper === 'A' ? ['selectAll'] : undefined;
      return {
        key,
        code: `Key${upper}`,
        windowsVirtualKeyCode: charCode,
        nativeVirtualKeyCode: charCode,
        ...(!hasNonShiftModifier ? { text: key, unmodifiedText: key } : {}),
        ...(commands ? { commands } : {}),
        useKeyDown: !hasNonShiftModifier,
      };
    }
    if (key >= '0' && key <= '9') {
      return {
        key,
        code: `Digit${key}`,
        windowsVirtualKeyCode: charCode,
        nativeVirtualKeyCode: charCode,
        ...(!hasNonShiftModifier ? { text: key, unmodifiedText: key } : {}),
        useKeyDown: !hasNonShiftModifier,
      };
    }
    return {
      key,
      ...(!hasNonShiftModifier ? { text: key, unmodifiedText: key } : {}),
      useKeyDown: !hasNonShiftModifier,
    };
  }

  return {
    key,
    useKeyDown: false,
  };
}

/**
 * Splits text on line breaks so newlines can be typed with Shift+Enter safely.
 */
export function splitTextForTyping(text: string): string[] {
  return String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
}

export interface OrganicTypingStep {
  text: string;
  delayMs: number;
}

export interface SmoothScrollStep {
  deltaX: number;
  deltaY: number;
  delayMs: number;
}

/**
 * Plans progressive mouse-wheel pulses along a smooth ease-in-out inertia curve
 * so scrolling feels fluid and legible without rounding drift.
 */
export function planSmoothScrollSteps(
  rawDeltaX: number,
  rawDeltaY: number,
  options: { reducedMotion?: boolean } = {}
): SmoothScrollStep[] {
  const totalX = Number.isFinite(rawDeltaX) ? Math.round(rawDeltaX) : 0;
  const totalY = Number.isFinite(rawDeltaY) ? Math.round(rawDeltaY) : 0;
  if (totalX === 0 && totalY === 0) {
    return [];
  }

  const distance = Math.hypot(totalX, totalY);
  if (options.reducedMotion || distance < 24) {
    return [{ deltaX: totalX, deltaY: totalY, delayMs: 0 }];
  }

  const durationMs = Math.round(Math.min(720, Math.max(300, 220 + distance * 0.45)));
  const maxStepsByDistance = Math.max(4, Math.ceil(distance / 3));
  const stepCount = Math.min(42, maxStepsByDistance, Math.max(8, Math.round(durationMs / 17)));
  const frameIntervalMs = Math.max(12, Math.round(durationMs / stepCount));

  // Blended sine + cubic ease-in-out gives a gentle launch, steady cruise, and soft inertia settle.
  const easeInertia = (t: number): number => {
    const sine = 0.5 * (1 - Math.cos(Math.PI * t));
    const cubic = t < 0.5 ? 4 * t * t * t : 1 - ((-2 * t + 2) ** 3) / 2;
    return 0.35 * sine + 0.65 * cubic;
  };

  const steps: SmoothScrollStep[] = [];
  let prevX = 0;
  let prevY = 0;
  let pendingDelayMs = 0;

  for (let i = 1; i <= stepCount; i += 1) {
    const isLast = i === stepCount;
    const progress = isLast ? 1 : easeInertia(i / stepCount);
    const nextX = isLast ? totalX : Math.round(totalX * progress);
    const nextY = isLast ? totalY : Math.round(totalY * progress);
    const stepX = nextX - prevX;
    const stepY = nextY - prevY;

    if (stepX === 0 && stepY === 0 && !isLast) {
      pendingDelayMs += frameIntervalMs;
      continue;
    }

    if (stepX !== 0 || stepY !== 0) {
      steps.push({
        deltaX: stepX,
        deltaY: stepY,
        delayMs: isLast ? 0 : frameIntervalMs + pendingDelayMs,
      });
      pendingDelayMs = 0;
      prevX = nextX;
      prevY = nextY;
    } else if (steps.length > 0 && isLast) {
      steps[steps.length - 1].delayMs = 0;
    }
  }

  return steps;
}

/**
 * Plans brisk, human-followable typing bursts for a single line of text without
 * splitting UTF-16 surrogate pairs. Short messages type char-by-char; longer text
 * scales burst size so typing remains snappy (under ~1.8s).
 */
export function planOrganicTypingSteps(line: string): OrganicTypingStep[] {
  const chars = Array.from(String(line ?? ''));
  const len = chars.length;
  if (len === 0) {
    return [];
  }

  const charsPerBurst =
    len <= 60 ? 1 : len <= 160 ? 2 : Math.min(6, Math.ceil(len / 85));
  const baseMs = charsPerBurst === 1 ? 22 : charsPerBurst === 2 ? 18 : 16;

  const steps: OrganicTypingStep[] = [];
  for (let i = 0, stepIndex = 0; i < len; i += charsPerBurst, stepIndex += 1) {
    const piece = chars.slice(i, i + charsPerBurst).join('');
    const lastChar = piece[piece.length - 1] ?? '';
    let delayMs = baseMs + (((stepIndex * 7) % 11) - 4);
    if (lastChar === ' ') {
      delayMs += 10;
    } else if (/[.,!?;:]/.test(lastChar)) {
      delayMs += 22;
    }
    steps.push({ text: piece, delayMs: Math.max(10, delayMs) });
  }
  return steps;
}

/**
 * Checks whether navigating from currentUrl to nextUrl only changes the URL hash.
 */
export function isHashOnlyNavigation(currentUrl: string, nextUrl: string): boolean {
  try {
    const a = new URL(currentUrl);
    const b = new URL(nextUrl);
    return (
      a.origin === b.origin &&
      a.pathname === b.pathname &&
      a.search === b.search &&
      a.hash !== b.hash
    );
  } catch {
    return false;
  }
}
