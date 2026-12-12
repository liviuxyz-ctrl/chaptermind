import { addTopicList, addUniqueTopic, removeTopic } from '../shared/interests';
import type { ExtensionSettings } from '../shared/types';

type Topics = Pick<ExtensionSettings, 'topicsCare' | 'topicsIgnore'>;
type Edit = ({ list: keyof Topics } & ({ add: string } | { remove: string })) | { quickIgnore: string };

// Side panels share an extension origin, but each has its own stale render state.
// Hold the lock from the fresh settings read until the worker confirms the save.
export function createTopicEditor(read: () => Promise<Topics>, save: (patch: Partial<Topics>) => Promise<void>) {
  return (edit: Edit) => navigator.locks.request('cm.sidepanel.topic-edits.v1', async () => {
    const current = await read();
    if ('quickIgnore' in edit) {
      // The Now editor accepts a single phrase, including literal commas.
      return save({
        topicsIgnore: addUniqueTopic(current.topicsIgnore, edit.quickIgnore),
        topicsCare: removeTopic(current.topicsCare, edit.quickIgnore),
      });
    }
    const patch = 'add' in edit
      ? addTopicList(current, edit.list, edit.add)
      : { [edit.list]: removeTopic(current[edit.list], edit.remove) };
    if (patch) await save(patch);
  });
}
