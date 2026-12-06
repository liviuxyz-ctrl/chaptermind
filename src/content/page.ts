// Page lookups shared by the isolated-world modules.

export function getWatchVideoId(): string | null {
  try {
    const url = new URL(window.location.href);
    if (url.pathname === '/watch') return url.searchParams.get('v');
    const shorts = url.pathname.match(/^\/shorts\/([A-Za-z0-9_-]{6,})/);
    if (shorts?.[1]) return shorts[1];
  } catch {
    // ignore
  }
  return null;
}

export function getVideoElement(): HTMLVideoElement | null {
  return document.querySelector('video.html5-main-video') ?? document.querySelector('video');
}
