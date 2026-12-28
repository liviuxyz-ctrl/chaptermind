/**
 * UI ideas that are not in the product. Each one edits the rendered panel, only in the mock tool.
 * To add one: write a file next to this, then list it here. The gallery picks it up by itself.
 * Once an idea is built, remove it: the panel itself then shows the real thing.
 */
export interface Idea {
  id: string;
  title: string;
  variants: Array<{ id: string; title: string; note: string; mount: () => void }>;
}

export const ideas: Idea[] = [];
