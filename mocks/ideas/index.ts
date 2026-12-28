/**
 * UI ideas that are not in the product. Each one edits the rendered panel, only in the mock tool.
 * To add one: write a file next to this, then list it here. The gallery picks it up by itself.
 */
import { analysisCost } from './analysis-cost';

export interface Idea {
  id: string;
  title: string;
  variants: Array<{ id: string; title: string; note: string; mount: () => void }>;
}

export const ideas: Idea[] = [analysisCost];
