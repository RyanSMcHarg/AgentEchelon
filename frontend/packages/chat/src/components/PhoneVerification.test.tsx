/**
 * THE REGISTERED NUMBER, VERIFIED BY A CODE: the person asks for a text or a call, the code is entered, and every refusal reads a localized line.
 *
 *  - Nothing is called until the person asks; the offer names the last two digits alone.
 *  - The right code says the number is verified; a wrong one keeps the code entry, with why.
 *  - A code that is gone (burned, expired) or a call that never came offers the call again.
 *  - A refusal that nothing here can fix ends the offer, with no call to ask for.
 *  - Where the deployment texts, the person chooses a text or a call, and asking again uses the way they chose.
 *  - Every step renders in a second locale from that locale's strings.
 */
import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import i18next from 'i18next';
import { I18nextProvider, initReactI18next } from 'react-i18next';
import en from '@ae/shared/locales/en.json';
import type { VerificationAnswer } from '@ae/shared';
import { PhoneVerification } from './PhoneVerification';

const marked = JSON.parse(JSON.stringify(en), (_k, v) => (typeof v === 'string' ? `[xx] ${v}` : v));
const VISIT = 'arn:aws:chime:us-east-1:111122223333:app-instance/i/channel/guest-1';
const ok: VerificationAnswer = { ok: true };
const no = (code: string): VerificationAnswer => ({ ok: false, code });

function show(over: { call?: VerificationAnswer[]; text?: VerificationAnswer[]; confirm?: VerificationAnswer[]; by?: Array<'text' | 'call'> } = {}, lng: 'en' | 'xx' = 'en') {
  const i18n = i18next.createInstance();
  void i18n.use(initReactI18next).init({ resources: { en: { translation: en }, xx: { translation: marked } }, lng, fallbackLng: 'en', interpolation: { escapeValue: false }, initAsync: false });
  const calls = [...(over.call ?? [ok, ok])];
  const texts = [...(over.text ?? [ok, ok])];
  const confirms = [...(over.confirm ?? [ok])];
  const call = vi.fn(async () => calls.shift() ?? ok);
  const text = vi.fn(async () => texts.shift() ?? ok);
  const confirm = vi.fn(async () => confirms.shift() ?? ok);
  const onDone = vi.fn();
  render(
    <I18nextProvider i18n={i18n}>
      <PhoneVerification phone={{ visit: VISIT, ending: '42', by: over.by ?? ['call'] }} idToken="id-token" onDone={onDone} call={call} text={text} confirm={confirm} />
    </I18nextProvider>,
  );
  return { call, text, confirm, onDone };
}

const enterCode = async (code: string) => {
  fireEvent.change(await screen.findByLabelText(/Enter the 6-digit code/), { target: { value: code } });
  fireEvent.click(screen.getByRole('button', { name: en.phoneVerification.confirm }));
};

describe('a registered number verified by a call', () => {
  it('calls nothing until the person asks, and names the last two digits alone', () => {
    const h = show();
    expect(screen.getByRole('status').textContent).toContain('ending in 42');
    expect(h.call).not.toHaveBeenCalled();
  });

  it('the right code says the number is verified', async () => {
    const h = show();
    fireEvent.click(screen.getByRole('button', { name: en.phoneVerification.callMe }));
    expect(h.call).toHaveBeenCalledWith('id-token', VISIT);
    await enterCode('123456');
    await screen.findByText(en.phoneVerification.verified.replace('{{ending}}', '42'));
    expect(h.confirm).toHaveBeenCalledWith('id-token', VISIT, '123456');
  });

  it('a wrong code keeps the entry and says why; fewer than six digits is never sent', async () => {
    const h = show({ confirm: [no('CODE_WRONG')] });
    fireEvent.click(screen.getByRole('button', { name: en.phoneVerification.callMe }));
    await enterCode('12345');
    await screen.findByText(en.phoneVerification.refused.CODE_INVALID);
    expect(h.confirm).not.toHaveBeenCalled();
    await enterCode('654321');
    await screen.findByText(en.phoneVerification.refused.CODE_WRONG);
    expect(screen.getByLabelText(/Enter the 6-digit code/)).toBeTruthy();
  });

  it.each(['CODE_BURNED', 'CODE_EXPIRED'] as const)('a code %s offers the call again', async (code) => {
    const h = show({ confirm: [no(code)] });
    fireEvent.click(screen.getByRole('button', { name: en.phoneVerification.callMe }));
    await enterCode('111111');
    await screen.findByText(en.phoneVerification.refused[code]);
    fireEvent.click(screen.getByRole('button', { name: en.phoneVerification.callAgain }));
    await waitFor(() => expect(h.call).toHaveBeenCalledTimes(2));
  });

  it('DENY: a refusal nothing here fixes ends the offer, with no call to ask for', async () => {
    const h = show({ call: [no('TOO_MANY_CALLS')] });
    fireEvent.click(screen.getByRole('button', { name: en.phoneVerification.callMe }));
    await screen.findByText(en.phoneVerification.refused.TOO_MANY_CALLS);
    expect(screen.queryByRole('button', { name: en.phoneVerification.callAgain })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: en.phoneVerification.close }));
    expect(h.onDone).toHaveBeenCalled();
  });

  it('an unknown refusal reads the generic line, never the code', async () => {
    show({ call: [no('SOMETHING_NEW')] });
    fireEvent.click(screen.getByRole('button', { name: en.phoneVerification.callMe }));
    await screen.findByText(en.phoneVerification.refused.unknown);
    expect(screen.getByRole('status').textContent).not.toContain('SOMETHING_NEW');
  });

  it('a call alone is offered where the deployment does not text', () => {
    show();
    expect(screen.queryByRole('button', { name: en.phoneVerification.textMe })).toBeNull();
    expect(screen.getByRole('status').textContent).toContain(en.phoneVerification.offer.replace('{{ending}}', '42'));
  });

  it('where the deployment texts, a text sends the code and asking again texts again', async () => {
    const h = show({ by: ['text', 'call'], confirm: [no('CODE_EXPIRED'), ok] });
    expect(screen.getByRole('status').textContent).toContain(en.phoneVerification.offerTextOrCall.replace('{{ending}}', '42'));
    fireEvent.click(screen.getByRole('button', { name: en.phoneVerification.textMe }));
    expect(h.text).toHaveBeenCalledWith('id-token', VISIT);
    expect(h.call).not.toHaveBeenCalled();
    fireEvent.change(await screen.findByLabelText(/from the text/), { target: { value: '111111' } });
    fireEvent.click(screen.getByRole('button', { name: en.phoneVerification.confirm }));
    await screen.findByText(en.phoneVerification.refused.CODE_EXPIRED);
    fireEvent.click(screen.getByRole('button', { name: en.phoneVerification.textAgain }));
    await waitFor(() => expect(h.text).toHaveBeenCalledTimes(2));
    expect(h.call).not.toHaveBeenCalled();
  });

  it('where the deployment texts, the person may still ask for a call', async () => {
    const h = show({ by: ['text', 'call'] });
    fireEvent.click(screen.getByRole('button', { name: en.phoneVerification.callMe }));
    expect(h.call).toHaveBeenCalledWith('id-token', VISIT);
    await enterCode('123456');
    await screen.findByText(en.phoneVerification.verified.replace('{{ending}}', '42'));
    expect(h.text).not.toHaveBeenCalled();
  });

  it('a text that was not sent offers the text again, and the call stays offered', async () => {
    show({ by: ['text', 'call'], text: [no('TEXT_NOT_SENT')] });
    fireEvent.click(screen.getByRole('button', { name: en.phoneVerification.textMe }));
    await screen.findByText(en.phoneVerification.refused.TEXT_NOT_SENT);
    expect(screen.getByRole('button', { name: en.phoneVerification.textAgain })).toBeTruthy();
    expect(screen.getByRole('button', { name: en.phoneVerification.callMe })).toBeTruthy();
  });

  it('DENY: too many texts today ends the offer', async () => {
    show({ by: ['text', 'call'], text: [no('TOO_MANY_TEXTS')] });
    fireEvent.click(screen.getByRole('button', { name: en.phoneVerification.textMe }));
    await screen.findByText(en.phoneVerification.refused.TOO_MANY_TEXTS);
    expect(screen.queryByRole('button', { name: en.phoneVerification.textAgain })).toBeNull();
    expect(screen.queryByRole('button', { name: en.phoneVerification.callMe })).toBeNull();
  });

  it('renders in a second locale from that locale\'s strings', () => {
    show({}, 'xx');
    expect(screen.getByRole('status').textContent).toContain('[xx]');
  });
});
