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

export interface RectLike {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

export interface ViewportBounds {
  width: number;
  height: number;
}

export interface ScrollContainerMetrics {
  scrollLeft: number;
  scrollTop: number;
  scrollWidth: number;
  scrollHeight: number;
  clientWidth: number;
  clientHeight: number;
}

const SKIPPED_ROLES = new Set([
  'none',
  'presentation',
  'InlineTextBox',
  'LineBreak',
  'LayoutTable',
  'LayoutTableRow',
  'LayoutTableCell',
  'IframePresentational',
  'RubyAnnotation',
]);

const NAMELESS_NOISE_ROLES = new Set([
  'generic',
  'group',
  'Section',
  'section',
  'paragraph',
  'LabelText',
  'Legend',
  'Caption',
  'DescriptionList',
  'DescriptionListTerm',
  'DescriptionListDetail',
  'Abbr',
  'Time',
  'Mark',
  'Strong',
  'Emphasis',
  'Code',
  'Superscript',
  'Subscript',
  'Blockquote',
  'Figure',
  'Figcaption',
  'blockquote',
  'time',
  'code',
  'strong',
  'emphasis',
  'mark',
  'Header',
  'Footer',
  'header',
  'footer',
]);

const DECORATIVE_GRAPHIC_ROLES = new Set([
  'image',
  'img',
  'SvgRoot',
  'SVGRoot',
  'GraphicsDocument',
  'GraphicsObject',
  'GraphicsSymbol',
  'SVGSymbol',
  'Canvas',
  'canvas',
]);

const COMPACT_TEXT_HOLDER_ROLES = new Set([
  'button',
  'link',
  'heading',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'tab',
  'option',
  'checkbox',
  'radio',
  'switch',
  'treeitem',
  'paragraph',
  'LabelText',
  'tooltip',
  'status',
  'alert',
  'cell',
  'gridcell',
  'columnheader',
  'rowheader',
  'caption',
]);

const TRIVIAL_STATIC_TEXT_RE = /^[\s·•|\/—–\-,:;()[\]]+$/;
const BULLET_MARKER_RE = /^[\s•·◦▪\-*]*$/;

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
  const scrollable = getPropValue(node, 'scrollable');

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
  if (isTruthyProp(scrollable)) flags.push('scrollable');

  return flags.length > 0 ? ` (${flags.join(', ')})` : '';
}

function normalizeAxText(raw: unknown): string {
  return typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : '';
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

  const visit = (
    nodeId: string,
    depth: number,
    parentPrintedName: string,
    parentPrintedRole: string
  ) => {
    if (lines.length >= maxNodes || depth > MAX_AX_DEPTH || visited.has(nodeId)) {
      return;
    }
    visited.add(nodeId);
    const node = nodeById.get(nodeId);
    if (!node) {
      return;
    }

    const role = node.role?.value ?? '';
    const name = normalizeAxText(node.name?.value);
    const description = normalizeAxText(node.description?.value);
    const rawVal = node.value?.value;
    const valText =
      rawVal !== undefined && rawVal !== null ? normalizeAxText(String(rawVal)) : '';
    const valStr =
      valText.length > 0 && valText !== name
        ? ` value=${JSON.stringify(valText.slice(0, 120))}`
        : '';
    const descStr =
      description.length > 0 && description !== name
        ? ` desc=${JSON.stringify(description.slice(0, 100))}`
        : '';

    const editable = getPropValue(node, 'editable');
    const isEditable =
      editable === true || editable === 'plaintext' || editable === 'richtext';
    const isFocusable = isTruthyProp(getPropValue(node, 'focusable'));
    const isScrollable = isTruthyProp(getPropValue(node, 'scrollable'));
    const hasBackendId = typeof node.backendDOMNodeId === 'number';

    const isNamelessNoise =
      NAMELESS_NOISE_ROLES.has(role) &&
      name.length === 0 &&
      !valStr &&
      !descStr &&
      !(isEditable || (isFocusable && hasBackendId) || (isScrollable && hasBackendId));
    const isDecorativeGraphic =
      DECORATIVE_GRAPHIC_ROLES.has(role) &&
      name.length === 0 &&
      !descStr &&
      !isFocusable &&
      !isEditable &&
      !isScrollable;
    const isNoisyStaticText =
      role === 'StaticText' &&
      (name.length === 0 ||
        TRIVIAL_STATIC_TEXT_RE.test(name) ||
        (parentPrintedName.length > 0 &&
          (name === parentPrintedName ||
            (COMPACT_TEXT_HOLDER_ROLES.has(parentPrintedRole) &&
              parentPrintedName.includes(name)))));
    const isBulletMarker = role === 'ListMarker' && BULLET_MARKER_RE.test(name);

    let shouldPrint =
      !node.ignored &&
      role.length > 0 &&
      !SKIPPED_ROLES.has(role) &&
      !isNamelessNoise &&
      !isDecorativeGraphic &&
      !isNoisyStaticText &&
      !isBulletMarker &&
      (name.length > 0 || Boolean(valStr) || Boolean(descStr) || hasBackendId);

    if (shouldPrint && interactiveOnly) {
      shouldPrint =
        INTERACTIVE_OR_ANCHOR_ROLES.has(role) ||
        isEditable ||
        isFocusable ||
        (isScrollable && hasBackendId);
    }

    let nextDepth = depth;
    let nextParentName = parentPrintedName;
    let nextParentRole = parentPrintedRole;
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
      nextParentRole = role;
    }

    for (const childId of node.childIds ?? []) {
      if (lines.length >= maxNodes) break;
      visit(childId, nextDepth, nextParentName, nextParentRole);
    }
  };

  if (nodes[0]?.nodeId) {
    visit(nodes[0].nodeId, 0, '', '');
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
 * Computes a safe CSS viewport wheel coordinate inside the visible intersection of
 * a container's bounding box and the viewport, avoiding right-edge scrollbar tracks.
 */
export function clampPointToViewportRect(
  rect: RectLike,
  viewport: ViewportBounds
): { x: number; y: number } | null {
  if (
    !rect ||
    !viewport ||
    !(viewport.width > 0) ||
    !(viewport.height > 0) ||
    !(rect.width > 0) ||
    !(rect.height > 0)
  ) {
    return null;
  }
  const visLeft = Math.max(0, rect.left);
  const visRight = Math.min(viewport.width, rect.right);
  const visTop = Math.max(0, rect.top);
  const visBottom = Math.min(viewport.height, rect.bottom);
  const visW = visRight - visLeft;
  const visH = visBottom - visTop;
  if (visW <= 1 || visH <= 1) {
    return null;
  }
  const safeRight = visW > 32 ? visRight - 18 : visRight;
  const x = Math.round((visLeft + safeRight) / 2);
  const y = Math.round((visTop + visBottom) / 2);
  return {
    x: Math.max(0, Math.min(Math.round(viewport.width) - 1, x)),
    y: Math.max(0, Math.min(Math.round(viewport.height) - 1, y)),
  };
}

/**
 * Checks whether a scroll container still has scrollable room in the given direction.
 */
export function canScrollContainerInDirection(
  metrics: ScrollContainerMetrics,
  direction: string
): boolean {
  const tol = 1;
  if (direction === 'down') {
    return metrics.scrollTop + metrics.clientHeight < metrics.scrollHeight - tol;
  }
  if (direction === 'up') {
    return metrics.scrollTop > tol;
  }
  if (direction === 'right') {
    return metrics.scrollLeft + metrics.clientWidth < metrics.scrollWidth - tol;
  }
  if (direction === 'left') {
    return metrics.scrollLeft > tol;
  }
  return false;
}

/**
 * Normalizes scroll container metrics with boundary flags (atTop/atBottom/atLeft/atRight).
 */
export function summarizeScrollState(metrics: ScrollContainerMetrics): {
  scrollLeft: number;
  scrollTop: number;
  scrollWidth: number;
  scrollHeight: number;
  clientWidth: number;
  clientHeight: number;
  atTop: boolean;
  atBottom: boolean;
  atLeft: boolean;
  atRight: boolean;
} {
  const scrollLeft = Math.round(metrics.scrollLeft);
  const scrollTop = Math.round(metrics.scrollTop);
  const scrollWidth = Math.round(metrics.scrollWidth);
  const scrollHeight = Math.round(metrics.scrollHeight);
  const clientWidth = Math.round(metrics.clientWidth);
  const clientHeight = Math.round(metrics.clientHeight);
  return {
    scrollLeft,
    scrollTop,
    scrollWidth,
    scrollHeight,
    clientWidth,
    clientHeight,
    atTop: scrollTop <= 1,
    atBottom: scrollTop + clientHeight >= scrollHeight - 1,
    atLeft: scrollLeft <= 1,
    atRight: scrollLeft + clientWidth >= scrollWidth - 1,
  };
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

/**
 * Checks whether a target coordinate shifted by more than `thresholdPx` CSS pixels
 * (e.g., due to Chrome's debugger infobar resizing the viewport or a CSS transition).
 */
export function hasPointShifted(
  before: { x: number; y: number },
  after: { x: number; y: number },
  thresholdPx = 2
): boolean {
  return Math.hypot(after.x - before.x, after.y - before.y) > thresholdPx;
}

/**
 * Computes deterministic candidate click coordinates inside the visible intersection
 * of an element's bounding rect and the viewport: center first, then inset quadrants.
 */
export function computeClickSamplePoints(
  rect: RectLike,
  viewport?: ViewportBounds | null
): Array<{ x: number; y: number }> {
  if (!rect || !(rect.width > 0) || !(rect.height > 0)) {
    return [];
  }
  const hasViewport =
    Boolean(viewport) &&
    typeof viewport?.width === 'number' &&
    viewport.width > 0 &&
    typeof viewport?.height === 'number' &&
    viewport.height > 0;
  const visLeft = hasViewport ? Math.max(0, rect.left) : rect.left;
  const visRight = hasViewport ? Math.min(viewport!.width, rect.right) : rect.right;
  const visTop = hasViewport ? Math.max(0, rect.top) : rect.top;
  const visBottom = hasViewport ? Math.min(viewport!.height, rect.bottom) : rect.bottom;
  const visW = visRight - visLeft;
  const visH = visBottom - visTop;
  if (visW <= 1 || visH <= 1) {
    return [];
  }

  const clamp = (x: number, y: number): { x: number; y: number } => ({
    x: hasViewport
      ? Math.max(0, Math.min(Math.round(viewport!.width) - 1, Math.round(x)))
      : Math.round(x),
    y: hasViewport
      ? Math.max(0, Math.min(Math.round(viewport!.height) - 1, Math.round(y)))
      : Math.round(y),
  });

  const ratios: Array<[number, number]> = [
    [0.5, 0.5],
    [0.25, 0.5],
    [0.75, 0.5],
    [0.5, 0.25],
    [0.5, 0.75],
  ];

  const seen = new Set<string>();
  const points: Array<{ x: number; y: number }> = [];
  for (const [rx, ry] of ratios) {
    const pt = clamp(visLeft + visW * rx, visTop + visH * ry);
    const key = `${pt.x},${pt.y}`;
    if (!seen.has(key)) {
      seen.add(key);
      points.push(pt);
    }
  }
  return points;
}

/**
 * Pure FIFO per-key async lock queue with AbortSignal cancellation while waiting.
 * Keeps concurrent requests on different keys parallel while strictly ordering
 * operations targeting the same tab.
 */
export function createKeyedFifoQueue() {
  const tails = new Map<number, Promise<void>>();

  return async function runQueued<T>(
    key: number,
    signal: AbortSignal,
    fn: () => Promise<T>,
    onAbortError: () => Error
  ): Promise<T> {
    if (signal.aborted) {
      throw onAbortError();
    }

    const prev = tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const nextTail = prev.then(() => gate);
    tails.set(key, nextTail);

    try {
      await new Promise<void>((resolve, reject) => {
        if (signal.aborted) {
          reject(onAbortError());
          return;
        }
        let settled = false;
        const onAbort = () => {
          if (settled) return;
          settled = true;
          reject(onAbortError());
        };
        signal.addEventListener('abort', onAbort, { once: true });
        prev.then(
          () => {
            if (settled) return;
            settled = true;
            signal.removeEventListener('abort', onAbort);
            resolve();
          },
          () => {
            if (settled) return;
            settled = true;
            signal.removeEventListener('abort', onAbort);
            resolve();
          }
        );
      });

      if (signal.aborted) {
        throw onAbortError();
      }
      return await fn();
    } finally {
      release();
      if (tails.get(key) === nextTail) {
        tails.delete(key);
      }
    }
  };
}
