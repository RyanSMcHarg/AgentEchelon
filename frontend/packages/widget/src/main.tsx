/**
 * The frame's entry. The host's loader (`embed/embed.ts`) frames `index.html` with its options as URL
 * parameters: `mode` (`guest`, the default, `host` or `signed-in`), `lang`, and the host theme (`theme.ts`).
 * With `popout=1` the same document is the popped-out window, whose opener is the frame.
 *
 * The frame tells its parent two things, and nothing else: that it is ready (with its localized title,
 * so the loader names the frame in the person's language), and whether the panel is open and expanded (so
 * the loader sizes the frame). Neither carries anything about the person or the conversation, so both are
 * posted to any parent origin; the loader checks they come from this frame.
 *
 * The parent can ask the frame to open, on a conversation the person is in. Only its own parent is heard.
 */
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { I18nextProvider } from 'react-i18next';
import '@ae/shared/styles/design-tokens.css';
import './widget.css';
import { assertionHosts, embedHosts, signInHosts } from './config';
import { createWidgetI18n, pickLanguage } from './i18n';
import { applyHostTheme, readHostTheme } from './theme';
import { HostAssertionInbox } from './session/hostAssertion';
import { commandListener, firstTurnHosts } from './session/firstTurn';
import { guestWarm } from './session/personApi';
import { SignInTokenInbox } from './session/signIn';
import { WidgetApp } from './components/WidgetApp';
import { PopOutApp } from './components/PopOutApp';

export const FRAME_READY = 'ae:widget-ready';
export const FRAME_OPEN = 'ae:widget-open';
export { FRAME_COMMAND } from './session/firstTurn';

const params = new URLSearchParams(window.location.search);
const requested = params.get('mode');
const mode = requested === 'host' || requested === 'signed-in' ? requested : 'guest';
const popOut = params.get('popout') === '1';
const i18n = createWidgetI18n(pickLanguage([params.get('lang'), ...(navigator.languages ?? []), navigator.language]));
applyHostTheme(document.documentElement, readHostTheme(params));
document.documentElement.lang = i18n.language;
document.title = i18n.t('widget.frameTitle');

// A visitor may start from this frame: the functions a start runs through are woken as it loads.
if (!popOut && mode === 'guest') guestWarm();

const inbox = !popOut && mode === 'host' ? new HostAssertionInbox(assertionHosts()) : undefined;
const signIn = !popOut && mode === 'signed-in' ? new SignInTokenInbox(signInHosts()) : undefined;
const toParent = (message: Record<string, unknown>) => {
  if (window.parent !== window) window.parent.postMessage(message, '*');
};

const commands = commandListener(window, firstTurnHosts(mode, { embed: embedHosts(), assertion: assertionHosts(), signIn: signInHosts() }));

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <I18nextProvider i18n={i18n}>
      {popOut
        ? <PopOutApp opener={window.opener as Window | null} />
        : <WidgetApp mode={mode} deps={{ inbox, signIn, commands, onOpenChange: (open, expanded, full) => toParent({ type: FRAME_OPEN, open, expanded, full }) }} />}
    </I18nextProvider>
  </StrictMode>,
);
if (!popOut) toParent({ type: FRAME_READY, title: i18n.t('widget.frameTitle') });
