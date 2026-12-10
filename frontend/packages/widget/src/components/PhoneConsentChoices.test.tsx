/**
 * THE CONSENT A VISITOR MAY GIVE BESIDE THEIR NUMBER, as the deployment declares it (`VITE_WIDGET_PHONE_CONSENT`).
 *
 *  - Nothing is offered until a number is typed, and nothing is offered where the deployment declares no consent.
 *  - Each channel is its own box, unticked; the words and links are the deployment's, in the visitor's language.
 *  - A registration carries the channels ticked and the version, never the words; nothing ticked carries nothing.
 *  - DENY: a declaration on another channel, unworded, unversioned or linking off https offers nothing.
 */
import { describe, it, expect } from 'vitest';
import { useState } from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import i18next from 'i18next';
import { I18nextProvider, initReactI18next } from 'react-i18next';
import { declaredCopy, phoneConsent, type PhoneConsentDeclaration } from '../config';
import { PhoneConsentChoices, consentOf, type ConsentTicks } from './PhoneConsentChoices';

const DECLARED = JSON.stringify({
  version: 'site-2026-12',
  channels: [
    { route: 'sms', text: { en: 'Text me about this conversation. Reply STOP to opt out.', fr: 'Envoyez-moi des SMS.' }, links: [{ href: 'https://www.example.com/privacy', label: { en: 'Privacy Policy' } }] },
    { route: 'call', text: { en: 'Call me about this conversation.' } },
  ],
});

function Harness({ declaration, phone, onTicks }: { declaration: PhoneConsentDeclaration | null; phone: string; onTicks?: (t: ConsentTicks) => void }) {
  const [ticks, setTicks] = useState<ConsentTicks>({});
  return <PhoneConsentChoices declaration={declaration} phone={phone} ticks={ticks} onChange={(t) => { setTicks(t); onTicks?.(t); }} />;
}

function show(declaration: PhoneConsentDeclaration | null, phone: string, lng = 'en') {
  const i18n = i18next.createInstance();
  const copy = declaredCopy([], [], declaration);
  void i18n.use(initReactI18next).init({
    resources: Object.fromEntries(Object.entries(copy).map(([l, flat]) => [l, { translation: nest(flat) }])),
    lng, fallbackLng: 'en', interpolation: { escapeValue: false }, initAsync: false,
  });
  const seen: ConsentTicks[] = [];
  render(<I18nextProvider i18n={i18n}><Harness declaration={declaration} phone={phone} onTicks={(t) => seen.push(t)} /></I18nextProvider>);
  return seen;
}

/** Dotted keys as the nested resources i18next reads. */
function nest(flat: Record<string, string>): Record<string, unknown> {
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(flat)) {
    const parts = k.split('.');
    let at = out;
    for (const p of parts.slice(0, -1)) at = (at[p] ??= {});
    at[parts[parts.length - 1]] = v;
  }
  return out;
}

describe('the consent beside the number', () => {
  it('offers nothing until a number is typed, or where the deployment declares none', () => {
    const { container: a } = render(<PhoneConsentChoices declaration={phoneConsent(DECLARED)} phone="" ticks={{}} onChange={() => {}} />);
    expect(a.querySelector('input[type=checkbox]')).toBeNull();
    const { container: b } = render(<PhoneConsentChoices declaration={phoneConsent('')} phone="+1 206 555 0100" ticks={{}} onChange={() => {}} />);
    expect(b.querySelector('input[type=checkbox]')).toBeNull();
  });

  it('one unticked box per channel, in the deployment\'s words and the visitor\'s language, with its links', () => {
    show(phoneConsent(DECLARED), '+1 206 555 0100');
    const boxes = screen.getAllByRole('checkbox');
    expect(boxes).toHaveLength(2);
    expect(boxes.every((b) => !(b as HTMLInputElement).checked)).toBe(true);
    expect(screen.getByLabelText(/Text me about this conversation/)).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Privacy Policy' }).getAttribute('href')).toBe('https://www.example.com/privacy');
  });

  it('in a second language where the deployment words it', () => {
    show(phoneConsent(DECLARED), '+33 1 23 45 67 89', 'fr');
    expect(screen.getByLabelText('Envoyez-moi des SMS.')).toBeTruthy();
  });

  it('a registration carries the channels ticked and the version, never the words; nothing ticked carries nothing', () => {
    const declaration = phoneConsent(DECLARED);
    const seen = show(declaration, '+1 206 555 0100');
    fireEvent.click(screen.getByLabelText(/Call me/));
    expect(consentOf(declaration, '+1 206 555 0100', seen[seen.length - 1])).toEqual({ routes: ['call'], version: 'site-2026-12' });
    expect(consentOf(declaration, '+1 206 555 0100', {})).toBeUndefined();
    expect(consentOf(declaration, '', { sms: true })).toBeUndefined();
  });

  it('DENY: a declaration on another channel, unworded, unversioned or linking off https offers nothing', () => {
    const bad = [
      { version: 'v1', channels: [{ route: 'webrtc', text: { en: 'x' } }] },
      { version: 'v1', channels: [{ route: 'sms', text: {} }] },
      { channels: [{ route: 'sms', text: { en: 'x' } }] },
      { version: 'v1', channels: [{ route: 'sms', text: { en: 'x' }, links: [{ href: 'http://example.com', label: { en: 'x' } }] }] },
      { version: 'v1', channels: [{ route: 'sms', text: { en: 'x' } }, { route: 'sms', text: { en: 'y' } }] },
    ];
    for (const b of bad) expect(phoneConsent(JSON.stringify(b))).toBeNull();
  });
});
