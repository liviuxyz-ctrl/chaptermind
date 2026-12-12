/**
 * Per-task Multi-AI Routing & Custom/Local Node Pool (Ollama, LM Studio, Tailscale GPU).
 *
 * Pure helpers + injectable fetch so routing, vision filtering, and offline local-node
 * fallback are 100% unit-testable without chrome.*.
 */

import type { AiProvider, ExtensionSettings } from './types';
import { isLocalOrTailscaleHost, requireLocalProvider, requireLoopback, scrubSecret, validateBaseUrl } from './ai-client';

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

export interface NodePingResult {
  ok: boolean;
  latencyMs: number;
  models: string[];
  error?: string;
  needsPermission?: boolean;
}

/**
 * Chrome optional-host-permission pattern for a Custom/Local/Tailscale node URL.
 * Drops path, query, and port (Chrome match patterns without a port cover every port).
 * Returns null for invalid URLs or public plaintext http:// hosts.
 */
export function nodeOriginPatternForUrl(raw: string): string | null {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  if (u.username || u.password) return null;
  if (u.protocol === 'https:') return `https://${u.hostname}/*`;
  if (u.protocol === 'http:' && isLocalOrTailscaleHost(u.hostname)) return `http://${u.hostname}/*`;
  return null;
}

/**
 * Extracts discovered model IDs from either OpenAI-compatible (`/v1/models` -> `{ data: [{ id }] }`)
 * or Ollama native (`/api/tags` -> `{ models: [{ name }] }`) responses.
 */
export function parseDiscoveredModels(payload: unknown): string[] {
  if (!payload || typeof payload !== 'object') return [];
  const obj = payload as Record<string, unknown>;
  const out = new Set<string>();
  const data = Array.isArray(obj.data) ? obj.data : [];
  for (const item of data) {
    if (item && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string') {
      const id = (item as { id: string }).id.trim();
      if (id) out.add(id);
    }
  }
  const models = Array.isArray(obj.models) ? obj.models : [];
  for (const item of models) {
    if (item && typeof item === 'object') {
      const r = item as { id?: unknown; name?: unknown; model?: unknown };
      const id =
        (typeof r.id === 'string' && r.id.trim()) ||
        (typeof r.name === 'string' && r.name.trim()) ||
        (typeof r.model === 'string' && r.model.trim()) ||
        '';
      if (id) out.add(id);
    }
  }
  return Array.from(out).sort((a, b) => a.localeCompare(b));
}

/**
 * Live ping + model discovery against a local/Tailscale OpenAI-compatible AI node (`GET <baseUrl>/models`).
 * Never throws; scrubs any API key from errors.
 */
export async function pingCustomNode(
  baseUrl: string,
  options: { apiKey?: string; timeoutMs?: number; fetchFn?: typeof fetch; localOnly?: boolean } = {}
): Promise<NodePingResult> {
  const startedAt = Date.now();
  const apiKey = (options.apiKey ?? '').trim();
  let cleanBase: string;
  try {
    cleanBase = validateBaseUrl(baseUrl);
    if (options.localOnly) requireLoopback(cleanBase);
  } catch (err) {
    return {
      ok: false,
      latencyMs: 0,
      models: [],
      error: err instanceof Error ? err.message : 'Invalid node URL',
    };
  }
  const controller = new AbortController();
  const timeoutMs = Math.max(200, options.timeoutMs ?? 1500);
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const headers: Record<string, string> = {};
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  try {
    const res = await (options.fetchFn ?? fetch)(`${cleanBase}/models`, {
      method: 'GET',
      ...(options.localOnly ? { redirect: 'error' as const } : {}),
      headers,
      signal: controller.signal,
    });
    const latencyMs = Math.max(1, Date.now() - startedAt);
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      return {
        ok: false,
        latencyMs,
        models: [],
        error: scrubSecret(`HTTP ${res.status}${text ? `: ${text.slice(0, 120)}` : ''}`, apiKey),
      };
    }
    const json = await res.json().catch(() => null);
    return {
      ok: true,
      latencyMs,
      models: parseDiscoveredModels(json),
    };
  } catch (err) {
    const latencyMs = Math.max(1, Date.now() - startedAt);
    const isAbort = err instanceof Error && err.name === 'AbortError';
    const rawMsg = isAbort
      ? `Timed out after ${timeoutMs}ms (node may be asleep)`
      : err instanceof Error
        ? err.message
        : String(err);
    return {
      ok: false,
      latencyMs,
      models: [],
      error: scrubSecret(rawMsg, apiKey),
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fast health-ping against a local/Tailscale OpenAI-compatible server (`GET <baseUrl>/models`).
 * Returns true on any 2xx reply within timeoutMs; never throws.
 */
export async function probeLocalNodeHealth(
  baseUrl: string,
  timeoutMs = 800,
  fetchFn: typeof fetch = fetch,
  apiKey?: string,
  localOnly = false
): Promise<boolean> {
  const res = await pingCustomNode(baseUrl, { timeoutMs, fetchFn, apiKey, localOnly });
  return res.ok;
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
 * - Unavailable routes and incompatible vision overrides use the default engine
 *   unless local-only mode requires the assigned route to succeed.
 */
export async function resolveTaskSettings(
  baseSettings: ExtensionSettings,
  slot: AiTaskSlot | undefined,
  options: {
    checkNodeHealth?: (baseUrl: string) => Promise<boolean>;
    fetchFn?: typeof fetch;
  } = {}
): Promise<ResolvedTaskRoute> {
  const unavailable = (reason: string): ResolvedTaskRoute => {
    if (baseSettings.aiLocalOnly) throw new Error('Local-only AI blocked this task. ' + reason);
    return { settings: baseSettings, routeLabel: 'default', fellBack: true, fallbackReason: reason };
  };
  if (!slot) {
    requireLocalProvider(baseSettings);
    return { settings: baseSettings, routeLabel: 'default', fellBack: false };
  }
  const routing = baseSettings.aiRouting;
  const override = routing?.routes?.[slot];
  if (!override) {
    requireLocalProvider(baseSettings);
    return { settings: baseSettings, routeLabel: 'default', fellBack: false };
  }

  const slotMeta = AI_TASK_SLOTS.find((s) => s.slot === slot);
  const requiresVision = Boolean(slotMeta?.requiresVision);

  // 1. Named Custom / Local Node route (Ollama, LM Studio, Tailscale GPU)
  if (override.nodeId) {
    const node = (routing?.customNodes ?? []).find((n) => n.id === override.nodeId && n.enabled !== false);
    if (!node) {
      return unavailable(`Custom node "${override.nodeId}" is disabled or missing`);
    }
    if (requiresVision && !isVisionCapableModel('custom', node.model, node)) {
      return unavailable(`Node "${node.name}" does not support Vision`);
    }
    if (baseSettings.aiLocalOnly) requireLoopback(node.baseUrl);
    const probe = options.checkNodeHealth
      ? options.checkNodeHealth
      : (url: string) => probeLocalNodeHealth(url, 800, options.fetchFn ?? fetch, node.apiKey, baseSettings.aiLocalOnly);
    const healthy = await probe(node.baseUrl).catch(() => false);
    if (!healthy) {
      if (baseSettings.aiLocalOnly) throw new Error('Local AI node unavailable. Start the node and retry.');
      return unavailable(`Local node "${node.name}" is unreachable — fell back to ${baseSettings.apiProvider}`);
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
    return unavailable(`${provider}:${model || 'default'} is text-only and cannot handle Vision OCR`);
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

  requireLocalProvider(nextSettings);
  return {
    settings: nextSettings,
    routeLabel: `${provider}:${nextSettings.apiModel || 'auto'}`,
    fellBack: false,
  };
}
