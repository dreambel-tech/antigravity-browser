import type { ModelOption } from '../../shared/messages';

export const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type EffortLevel = (typeof EFFORT_ORDER)[number];

export interface ModelVariant {
  effort: EffortLevel;
  modelId: string;
}

export interface ModelFamily {
  key: string;
  label: string;
  isSecondary: boolean;
  defaultModelId: string;
  variants: ModelVariant[];
}

const EFFORT_ID_RE = /^(.+)-(low|medium|high|xhigh|max)$/i;
const EFFORT_LABEL_RE = /^(.+?)\s*\((Low|Medium|High|XHigh|Max)\)\s*$/i;

const EFFORT_LABELS: Record<EffortLevel, string> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'XHigh',
  max: 'Max',
};

export function formatEffortLabel(effort: EffortLevel): string {
  return EFFORT_LABELS[effort];
}

function normalizeEffortToken(raw: string | undefined): EffortLevel | null {
  if (!raw) return null;
  const lower = raw.trim().toLowerCase();
  return (EFFORT_ORDER as readonly string[]).includes(lower)
    ? (lower as EffortLevel)
    : null;
}

function isSecondaryFamily(key: string, label: string): boolean {
  const lowerKey = key.toLowerCase();
  const lowerLabel = label.toLowerCase();
  return lowerKey.includes('orchestrator') || lowerLabel.includes('orchestrator');
}

function pickDefaultModelId(
  variants: ModelVariant[],
  fallbackId: string
): string {
  const medium = variants.find((v) => v.effort === 'medium');
  if (medium) return medium.modelId;
  const high = variants.find((v) => v.effort === 'high');
  if (high) return high.modelId;
  return variants[0]?.modelId ?? fallbackId;
}

export function groupModelFamilies(models: ModelOption[]): ModelFamily[] {
  const families: ModelFamily[] = [];
  const byKey = new Map<string, ModelFamily>();

  for (const model of models) {
    const id = model.id.trim();
    const label = model.label.trim();
    if (!id || !label) continue;

    if (id.toLowerCase() === 'auto') {
      if (!byKey.has('auto')) {
        const autoFamily: ModelFamily = {
          key: 'auto',
          label,
          isSecondary: false,
          defaultModelId: 'auto',
          variants: [],
        };
        byKey.set('auto', autoFamily);
        families.push(autoFamily);
      }
      continue;
    }

    const idMatch = EFFORT_ID_RE.exec(id);
    const labelMatch = EFFORT_LABEL_RE.exec(label);
    const effort =
      normalizeEffortToken(idMatch?.[2]) ?? normalizeEffortToken(labelMatch?.[2]);

    if (effort) {
      const baseKey = (idMatch?.[1] ?? id).trim().toLowerCase();
      const baseLabel = (labelMatch?.[1] ?? label).trim();
      let family = byKey.get(baseKey);
      if (!family) {
        family = {
          key: baseKey,
          label: baseLabel,
          isSecondary: isSecondaryFamily(baseKey, baseLabel),
          defaultModelId: id,
          variants: [],
        };
        byKey.set(baseKey, family);
        families.push(family);
      }
      if (!family.variants.some((v) => v.effort === effort)) {
        family.variants.push({ effort, modelId: id });
      }
      continue;
    }

    const standaloneKey = id.toLowerCase();
    if (!byKey.has(standaloneKey)) {
      const standalone: ModelFamily = {
        key: standaloneKey,
        label,
        isSecondary: isSecondaryFamily(standaloneKey, label),
        defaultModelId: id,
        variants: [],
      };
      byKey.set(standaloneKey, standalone);
      families.push(standalone);
    }
  }

  for (const family of families) {
    if (family.variants.length > 0) {
      family.variants.sort(
        (a, b) => EFFORT_ORDER.indexOf(a.effort) - EFFORT_ORDER.indexOf(b.effort)
      );
      family.defaultModelId = pickDefaultModelId(
        family.variants,
        family.defaultModelId
      );
    }
  }

  if (!byKey.has('auto')) {
    families.unshift({
      key: 'auto',
      label: 'Auto',
      isSecondary: false,
      defaultModelId: 'auto',
      variants: [],
    });
  }

  return families;
}

export function findSelectionState(
  families: ModelFamily[],
  selectedModelId: string
): { family: ModelFamily; variant: ModelVariant | null } {
  const normalizedId = selectedModelId.trim().toLowerCase();

  for (const family of families) {
    if (family.key === 'auto' && normalizedId === 'auto') {
      return { family, variant: null };
    }
    const matchedVariant = family.variants.find(
      (v) => v.modelId.toLowerCase() === normalizedId
    );
    if (matchedVariant) {
      return { family, variant: matchedVariant };
    }
    if (
      family.variants.length === 0 &&
      family.defaultModelId.toLowerCase() === normalizedId
    ) {
      return { family, variant: null };
    }
  }

  const autoFamily = families.find((f) => f.key === 'auto') ?? families[0];
  return { family: autoFamily, variant: null };
}

export function resolveModelForFamilySwitch(
  targetFamily: ModelFamily,
  preferredEffort: EffortLevel | null
): string {
  if (targetFamily.variants.length === 0) {
    return targetFamily.defaultModelId;
  }
  if (!preferredEffort) {
    return targetFamily.defaultModelId;
  }

  const exact = targetFamily.variants.find((v) => v.effort === preferredEffort);
  if (exact) {
    return exact.modelId;
  }

  const targetIdx = EFFORT_ORDER.indexOf(preferredEffort);
  let nearest = targetFamily.variants[0];
  let minDistance = Infinity;
  for (const candidate of targetFamily.variants) {
    const distance = Math.abs(EFFORT_ORDER.indexOf(candidate.effort) - targetIdx);
    if (distance < minDistance) {
      minDistance = distance;
      nearest = candidate;
    }
  }
  return nearest.modelId;
}
