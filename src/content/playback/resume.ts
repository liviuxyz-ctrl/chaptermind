interface ResumeOptions {
  player(): HTMLVideoElement | null;
  videoId(): string | null;
  enabled(): boolean;
  reload: boolean;
  checkpoint(id: string, seconds?: number | null): Promise<number | null | undefined>;
}

// Only a full reload can restore. Ordinary visits (including timestamp links)
// and YouTube's in-page navigation should keep the viewer's chosen position.
export function startPlaybackResume(options: ResumeOptions) {
  const initial = options.videoId();
  let stopped = false;
  let pending = options.reload && initial && options.enabled() ? initial : null;
  let target: number | undefined;
  let last: { id: string; seconds: number | null } | undefined;

  function update(save: boolean) {
    if (stopped) return;
    const id = options.videoId();
    if (id !== pending) pending = null;
    if (!options.enabled()) {
      pending = null;
      const key = last?.id ?? initial;
      if (key && last?.seconds !== null) {
        last = { id: key, seconds: null };
        void options.checkpoint(key, null).catch(() => {});
      }
      return;
    }
    const video = options.player();
    if (!id || !video || video.readyState < 1 || video.seeking ||
        !Number.isFinite(video.duration) || video.duration <= 0 ||
        document.querySelector('#movie_player.ad-showing, #movie_player.ad-interrupting, #movie_player.ytp-live')) return;

    if (pending) {
      if (target === undefined) return;
      pending = null;
      if (target > 0 && target < video.duration - 1 && !video.ended) {
        try { video.currentTime = target; } catch { /* Leave playback under player control. */ }
      }
      return;
    }
    if (!save || !Number.isFinite(video.currentTime)) return;
    const seconds = video.ended || video.currentTime >= video.duration - 1 ? null : video.currentTime;
    if (last?.id === id && last.seconds === seconds) return;
    last = { id, seconds };
    const attempt = last;
    void options.checkpoint(id, seconds).catch(() => {
      if (last === attempt) last = undefined;
    });
  }

  if (pending) {
    void options.checkpoint(pending).then(seconds => {
      if (typeof seconds !== 'number' || !Number.isFinite(seconds)) pending = null;
      else target = seconds;
      update(false);
    }).catch(() => { pending = null; });
  }

  const save = () => update(true);
  const onMedia = (event: Event) => {
    if (event.target !== options.player()) return;
    update(event.type !== 'loadedmetadata' && event.type !== 'playing');
  };
  const events = ['loadedmetadata', 'playing', 'pause', 'seeked', 'ended'];
  for (const event of events) document.addEventListener(event, onMedia, true);
  window.addEventListener('pagehide', save);
  const timer = window.setInterval(save, 5000);
  return () => {
    stopped = true;
    window.clearInterval(timer);
    window.removeEventListener('pagehide', save);
    for (const event of events) document.removeEventListener(event, onMedia, true);
  };
}
