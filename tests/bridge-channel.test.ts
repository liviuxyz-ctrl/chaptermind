import { describe, expect, it, vi } from 'vitest';
import {
  IsolatedBridgeEndpoint,
  MAX_PENDING_MESSAGES,
  MainBridgeEndpoint,
  buildHandshakeOffer,
  type PortLike,
} from '../src/content/bridge-channel';
import { HANDSHAKE_ACK_TYPE, isHandshakeAck, isHandshakeOffer } from '../src/shared/bridge-validate';

class FakePort implements PortLike {
  sent: unknown[] = [];
  closed = false;
  postMessage(message: unknown) {
    if (this.closed) throw new Error('closed port');
    this.sent.push(message);
  }
  close() {
    this.closed = true;
  }
}

const ack = { source: 'chaptermind-main', type: HANDSHAKE_ACK_TYPE, v: 1 };
const videoData = {
  source: 'chaptermind-main',
  type: 'CHAPTERMIND_VIDEO_DATA',
  payload: { meta: null, youtubeChapters: [], heatmapPeaks: [] },
};

describe('S-2 handshake messages', () => {
  it('offer and ack shapes are recognised; near-misses are not', () => {
    expect(isHandshakeOffer(buildHandshakeOffer())).toBe(true);
    expect(isHandshakeOffer({ ...buildHandshakeOffer(), v: 2 })).toBe(false);
    expect(isHandshakeOffer({ ...buildHandshakeOffer(), source: 'chaptermind-main' })).toBe(false);
    expect(isHandshakeOffer(null)).toBe(false);
    expect(isHandshakeAck(ack)).toBe(true);
    expect(isHandshakeAck({ ...ack, source: 'chaptermind-isolated' })).toBe(false);
  });
});

describe('S-2 isolated endpoint', () => {
  it('queues requests until the ACK, then flushes them in order with the source tag', () => {
    const port = new FakePort();
    const ep = new IsolatedBridgeEndpoint(port, () => {});
    ep.send({ type: 'CHAPTERMIND_REQUEST_VIDEO_DATA' });
    ep.send({ type: 'CHAPTERMIND_SEEK_TO', seconds: 12 });
    expect(port.sent).toEqual([]);
    expect(ep.state).toBe('pending');

    ep.handlePortMessage(ack);
    expect(ep.state).toBe('open');
    expect(port.sent).toEqual([
      { source: 'chaptermind-isolated', type: 'CHAPTERMIND_REQUEST_VIDEO_DATA' },
      { source: 'chaptermind-isolated', type: 'CHAPTERMIND_SEEK_TO', seconds: 12 },
    ]);

    ep.send({ type: 'CHAPTERMIND_FETCH_TRANSCRIPT', videoId: 'dQw4w9WgXcQ', forceRefresh: false });
    expect(port.sent).toHaveLength(3);
  });

  it('accepts no data before the ACK', () => {
    const onMessage = vi.fn();
    const ep = new IsolatedBridgeEndpoint(new FakePort(), onMessage);
    expect(ep.handlePortMessage(videoData)).toBeNull();
    expect(onMessage).not.toHaveBeenCalled();
    expect(ep.state).toBe('pending');
  });

  it('after the ACK, delivers only messages that pass bridge-validate', () => {
    const onMessage = vi.fn();
    const ep = new IsolatedBridgeEndpoint(new FakePort(), onMessage);
    ep.handlePortMessage(ack);
    expect(ep.handlePortMessage(videoData)?.type).toBe('CHAPTERMIND_VIDEO_DATA');
    expect(ep.handlePortMessage({ ...videoData, source: 'evil' })).toBeNull();
    expect(
      ep.handlePortMessage({
        source: 'chaptermind-main',
        type: 'CHAPTERMIND_TRANSCRIPT_RESULT',
        payload: { videoId: 'bad id!', cues: [] },
      })
    ).toBeNull();
    expect(onMessage).toHaveBeenCalledTimes(1);
  });

  it('caps the pre-ACK queue, dropping the oldest', () => {
    const port = new FakePort();
    const ep = new IsolatedBridgeEndpoint(port, () => {});
    for (let i = 0; i < MAX_PENDING_MESSAGES + 5; i++) ep.send({ type: 'CHAPTERMIND_SEEK_TO', seconds: i });
    ep.handlePortMessage(ack);
    expect(port.sent).toHaveLength(MAX_PENDING_MESSAGES);
    expect(port.sent[0]).toMatchObject({ seconds: 5 });
  });

  it('fail() closes the port, drops the queue and ignores a late ACK', () => {
    const port = new FakePort();
    const onMessage = vi.fn();
    const ep = new IsolatedBridgeEndpoint(port, onMessage);
    ep.send({ type: 'CHAPTERMIND_REQUEST_VIDEO_DATA' });
    ep.fail();
    expect(ep.state).toBe('failed');
    expect(port.closed).toBe(true);
    ep.handlePortMessage(ack);
    ep.handlePortMessage(videoData);
    ep.send({ type: 'CHAPTERMIND_REQUEST_VIDEO_DATA' });
    expect(ep.state).toBe('failed');
    expect(port.sent).toEqual([]);
    expect(onMessage).not.toHaveBeenCalled();
  });

  it('timeOut() keeps the port: a late ACK still opens it and flushes the requests made meanwhile', () => {
    const port = new FakePort();
    const onMessage = vi.fn();
    const ep = new IsolatedBridgeEndpoint(port, onMessage);
    ep.send({ type: 'CHAPTERMIND_REQUEST_VIDEO_DATA' });
    expect(ep.timeOut()).toBe(true);
    expect(ep.state).toBe('timed-out');
    expect(ep.timeOut()).toBe(false);
    expect(port.closed).toBe(false);
    // Data before the ACK is still refused.
    ep.handlePortMessage(videoData);
    expect(onMessage).not.toHaveBeenCalled();
    // The panel refreshes: the transcript is asked again and the endpoint waits once more.
    ep.send({ type: 'CHAPTERMIND_SEEK_TO', seconds: 3 });
    expect(ep.retry()).toBe(true);
    expect(ep.state).toBe('pending');
    expect(ep.retry()).toBe(false);
    ep.handlePortMessage(ack);
    expect(ep.state).toBe('open');
    expect(port.sent).toEqual([
      expect.objectContaining({ type: 'CHAPTERMIND_REQUEST_VIDEO_DATA' }),
      expect.objectContaining({ type: 'CHAPTERMIND_SEEK_TO', seconds: 3 }),
    ]);
  });

  it('a late ACK while timed out (before any retry) also opens the channel', () => {
    const port = new FakePort();
    const ep = new IsolatedBridgeEndpoint(port, () => {});
    ep.timeOut();
    ep.handlePortMessage(ack);
    expect(ep.state).toBe('open');
  });

    it('fail() after the channel is open does nothing', () => {
    const port = new FakePort();
    const ep = new IsolatedBridgeEndpoint(port, () => {});
    ep.handlePortMessage(ack);
    ep.fail();
    expect(ep.state).toBe('open');
    expect(port.closed).toBe(false);
  });
});

describe('S-2 MAIN endpoint', () => {
  it('claims the first valid offer and ACKs on that port', () => {
    const ep = new MainBridgeEndpoint();
    const port = new FakePort();
    expect(ep.offer(buildHandshakeOffer(), [port])).toBe('claimed');
    expect(ep.state).toBe('claimed');
    expect(port.sent).toEqual([ack]);
  });

  it('ignores non-handshake data and offers without exactly one port', () => {
    const ep = new MainBridgeEndpoint();
    expect(ep.offer({ source: 'chaptermind-isolated', type: 'CHAPTERMIND_SEEK_TO', seconds: 1 }, [new FakePort()])).toBe(
      'ignored'
    );
    expect(ep.offer(buildHandshakeOffer(), [])).toBe('ignored');
    expect(ep.offer(buildHandshakeOffer(), [new FakePort(), new FakePort()])).toBe('ignored');
    expect(ep.state).toBe('waiting');
  });

  it('refuses a second offer and closes its port (first claim wins)', () => {
    const ep = new MainBridgeEndpoint();
    const first = new FakePort();
    const second = new FakePort();
    ep.offer(buildHandshakeOffer(), [first]);
    expect(ep.offer(buildHandshakeOffer(), [second])).toBe('already-claimed');
    expect(second.closed).toBe(true);
    expect(second.sent).toEqual([]);
    ep.send({ source: 'chaptermind-main', type: 'CHAPTERMIND_VIDEO_DATA', payload: {} });
    expect(first.sent).toHaveLength(2);
  });

  it('drops outgoing messages and incoming requests before the handshake', () => {
    const ep = new MainBridgeEndpoint();
    expect(ep.send({ source: 'chaptermind-main', type: 'CHAPTERMIND_VIDEO_DATA', payload: {} })).toBe(false);
    expect(ep.handlePortMessage({ source: 'chaptermind-isolated', type: 'CHAPTERMIND_REQUEST_VIDEO_DATA' })).toBeNull();
  });

  it('validates every request on the claimed port', () => {
    const ep = new MainBridgeEndpoint();
    ep.offer(buildHandshakeOffer(), [new FakePort()]);
    expect(ep.handlePortMessage({ source: 'chaptermind-isolated', type: 'CHAPTERMIND_SEEK_TO', seconds: 30 })).toEqual({
      type: 'CHAPTERMIND_SEEK_TO',
      seconds: 30,
    });
    expect(ep.handlePortMessage({ source: 'chaptermind-isolated', type: 'CHAPTERMIND_SEEK_TO', seconds: -1 })).toBeNull();
    expect(
      ep.handlePortMessage({ source: 'chaptermind-isolated', type: 'CHAPTERMIND_FETCH_TRANSCRIPT', videoId: '../x' })
    ).toBeNull();
  });

  it('end to end over fake ports: request -> response reaches the isolated handler', () => {
    // Wire two endpoints back to back the way a MessageChannel would.
    const toMain: unknown[] = [];
    const toIsolated: unknown[] = [];
    const isolatedPort: PortLike = { postMessage: (m) => toMain.push(m) };
    const mainPort: PortLike = { postMessage: (m) => toIsolated.push(m) };
    const received = vi.fn();
    const iso = new IsolatedBridgeEndpoint(isolatedPort, received);
    const main = new MainBridgeEndpoint();

    iso.send({ type: 'CHAPTERMIND_REQUEST_VIDEO_DATA' });
    main.offer(buildHandshakeOffer(), [mainPort]);
    iso.handlePortMessage(toIsolated.shift());
    expect(iso.state).toBe('open');

    const req = main.handlePortMessage(toMain.shift());
    expect(req).toEqual({ type: 'CHAPTERMIND_REQUEST_VIDEO_DATA' });
    main.send({
      source: 'chaptermind-main',
      type: 'CHAPTERMIND_VIDEO_DATA',
      payload: { meta: null, youtubeChapters: [], heatmapPeaks: [] },
    });
    iso.handlePortMessage(toIsolated.shift());
    expect(received).toHaveBeenCalledWith({
      type: 'CHAPTERMIND_VIDEO_DATA',
      payload: { meta: null, youtubeChapters: [], heatmapPeaks: [] },
    });
  });
});
