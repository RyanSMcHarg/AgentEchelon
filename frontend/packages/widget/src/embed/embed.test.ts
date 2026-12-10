/**
 * The host-page loader: a titled frame, sized by the frame's own messages only, and a host assertion
 * posted only to the widget's origin.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { mount } from './embed';

const WIDGET = 'https://widget.example.com';

afterEach(() => {
  document.body.innerHTML = '';
});

function frameOf(): HTMLIFrameElement {
  return document.querySelector('iframe')!;
}

function fromFrame(data: unknown, origin = WIDGET, source: unknown = frameOf().contentWindow) {
  window.dispatchEvent(new MessageEvent('message', { data, origin, source: source as MessageEventSource }));
}

describe('the loader', () => {
  it('frames the widget with its options, a title, and a sandbox', () => {
    mount({ src: `${WIDGET}/index.html`, mode: 'host', lang: 'pt-BR', theme: 'dark', accent: '#0f766e', title: 'Assistant' });
    const frame = frameOf();
    const url = new URL(frame.src);
    expect(url.origin).toBe(WIDGET);
    expect(Object.fromEntries(url.searchParams)).toEqual({ mode: 'host', lang: 'pt-BR', theme: 'dark', accent: '#0f766e' });
    expect(frame.title).toBe('Assistant');
    expect(frame.getAttribute('sandbox')).toContain('allow-scripts');
    // A MEETING'S MEDIA FEATURES are delegated to the widget's origin alone, never to another the frame might navigate to.
    const allow = frame.getAttribute('allow')!.split(';').map((d) => d.trim());
    expect(allow).toEqual(['camera', 'microphone', 'display-capture', 'fullscreen', 'autoplay'].map((f) => `${f} ${WIDGET}`));
    expect(frame.hasAttribute('allowfullscreen')).toBe(true);
    // The frame element takes the frame's scheme, so the browser paints no opaque backdrop around the launcher.
    expect(frame.style.colorScheme).toBe('dark');
  });

  it("follows the person's color scheme when the host names no theme, so the frame stays transparent", () => {
    mount({ src: `${WIDGET}/index.html`, mode: 'guest' });
    expect(frameOf().style.colorScheme).toBe('light dark');
  });

  it('tells the frame when the host page is a phone, which the closed frame cannot see', () => {
    const original = window.matchMedia;
    window.matchMedia = ((q: string) => ({ matches: q === '(max-width: 768px)' })) as unknown as typeof window.matchMedia;
    try {
      mount({ src: `${WIDGET}/index.html`, mode: 'guest' });
      expect(new URL(frameOf().src).searchParams.get('phone')).toBe('1');
    } finally {
      window.matchMedia = original;
    }
  });

  it('full screen is the whole viewport, and closing returns it to the launcher', () => {
    mount({ src: `${WIDGET}/index.html` });
    fromFrame({ type: 'ae:widget-ready' });
    fromFrame({ type: 'ae:widget-open', open: true, full: true });
    expect(frameOf().dataset.full).toBe('true');
    expect(frameOf().style.width).toBe('100vw');
    expect(frameOf().style.height).toBe('100vh');
    expect(frameOf().style.right).toBe('0px');
    fromFrame({ type: 'ae:widget-open', open: true, expanded: true });
    expect(frameOf().dataset.full).toBe('false');
    // Back in the corner (jsdom drops the min() sizes, so the corner is what it can see).
    expect(frameOf().style.right).toBe('8px');
    fromFrame({ type: 'ae:widget-open', open: false, full: true });
    expect(frameOf().dataset.full).toBe('false');
    expect(frameOf().style.width).toBe('68px');
  });

  it('takes the frame\'s localized title and sizes the frame from the frame\'s own messages', () => {
    mount({ src: `${WIDGET}/index.html` });
    fromFrame({ type: 'ae:widget-ready', title: 'Assistente' });
    expect(frameOf().title).toBe('Assistente');
    fromFrame({ type: 'ae:widget-open', open: true });
    expect(frameOf().dataset.open).toBe('true');
    fromFrame({ type: 'ae:widget-open', open: false });
    expect(frameOf().dataset.open).toBe('false');
    expect(frameOf().style.width).toBe('68px');
  });

  it('ignores a message from another origin, or from another window on the widget origin', () => {
    mount({ src: `${WIDGET}/index.html` });
    fromFrame({ type: 'ae:widget-open', open: true }, 'https://evil.example.com');
    expect(frameOf().dataset.open).toBeUndefined();
    fromFrame({ type: 'ae:widget-open', open: true }, WIDGET, window);
    expect(frameOf().dataset.open).toBeUndefined();
  });

  it('posts an assertion only to the widget origin, after the frame is ready', () => {
    const handle = mount({ src: `${WIDGET}/index.html`, mode: 'host' });
    const post = vi.spyOn(frameOf().contentWindow!, 'postMessage');
    handle.postAssertion('a.b.c', 'arn:aws:chime:us-east-1:111122223333:app-instance/i/channel/c1');
    expect(post).not.toHaveBeenCalled();
    fromFrame({ type: 'ae:widget-ready', title: 'Assistant' });
    expect(post).toHaveBeenCalledWith(
      { type: 'ae:host-assertion', assertion: 'a.b.c', conversationArn: 'arn:aws:chime:us-east-1:111122223333:app-instance/i/channel/c1' },
      WIDGET,
    );
  });

  it('passes the frame\'s request for a fresh assertion to the host', () => {
    const onAssertionRequest = vi.fn();
    mount({ src: `${WIDGET}/index.html`, mode: 'host', onAssertionRequest });
    fromFrame({ type: 'ae:host-assertion-request' }, 'https://evil.example.com');
    expect(onAssertionRequest).not.toHaveBeenCalled();
    fromFrame({ type: 'ae:host-assertion-request' });
    expect(onAssertionRequest).toHaveBeenCalledTimes(1);
  });
});

describe('signed-in mode and the frame\'s size', () => {
  it('frames signed-in mode, and posts the token only to the widget origin after the frame is ready', () => {
    const handle = mount({ src: `${WIDGET}/index.html`, mode: 'signed-in' });
    expect(new URL(frameOf().src).searchParams.get('mode')).toBe('signed-in');
    const post = vi.spyOn(frameOf().contentWindow!, 'postMessage');
    handle.postSignInToken('a.b.c');
    expect(post).not.toHaveBeenCalled();
    fromFrame({ type: 'ae:widget-ready', title: 'Assistant' });
    expect(post).toHaveBeenCalledWith({ type: 'ae:sign-in-token', token: 'a.b.c' }, WIDGET);
  });

  it('passes the frame\'s request for a fresh token to the host, from its own frame only', () => {
    const onSignInTokenRequest = vi.fn();
    mount({ src: `${WIDGET}/index.html`, mode: 'signed-in', onSignInTokenRequest });
    fromFrame({ type: 'ae:sign-in-token-request' }, 'https://evil.example.com');
    expect(onSignInTokenRequest).not.toHaveBeenCalled();
    fromFrame({ type: 'ae:sign-in-token-request' });
    expect(onSignInTokenRequest).toHaveBeenCalledTimes(1);
  });

  it('asks the frame to open, on a conversation when one is named', () => {
    const handle = mount({ src: `${WIDGET}/index.html` });
    fromFrame({ type: 'ae:widget-ready', title: 'Assistant' });
    const post = vi.spyOn(frameOf().contentWindow!, 'postMessage');
    handle.open('arn:channel/c1');
    expect(post).toHaveBeenCalledWith({ type: 'ae:widget-command', conversationArn: 'arn:channel/c1' }, WIDGET);
  });

  it('gives an expanded panel more room, and keeps the popups pop-out needs', () => {
    mount({ src: `${WIDGET}/index.html` });
    fromFrame({ type: 'ae:widget-open', open: true, expanded: false });
    expect(frameOf().dataset.expanded).toBe('false');
    fromFrame({ type: 'ae:widget-open', open: true, expanded: true });
    expect(frameOf().dataset.expanded).toBe('true');
    expect(frameOf().getAttribute('sandbox')).toContain('allow-popups-to-escape-sandbox');
  });
});
