/**
 * Lightweight Web Audio API voice clarity processor for sped-up YouTube speech.
 *
 * Uses a zero-latency native C++ filter chain:
 *   source -> highpass (90 Hz) -> low-mid de-mud (260 Hz) -> vocal presence (3 kHz)
 *          -> treble de-harsh (9.5 kHz) -> dynamics compressor -> wetGain -> destination
 *   source -> dryGain -> destination
 *
 * Never attaches an AudioContext until the user actually enables Crisp Voice,
 * so DRM videos or users who keep it off are completely untouched.
 */

interface VoiceChain {
  ctx: AudioContext;
  source: MediaElementAudioSourceNode;
  analyser: AnalyserNode;
  rmsBuffer: Float32Array<ArrayBuffer>;
  highpass: BiquadFilterNode;
  deMud: BiquadFilterNode;
  presence: BiquadFilterNode;
  deHarsh: BiquadFilterNode;
  compressor: DynamicsCompressorNode;
  wetGain: GainNode;
  dryGain: GainNode;
}

const chains = new WeakMap<HTMLVideoElement, VoiceChain>();
/**
 * Videos whose audio graph could not be built. Never retried: callers run every ~250 ms
 * (timeupdate, Crisp Voice) and every 80 ms (Silence Boost), and each retry used to create a new
 * AudioContext that was never closed. A running AudioContext is not garbage-collected, so a video
 * whose audio another script already routes (createMediaElementSource throws InvalidStateError
 * for a second source) piled up hundreds of live audio contexts per minute.
 */
const failedVideos = new WeakSet<HTMLVideoElement>();

function ensureChain(video: HTMLVideoElement): VoiceChain | null {
  const existing = chains.get(video);
  if (existing) return existing;
  if (failedVideos.has(video)) return null;

  const AudioCtx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) return null;

  let ctx: AudioContext | null = null;
  try {
    ctx = new AudioCtx();
    const source = ctx.createMediaElementSource(video);

    // Lightweight time-domain analyser for live RMS silence detection
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    analyser.smoothingTimeConstant = 0.2;
    const rmsBuffer = new Float32Array(new ArrayBuffer(analyser.fftSize * 4));
    source.connect(analyser);

    // 1. Cut sub-bass rumble / desk hum that gets smeared by time-stretching
    const highpass = ctx.createBiquadFilter();
    highpass.type = 'highpass';
    highpass.frequency.value = 90;
    highpass.Q.value = 0.7;

    // 2. Slight cut in boxy low-mids (260 Hz) so voice sounds cleaner at > 1.3x
    const deMud = ctx.createBiquadFilter();
    deMud.type = 'peaking';
    deMud.frequency.value = 260;
    deMud.Q.value = 1.0;
    deMud.gain.value = -1.8;

    // 3. Vocal presence / consonant crispness (3 kHz)
    const presence = ctx.createBiquadFilter();
    presence.type = 'peaking';
    presence.frequency.value = 3000;
    presence.Q.value = 1.1;
    presence.gain.value = 3.2;

    // 4. Soften metallic WSOLA chirping above 9.5 kHz
    const deHarsh = ctx.createBiquadFilter();
    deHarsh.type = 'highshelf';
    deHarsh.frequency.value = 9500;
    deHarsh.gain.value = -2.8;

    // 5. Gentle broadcast dynamics compressor to even out fast syllables
    const compressor = ctx.createDynamicsCompressor();
    compressor.threshold.value = -20;
    compressor.knee.value = 18;
    compressor.ratio.value = 3.2;
    compressor.attack.value = 0.008;
    compressor.release.value = 0.14;

    const wetGain = ctx.createGain();
    wetGain.gain.value = 0;

    const dryGain = ctx.createGain();
    dryGain.gain.value = 1;

    // Wet path
    source.connect(highpass);
    highpass.connect(deMud);
    deMud.connect(presence);
    presence.connect(deHarsh);
    deHarsh.connect(compressor);
    compressor.connect(wetGain);
    wetGain.connect(ctx.destination);

    // Dry bypass path
    source.connect(dryGain);
    dryGain.connect(ctx.destination);

    const chain: VoiceChain = {
      ctx,
      source,
      analyser,
      rmsBuffer,
      highpass,
      deMud,
      presence,
      deHarsh,
      compressor,
      wetGain,
      dryGain,
    };
    chains.set(video, chain);
    return chain;
  } catch {
    failedVideos.add(video);
    try {
      void ctx?.close().catch(() => {});
    } catch {
      /* already closed */
    }
    return null;
  }
}

/**
 * Apply or bypass the Crisp Voice filter chain on the active YouTube `<video>`.
 * Scales presence + de-harsh subtly with `playbackRate` so faster speeds stay crisp.
 */
export function syncCrispVoice(
  video: HTMLVideoElement | null,
  enabled: boolean,
  playbackRate = 1
): boolean {
  if (!video) return false;

  // Don't even create an AudioContext if disabled and never attached before
  const existing = chains.get(video);
  if (!enabled && !existing) return false;

  const chain = existing ?? ensureChain(video);
  if (!chain) return false;

  if (enabled && chain.ctx.state === 'suspended') {
    void chain.ctx.resume().catch(() => {});
  }

  // Keep pitch natural when speeding up
  if (enabled) {
    try {
      const v = video as HTMLVideoElement & {
        preservesPitch?: boolean;
        webkitPreservesPitch?: boolean;
      };
      if ('preservesPitch' in v) v.preservesPitch = true;
      if ('webkitPreservesPitch' in v) v.webkitPreservesPitch = true;
    } catch {
      // ignore
    }
  }

  const now = chain.ctx.currentTime;
  const speedBoost = Math.max(0, Math.min(1, (playbackRate - 1.0) / 1.0)); // 0 at 1x -> 1 at 2x+

  // Scale EQ gently with playback speed
  chain.deMud.gain.setTargetAtTime(-1.2 - speedBoost * 1.4, now, 0.03);
  chain.presence.gain.setTargetAtTime(2.2 + speedBoost * 2.0, now, 0.03);
  chain.deHarsh.gain.setTargetAtTime(-1.5 - speedBoost * 2.5, now, 0.03);

  // Click-free crossfade between dry and wet paths
  chain.wetGain.gain.setTargetAtTime(enabled ? 1.0 : 0.0, now, 0.025);
  chain.dryGain.gain.setTargetAtTime(enabled ? 0.0 : 1.0, now, 0.025);

  return enabled;
}

/**
 * Measure live audio loudness in dBFS from the `<video>` stream via Web Audio AnalyserNode.
 * Attaches the audio graph in dry-bypass mode if not yet attached (so Crisp Voice stays off
 * unless enabled). Returns `null` if audio cannot be inspected.
 */
export function measureAudioRmsDb(video: HTMLVideoElement | null): number | null {
  if (!video) return null;
  const chain = chains.get(video) ?? ensureChain(video);
  if (!chain) return null;
  if (chain.ctx.state === 'suspended') {
    void chain.ctx.resume().catch(() => {});
  }
  chain.analyser.getFloatTimeDomainData(chain.rmsBuffer);
  let sumSq = 0;
  for (let i = 0; i < chain.rmsBuffer.length; i++) {
    const s = chain.rmsBuffer[i] ?? 0;
    sumSq += s * s;
  }
  const rms = Math.sqrt(sumSq / chain.rmsBuffer.length);
  if (rms <= 1e-6) return -100;
  return 20 * Math.log10(rms);
}
