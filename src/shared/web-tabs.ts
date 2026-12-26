import type { SubscriptionProvider } from './types';

export const WEB_APPS = {
  gemini: { name: 'Gemini', url: 'https://gemini.google.com/app' },
  chatgpt: { name: 'ChatGPT', url: 'https://chatgpt.com/' },
  claude: { name: 'Claude', url: 'https://claude.ai/new' },
} satisfies Record<SubscriptionProvider, { name: string; url: string }>;

export const WEB_TAB_ACCESS = {
  permissions: ['scripting'],
  origins: Object.values(WEB_APPS).map(app => new URL(app.url).origin + '/*'),
} satisfies chrome.permissions.Permissions;

export const WEB_TASK_LIFETIME = 15 * 60 * 1000;

export function webAppForOrigin(origin: string): SubscriptionProvider | undefined {
  return (Object.keys(WEB_APPS) as SubscriptionProvider[]).find(id => new URL(WEB_APPS[id].url).origin === origin);
}
