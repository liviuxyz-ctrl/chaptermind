/** Default Claude model, and replacements for models the providers have switched off. */

export const DEFAULT_CLAUDE_MODEL = 'claude-sonnet-5-6';

const RETIRED: Record<string, string> = {
  // Anthropic
  'claude-sonnet-4-20250514': DEFAULT_CLAUDE_MODEL,
  'claude-sonnet-4-0': DEFAULT_CLAUDE_MODEL,
  // OpenRouter
  'anthropic/claude-sonnet-4': 'anthropic/claude-sonnet-5.6',
};

/** Older versions saved these as presets. Saved settings stay as they are; requests use the replacement. */
export function replaceRetiredModel(model: string): string {
  const id = model.trim();
  return Object.hasOwn(RETIRED, id) ? RETIRED[id]! : id;
}
