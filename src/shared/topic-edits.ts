import { addTopicList, addUniqueTopic, evaluateChapterRelevance, removeTopic, toggleChapterCare, toggleChapterIgnore } from './interests';
import type { Chapter, TopicSnapshot } from './types';

export type ChapterAction = 'ignored' | 'unignored' | 'cared' | 'cleared';
export type TopicEdit = ({ list: 'topicsCare' | 'topicsIgnore' } & ({ add: string } | { remove: string }))
  | { quickIgnore: string }
  | { chapter: Chapter; action: ChapterAction; matchedTopic?: string };
export type ReadTopics = () => Promise<Omit<TopicSnapshot, 'topicsAllow'> & { topicsAllow?: string[] }>;
export type SaveTopics = (patch: Partial<TopicSnapshot>, expected: TopicSnapshot) => Promise<void | 'conflict'>;

// Retry only explicit no-write conflicts. Recompute the user's operation from
// fresh lists each time. Transport or storage failures may not be replayable.
export async function applyTopicEdit(edit: TopicEdit, read: ReadTopics, save: SaveTopics) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const { topicsCare, topicsIgnore, topicsAllow = [] } = await read();
    const current = { topicsCare, topicsIgnore, topicsAllow };
    let patch: Partial<TopicSnapshot> | undefined;
    let label: string | undefined;
    if ('chapter' in edit) {
      const skip = edit.action === 'ignored' || edit.action === 'unignored';
      const result = (skip ? toggleChapterIgnore : toggleChapterCare)(edit.chapter, current);
      if (result.action !== edit.action ||
          ('matchedTopic' in edit && edit.matchedTopic !== evaluateChapterRelevance(edit.chapter, current).matchedTopic)) {
        throw new Error('Chapter topics changed. Check the latest selection and try again.');
      }
      label = result.topic;
      patch = { topicsCare: result.topicsCare, topicsIgnore: result.topicsIgnore, topicsAllow: result.topicsAllow };
    } else if ('quickIgnore' in edit) {
      patch = {
        topicsIgnore: addUniqueTopic(topicsIgnore, edit.quickIgnore),
        topicsCare: removeTopic(topicsCare, edit.quickIgnore),
      };
    } else {
      patch = 'add' in edit ? addTopicList(current, edit.list, edit.add)
        : { [edit.list]: removeTopic(current[edit.list], edit.remove) };
    }
    if (!patch || await save(patch, current) !== 'conflict') return label;
  }
  throw new Error('Topics changed repeatedly. Check the latest selection and try again.');
}
