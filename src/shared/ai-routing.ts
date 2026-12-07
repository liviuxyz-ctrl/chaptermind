/**
 * Per-task Multi-AI Routing & Custom/Local Node Pool (Ollama, LM Studio, Tailscale GPU).
 *
 * Pure helpers + injectable fetch so routing, vision filtering, and offline local-node
 * fallback are 100% unit-testable without chrome.*.
 */

import type { AiProvider, ExtensionSettings } from './types';
import { validateBaseUrl } from './ai-client';

export type AiTaskSlot = 'chapters' | 'deepScan' | 'visionOcr' | 'diagramSvg' | 'ragSynthesis';

export interface CustomAiNode {
  id: string;
  name: string;
  baseUrl: string;
  model: string;
  supportsVision?: boolean;
  apiKey?: string;
  enabled?: boolean;
}

export interface TaskRouteOverride {
  provider?: AiProvider;
  model?: string;
  nodeId?: string;
  /** Allows this specific slot to use a paid OpenRouter model even if bulk slots stay free-only. */
  allowPaidOpenRouter?: boolean;
}

export interface AiRoutingConfig {
  routes?: Partial<Record<AiTaskSlot, TaskRouteOverride>>;
  customNodes?: CustomAiNode[];
}

export interface ResolvedTaskRoute {
  settings: ExtensionSettings;
  routeLabel: string;
  fellBack: boolean;
  fallbackReason?: string;
}

export const AI_TASK_SLOTS: ReadonlyArray<{
  slot: AiTaskSlot;
  label: string;
  requiresVision: boolean;
  hint: string;
}> = [
  {
    slot: 'chapters',
    label: 'Chapters, TL;DR & Briefs',
    requiresVision: false,
    hint: 'High volume — OpenRouter :free or local Ollama keeps cost at $0.',
  },
  {
    slot: 'deepScan',
    label: 'Deep Scan (Hooks / Fluff)',
    requiresVision: false,
    hint: 'Strict timestamp JSON spans; fast models or DeepSeek V3 work well.',
  },
  {
    slot: 'visionOcr',
    label: 'Snap Frame OCR (Vision)',
    requiresVision: true,
    hint: 'Vision-capable models only (Workers AI Vision, Ollama VL, Gemini Flash).',
  },
  {
    slot: 'diagramSvg',
    label: 'Vector Diagram / Mermaid',
    requiresVision: false,
    hint: 'Low volume, high leverage — route to Claude Sonnet / Gemini Pro / DeepSeek R1.',
  },
  {
    slot: 'ragSynthesis',
    label: 'Ask Space & Cross-Check RAG',
    requiresVision: false,
    hint: 'Synthesizing across multiple talks & stances shines on R1 or Pro.',
  },
];

const TEXT_ONLY_PATTERN = /(?:^|\/)deepseek-(?:chat|reasoner|r1|v3)(?:$|[^a-z])|qwen2\.5(?:-coder)?:\d/i;
const VISION_CAPABLE_PATTERN = /(vision|vl|gemini|claude|gpt-4o|gpt-4\.1|gpt-5|llama-3\.2-.*vision|llava|pixtral)/i;

/** Returns false for known text-only models (e.g. DeepSeek text) so visionOcr rejects them safely. */
export function isVisionCapableModel(
  provider: AiProvider | undefined,
  model: string | undefined,
  node?: CustomAiNode
): boolean {
  if (node) {
    if (typeof node.supportsVision === 'boolean') return node.supportsVision;
    return VISION_CAPABLE_PATTERN.test(node.model);
  }
  if (provider === 'deepseek') return false;
  const m = (model ?? '').trim();
  if (!m) return provider === 'gemini' || provider === 'anthropic' || provider === 'openai';
  if (TEXT_ONLY_PATTERN.test(m) && !/vl|vision/i.test(m)) return false;
  return VISION_CAPABLE_PATTERN.test(m);
}

/**
 * Fast health-ping against a local/Tailscale OpenAI-compatible server (`GET <baseUrl>/models`).
 * Returns true on any 2xx reply within timeoutMs; never throws.
 */
export async function probeLocalNodeHealth(
  baseUrl: string,
  timeoutMs = 800,
  fetchFn: typeof fetch = fetch
): Promise<boolean> {
  let cleanBase: string;
  try {
    cleanBase = validateBaseUrl(baseUrl);
  } catch {
    return false;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(100, timeoutMs));
  try {
    const res = await fetchFn(`${cleanBase}/models`, {
      method: 'GET',
      signal: controller.signal,
    });
    return res.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

export function sanitizeCustomNode(raw: unknown): CustomAiNode | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === 'string' && r.id.trim() ? r.id.trim().slice(0, 48) : '';
  const name = typeof r.name === 'string' && r.name.trim() ? r.name.trim().slice(0, 64) : '';
  const baseUrl = typeof r.baseUrl === 'string' && r.baseUrl.trim() ? r.baseUrl.trim().slice(0, 200) : '';
  const model = typeof r.model === 'string' && r.model.trim() ? r.model.trim().slice(0, 120) : '';
  if (!id || !name || !baseUrl || !model) return null;
  return {
    id,
    name,
    baseUrl,
    model,
    supportsVision: Boolean(r.supportsVision),
    ...(typeof r.apiKey === 'string' && r.apiKey.trim() ? { apiKey: r.apiKey.trim() } : {}),
    enabled: r.enabled !== false,
  };
}

/**
 * Resolves the effective ExtensionSettings for a given AI task slot.
 * - Falls back cleanly to `baseSettings` if no override exists.
 * - If a Custom/Local Node is assigned and unreachable (asleep), falls back to `baseSettings`.
 * - Rejects text-only models on `visionOcr` and falls back cleanly.
 */
export async function resolveTaskSettings(
  baseSettings: ExtensionSettings,
  slot: AiTaskSlot | undefined,
  options: {
    checkNodeHealth?: (baseUrl: string) => Promise<boolean>;
    fetchFn?: typeof fetch;
  } = {}
): Promise<ResolvedTaskRoute> {
  if (!slot) {
    return { settings: baseSettings, routeLabel: 'default', fellBack: false };
  }
  const routing = baseSettings.aiRouting;
  const override = routing?.routes?.[slot];
  if (!override) {
    return { settings: baseSettings, routeLabel: 'default', fellBack: false };
  }

  const slotMeta = AI_TASK_SLOTS.find((s) => s.slot === slot);
  const requiresVision = Boolean(slotMeta?.requiresVision);

  // 1. Named Custom / Local Node route (Ollama, LM Studio, Tailscale GPU)
  if (override.nodeId) {
    const node = (routing?.customNodes ?? []).find((n) => n.id === override.nodeId && n.enabled !== false);
    if (!node) {
      return {
        settings: baseSettings,
        routeLabel: 'default',
        fellBack: true,
        fallbackReason: `Custom node "${override.nodeId}" is disabled or missing`,
      };
    }
    if (requiresVision && !isVisionCapableModel('custom', node.model, node)) {
      return {
        settings: baseSettings,
        routeLabel: 'default',
        fellBack: true,
        fallbackReason: `Node "${node.name}" does not support Vision`,
      };
    }
    const probe = options.checkNodeHealth
      ? options.checkNodeHealth
      : (url: string) => probeLocalNodeHealth(url, 800, options.fetchFn ?? fetch);
    const healthy = await probe(node.baseUrl).catch(() => false);
    if (!healthy) {
      return {
        settings: baseSettings,
        routeLabel: 'default',
        fellBack: true,
        fallbackReason: `Local node "${node.name}" is unreachable — fell back to ${baseSettings.apiProvider}`,
      };
    }
    return {
      settings: {
        ...baseSettings,
        apiProvider: 'custom',
        customBaseUrl: node.baseUrl,
        apiModel: override.model?.trim() || node.model,
        apiKey: node.apiKey ?? '',
      },
      routeLabel: `node:${node.name}:${override.model?.trim() || node.model}`,
      fellBack: false,
    };
  }

  // 2. Explicit Provider / Model override (e.g. OpenRouter paid Sonnet for diagramSvg, DeepSeek R1 for RAG)
  const provider = override.provider ?? baseSettings.apiProvider;
  const model = override.model?.trim() ?? '';
  if (requiresVision && !isVisionCapableModel(provider, model || baseSettings.apiModel)) {
    return {
      settings: baseSettings,
      routeLabel: 'default',
      fellBack: true,
      fallbackReason: `${provider}:${model || 'default'} is text-only and cannot handle Vision OCR`,
    };
  }

  const providerKey =
    (baseSettings.providerKeys?.[provider] ?? '').trim() ||
    (provider === baseSettings.apiProvider ? baseSettings.apiKey : '');
  const allowPaid = Boolean(override.allowPaidOpenRouter);

  const nextSettings: ExtensionSettings = {
    ...baseSettings,
    apiProvider: provider,
    apiKey: providerKey,
    ...(model ? { apiModel: model } : {}),
    ...(provider === 'openrouter' && model
      ? {
          openrouterAutoFree: false,
          openrouterFreeOnly: allowPaid ? false : baseSettings.openrouterFreeOnly,
        }
      : {}),
  };

  return {
    settings: nextSettings,
    routeLabel: `${provider}:${nextSettings.apiModel || 'auto'}`,
    fellBack: false,
  };
}
