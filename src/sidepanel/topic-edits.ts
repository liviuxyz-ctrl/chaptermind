import { addTopicList, removeTopic } from '../shared/interests';
import type { ExtensionSettings } from '../shared/types';

type Topics = Pick<ExtensionSettings, 'topicsCare' | 'topicsIgnore'>;
type Edit = { list: keyof Topics } & ({ add: string } | { remove: string });

// Each save refreshes the panel's settings. Read them only once the preceding
// addition or chip removal has settled, even if it failed.
export function createTopicEditor(read: () => Topics, save: (patch: Partial<Topics>) => Promise<void>) {
  let pending = Promise.resolve();
  return (edit: Edit) => {
    const result = pending.then(async () => {
      const current = read();
      const patch = 'add' in edit
        ? addTopicList(current, edit.list, edit.add)
        : { [edit.list]: removeTopic(current[edit.list], edit.remove) };
      if (patch) await save(patch);
    });
    pending = result.catch(() => {});
    return result;
  };
}
