import fixture from '../../docs/specs/discovery/radar.json';
import { rankRadar, type RadarPick } from '../shared/radar';
import { DEFAULT_SPACES } from '../shared/spaces';
import type { KnowledgeEntry } from '../shared/types';

// The real Space ID only keys local feedback. Ranking always uses the fictional profile.
const dismissedBySpace = new Map<string, RadarPick[]>();
const date = new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeZone: 'UTC' });

export function renderRadarDemo(spaceId: string) {
  const candidates = fixture.rows.map(([videoId, publishedAt, title, description]) => ({
    videoId: videoId ?? '', publishedAt: publishedAt ?? null, title: title ?? '', description: description ?? '',
  }));
  const entries: KnowledgeEntry[] = fixture.library.map(({ entity, ...row }) => ({
    ...row,
    entities: [{ name: entity, type: 'model', note: '', timestampSec: 0 }],
    url: '', channelName: '', channelUrl: '', durationSec: 0, savedAt: 0, updatedAt: 0,
    aiProviderUsed: '', tldr: '', chapters: [], aiSponsors: [], sponsorBlockCount: 0,
    sponsorTimeStrippedSec: 0, keyTakeaways: [], tags: [], cleanedTranscript: [],
  }));
  function describe(pick: RadarPick): HTMLElement {
    const block = document.createElement('div');
    const title = document.createElement('strong');
    title.textContent = pick.title;
    const detail = document.createElement('p');
    const day = pick.publishedAt ? date.format(new Date(pick.publishedAt)) : 'Date unknown';
    const description = candidates.find((candidate) => candidate.videoId === pick.videoId)?.description;
    const reason = pick.reason.replace('your Library', 'the sample Library').replace('your topics', 'demo topics');
    detail.textContent = `${day} · ${description ? `Topic in description · “${description}”` : reason}`;
    if (pick.mayUpdate) {
      const hint = document.createElement('span');
      hint.textContent = 'Unverified';
      title.append(hint);
    }
    block.append(title, detail);
    return block;
  }

  const dismissed = dismissedBySpace.get(spaceId) ?? [];
  dismissedBySpace.set(spaceId, dismissed);
  const hidden = new Set(dismissed.map((item) => item.videoId));
  const { shortlist, newestFirst, nextEligible, exclusions } = rankRadar({
    spaceId: fixture.spaceId,
    spaces: fixture.library.map(({ spaceId }) => ({ ...DEFAULT_SPACES[0]!, id: spaceId })),
    now: Date.parse(fixture.now),
    topicsCare: fixture.care,
    topicsIgnore: fixture.ignore,
    entries,
    candidates: candidates.filter((item) => !hidden.has(item.videoId)),
  });

  document.getElementById('radar-profile')!.textContent =
    `Offline demo · ${fixture.rows.length} sample records · Topics include ${fixture.care.join(', ')}`;
  const last = dismissed.at(-1);
  const count = shortlist.length;
  document.getElementById('radar-status')!.textContent = [
    count ? `Showing ${count} of ${count + exclusions.belowCut} eligible videos` : 'No eligible videos left',
    last && `Dismissed “${last.title}” (${hidden.size} total)`,
  ].filter(Boolean).join(' · ');
  const undo = document.querySelector<HTMLButtonElement>('#radar-undo')!;
  undo.disabled = !last;
  undo.onclick = () => {
    const restored = dismissed.pop();
    if (!restored) return;
    renderRadarDemo(spaceId);
    document.querySelector<HTMLButtonElement>(`#view-radar [data-radar-id="${CSS.escape(restored.videoId)}"]`)?.focus();
  };

  function showOrder(id: string, picks: RadarPick[]) {
    const list = document.getElementById(id)!;
    list.replaceChildren(...picks.map((pick) => {
      const row = document.createElement('li');
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'btn btn-sm';
      button.dataset.radarId = pick.videoId;
      button.textContent = 'Dismiss';
      button.setAttribute('aria-label', `Dismiss ${pick.title}`);
      button.onclick = () => {
        dismissed.push(pick);
        renderRadarDemo(spaceId);
        undo.focus();
      };
      row.append(describe(pick), button);
      return row;
    }));
  }
  showOrder('radar-picks', shortlist);
  showOrder('radar-newest', newestFirst);
  const next = document.getElementById('radar-next')!;
  next.textContent = nextEligible ? 'Next on Radar' : 'No further picks';
  if (nextEligible) next.append(describe(nextEligible));
  const { ignored, noSignal, duplicate, invalid, belowCut } = exclusions;
  document.getElementById('radar-counts')!.textContent =
    `Other records · ${belowCut} below cut · ${ignored} muted · ${noSignal} without a match · ${duplicate} duplicate · ${invalid} invalid`;
}
