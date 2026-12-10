/**
 * THE NUMBER A VISITOR REGISTERED WITH, VERIFIED ON THEIR ACCOUNT BY A CODE (GUEST-ISSUER, "The registered number").
 *
 * Shown after a claim whose registration holds a number, naming only its last two digits. Nothing happens until the person
 * asks: "Text me" texts the number a six-digit code where the deployment texts, and "Call me" calls it and says the code, each
 * from a number that carries no conversation, and the person enters it; the right code keeps the number on their account,
 * verified. Asking again uses the way the person chose. "Not now" leaves it, and the number goes with the
 * registration. Every refusal reads a localized line, never a raw code; one that a new call fixes offers the call again.
 *
 * A `status` region, so each step is announced without taking focus.
 */
import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { confirmVerificationCode, requestVerificationCall, requestVerificationText, type PhoneToVerify, type VerificationAnswer } from '@ae/shared';

type Step = 'offer' | 'sending' | 'entering' | 'confirming' | 'verified';
type Way = 'text' | 'call';

/** Refusals that a fresh code answers: the code is gone, or the text or call never came. */
const SEND_AGAIN = new Set(['CODE_BURNED', 'CODE_EXPIRED', 'CALL_NOT_PLACED', 'TEXT_NOT_SENT', 'unreachable']);
/** Refusals that end the offer: there is nothing this account can verify here. */
const FINAL = new Set(['NO_NUMBER_TO_VERIFY', 'NO_POOL_FOR_NUMBER', 'PHONE_VERIFICATION_NOT_DECLARED', 'TOO_MANY_CALLS', 'TOO_MANY_TEXTS']);

export function PhoneVerification({
  phone,
  idToken,
  onDone,
  call = requestVerificationCall,
  text = requestVerificationText,
  confirm = confirmVerificationCode,
}: {
  phone: PhoneToVerify;
  idToken: string;
  onDone: () => void;
  call?: (idToken: string, visit: string) => Promise<VerificationAnswer>;
  text?: (idToken: string, visit: string) => Promise<VerificationAnswer>;
  confirm?: (idToken: string, visit: string, code: string) => Promise<VerificationAnswer>;
}) {
  const { t } = useTranslation();
  const [step, setStep] = useState<Step>('offer');
  const [code, setCode] = useState('');
  const [refused, setRefused] = useState<string | null>(null);
  const ways: Way[] = phone.by?.length ? phone.by : ['call'];
  const [way, setWay] = useState<Way>(ways[0]);

  const send = async (by: Way) => {
    setWay(by);
    setStep('sending');
    setRefused(null);
    const answer = await (by === 'text' ? text : call)(idToken, phone.visit);
    if (answer.ok) {
      setCode('');
      setStep('entering');
    } else {
      setRefused(answer.code);
      setStep('offer');
    }
  };

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!/^\d{6}$/.test(code)) {
      setRefused('CODE_INVALID');
      return;
    }
    setStep('confirming');
    const answer = await confirm(idToken, phone.visit, code);
    if (answer.ok) {
      setRefused(null);
      setStep('verified');
      return;
    }
    setRefused(answer.code);
    setStep(SEND_AGAIN.has(answer.code) || FINAL.has(answer.code) ? 'offer' : 'entering');
  };

  const final = !!refused && FINAL.has(refused);
  const refusal = refused ? t(`phoneVerification.refused.${refused}`, { defaultValue: t('phoneVerification.refused.unknown') }) : '';

  return (
    <div className={`alert alert-${step === 'verified' ? 'success' : refused ? 'warning' : 'info'} phone-verification`} role="status" data-step={step} data-code={refused ?? undefined}>
      {step === 'verified' ? (
        <>
          <span>{t('phoneVerification.verified', { ending: phone.ending })}</span>
          <button type="button" className="btn btn-secondary" onClick={onDone}>{t('phoneVerification.close')}</button>
        </>
      ) : step === 'entering' || step === 'confirming' ? (
        <form onSubmit={(e) => void submit(e)} className="phone-verification-form">
          <label htmlFor="phone-verification-code">{t(way === 'text' ? 'phoneVerification.enterTextCode' : 'phoneVerification.enterCode', { ending: phone.ending })}</label>
          <input
            id="phone-verification-code"
            inputMode="numeric"
            autoComplete="one-time-code"
            maxLength={6}
            value={code}
            onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
          />
          {refusal && <span className="phone-verification-refusal">{refusal}</span>}
          <button type="submit" className="btn btn-primary" disabled={step === 'confirming'} aria-busy={step === 'confirming' || undefined}>
            {step === 'confirming' ? t('phoneVerification.confirming') : t('phoneVerification.confirm')}
          </button>
          <button type="button" className="btn btn-secondary" onClick={() => void send(way)} disabled={step === 'confirming'}>{t(way === 'text' ? 'phoneVerification.textAgain' : 'phoneVerification.callAgain')}</button>
        </form>
      ) : (
        <>
          <span>{refusal || t(ways.includes('text') ? 'phoneVerification.offerTextOrCall' : 'phoneVerification.offer', { ending: phone.ending })}</span>
          {!final && ways.map((by, i) => (
            <button key={by} type="button" className={`btn ${i === 0 ? 'btn-primary' : 'btn-secondary'}`} onClick={() => void send(by)} disabled={step === 'sending'} aria-busy={(step === 'sending' && way === by) || undefined}>
              {step === 'sending' && way === by
                ? t(by === 'text' ? 'phoneVerification.texting' : 'phoneVerification.calling')
                : refused && way === by
                  ? t(by === 'text' ? 'phoneVerification.textAgain' : 'phoneVerification.callAgain')
                  : t(by === 'text' ? 'phoneVerification.textMe' : 'phoneVerification.callMe')}
            </button>
          ))}
          <button type="button" className="btn btn-secondary" onClick={onDone}>{final ? t('phoneVerification.close') : t('phoneVerification.notNow')}</button>
        </>
      )}
    </div>
  );
}
