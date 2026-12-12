import { addTopicList, addUniqueTopic, removeTopic, toggleChapterCare, toggleChapterIgnore } from '../shared/interests';
import type { Chapter, ExtensionSettings } from '../shared/types';

type Topics = Pick<ExtensionSettings, 'topicsCare' | 'topicsIgnore'>;
export type ChapterAction = 'ignored' | 'unignored' | 'cared' | 'cleared';
type Edit = ({ list: keyof Topics } & ({ add: string } | { remove: string }))
  | { quickIgnore: string }
  | { chapter: Chapter; action: ChapterAction; matchedTopic?: string };
type Profile = Topics & { topicsAllow?: string[] };

// Side panels share an extension origin, but each has its own stale render state.
// Hold the lock from the fresh settings read until the worker confirms the save.
export function createTopicEditor(read: () => Promise<Profile>, save: (patch: Partial<Profile>) => Promise<void>) {
  return async (edit: Edit) => navigator.locks.request('cm.sidepanel.topic-edits.v1', async () => {
    const current = await read();
    if ('chapter' in edit) {
      const skip = edit.action === 'ignored' || edit.action === 'unignored';
      const toggle = skip ? toggleChapterIgnore : toggleChapterCare;
      const { action, topic, topicsCare, topicsIgnore, topicsAllow } = toggle(edit.chapter, current);
      // A stale button must never invert the requested action or remove a different match.
      const removing = action === 'unignored' || action === 'cleared';
      if (action !== edit.action || (removing && edit.matchedTopic && edit.matchedTopic !== topic)) {
        throw new Error('Chapter topics changed. Check the latest selection and try again.');
      }
      await save({ topicsCare, topicsIgnore, topicsAllow });
      return topic;
    }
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
