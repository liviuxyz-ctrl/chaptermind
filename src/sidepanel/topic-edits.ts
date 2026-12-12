import { applyTopicEdit, type ReadTopics, type SaveTopics, type TopicEdit } from '../shared/topic-edits';
export type { ChapterAction } from '../shared/topic-edits';

// Order side panel actions locally. The worker also guards the commit against
// concurrent edits from the watch page, which has a different lock manager.
export function createTopicEditor(read: ReadTopics, save: SaveTopics) {
  return async (edit: TopicEdit) => navigator.locks.request('cm.sidepanel.topic-edits.v1', () =>
    applyTopicEdit(edit, read, save));
}
