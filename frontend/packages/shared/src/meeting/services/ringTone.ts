/**
 * A MEETING'S RING, HEARD: the tone a ringing meeting plays in the chat app and the widget alike.
 */
/** The gestures a browser accepts as unlocking sound: a touch ends as `touchend` and `click` on a phone, never `pointerdown`. */
export const UNLOCK_GESTURES = ['pointerdown', 'touchend', 'click', 'keydown'] as const;

/**
 * Two short tones every two seconds while the ring lasts. Where the browser holds sound until the person interacts with
 * the page (its autoplay rule), the ring shows at once and its tones start on a gesture: every gesture tries again, a
 * gesture the browser does not count included, until the sound runs, and then the page stops listening.
 */
export function startRingTone(): () => void {
  let ctx: AudioContext | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  const unlisten = () => { for (const g of UNLOCK_GESTURES) window.removeEventListener(g, resume); };
  function resume(): void {
    if (!ctx) return;
    if (ctx.state === 'running') { unlisten(); return; }
    void ctx.resume().then(() => { if (ctx?.state === 'running') unlisten(); }).catch(() => undefined);
  }
  try {
    const Ctor = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!Ctor) return () => undefined;
    ctx = new Ctor();
    const beep = (at: number) => {
      const osc = ctx!.createOscillator();
      const gain = ctx!.createGain();
      osc.frequency.value = 660;
      gain.gain.setValueAtTime(0.08, at);
      gain.gain.exponentialRampToValueAtTime(0.0001, at + 0.35);
      osc.connect(gain).connect(ctx!.destination);
      osc.start(at);
      osc.stop(at + 0.4);
    };
    const ring = () => { if (ctx && ctx.state === 'running') { beep(ctx.currentTime); beep(ctx.currentTime + 0.5); } };
    ring();
    timer = setInterval(ring, 2000);
    if (ctx.state !== 'running') {
      for (const g of UNLOCK_GESTURES) window.addEventListener(g, resume);
    }
  } catch { /* a ring without sound still shows */ }
  return () => {
    unlisten();
    if (timer) clearInterval(timer);
    void ctx?.close().catch(() => undefined);
  };
}
