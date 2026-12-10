/**
 * THE CONTACT FORM IN THE CONVERSATION, drawn under the assistant message that asks for it.
 *
 * It registers the visit through the one registration route (`session/useRegistration.ts`, `POST /guest/register`),
 * so what it collects is what that route keeps: a name, an address, a phone number, a company, a role, the form's kind
 * and why the visitor reached out (the "what brings you here" field, sent as `reason`). Which fields are
 * required follows the `kind` the platform declared on the message, never the words of the message: `general` requires
 * a name and an address, and a kind the deployment declares (`contactKinds` in `config.ts`) requires the fields it
 * lists beside them and may relabel the form, through keys of its own (`widget.contact.kind.<kind>.<field>`).
 */
import { useId, useMemo, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import type { ContactFormKind } from '@ae/shared/utils/messageParser.ts';
import type { RegistrationState } from '../session/useRegistration';
import { contactKinds, phoneConsent, type ContactField } from '../config';
import { PhoneConsentChoices, consentOf, type ConsentTicks } from './PhoneConsentChoices';

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

type Field = ContactField;

/** What every form requires: the registration route keeps nobody without a name and an address. */
const ALWAYS_REQUIRED: readonly Field[] = ['name', 'email'];

export function ContactForm({ kind, registration }: { kind: ContactFormKind; registration: RegistrationState }) {
  const { t } = useTranslation();
  const id = useId();
  const [values, setValues] = useState<Record<Field, string>>({ name: '', role: '', email: '', phone: '', company: '', note: '' });
  const [errors, setErrors] = useState<Partial<Record<Field, string>>>({});
  const [ticks, setTicks] = useState<ConsentTicks>({});
  const consent = useMemo(() => phoneConsent(), []);
  const { busy, error, done, onSubmit } = registration;
  const required = useMemo<Field[]>(
    () => [...ALWAYS_REQUIRED, ...(contactKinds().find((k) => k.id === kind)?.required ?? [])],
    [kind],
  );
  // A DECLARED KIND'S OWN LABEL where it declares one, and the widget's own otherwise.
  const label = (key: Field | 'title') => t([`widget.contact.kind.${kind}.${key}`, `widget.contact.${key}`]);

  if (done) {
    return (
      <p className="aeaw__contact-done" role="status" data-outcome={done.outcome}>
        {t(done.outcome === 'sent' ? 'widget.carry.register.sent' : 'widget.carry.register.awaiting', { email: done.email })}
      </p>
    );
  }

  const set = (k: Field) => (e: { target: { value: string } }) => setValues((v) => ({ ...v, [k]: e.target.value }));

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    const next: Partial<Record<Field, string>> = {};
    for (const k of required) if (!values[k].trim()) next[k] = t(`widget.contact.errors.${k}`);
    if (values.email.trim() && !EMAIL.test(values.email.trim())) next.email = t('widget.contact.errors.emailFormat');
    setErrors(next);
    if (Object.keys(next).length) return;
    // THE KIND IS THE ONE THE PLATFORM DECLARED ON THE MESSAGE, and the "what brings you here" answer is the reason.
    const fields: { name: string; company?: string; role?: string; kind: string; reason?: string } = { name: values.name.trim(), kind };
    if (values.company.trim()) fields.company = values.company.trim();
    if (values.role.trim()) fields.role = values.role.trim();
    if (values.note.trim()) fields.reason = values.note.trim();
    onSubmit(fields, values.email.trim(), values.phone.trim() || undefined, consentOf(consent, values.phone, ticks));
  };

  const field = (k: Field, node: { type?: string; autoComplete?: string; maxLength: number; multiline?: boolean }, label: string) => {
    const inputId = `${id}-${k}`;
    const errorId = `${inputId}-error`;
    const common = {
      id: inputId,
      value: values[k],
      onChange: set(k),
      required: required.includes(k),
      disabled: busy,
      maxLength: node.maxLength,
      'aria-invalid': errors[k] ? true : undefined,
      'aria-describedby': errors[k] ? errorId : undefined,
    };
    return (
      <div className="aeaw__field">
        <label htmlFor={inputId}>{label}{required.includes(k) ? ' *' : ''}</label>
        {node.multiline
          ? <textarea {...common} rows={3} />
          : <input {...common} type={node.type ?? 'text'} autoComplete={node.autoComplete} />}
        {errors[k] && <span id={errorId} className="aeaw__field-error" role="alert">{errors[k]}</span>}
      </div>
    );
  };

  return (
    <form className="aeaw__contact" aria-label={label('title')} onSubmit={submit} noValidate>
      {field('name', { autoComplete: 'name', maxLength: 120 }, label('name'))}
      {field('role', { autoComplete: 'organization-title', maxLength: 120 }, label('role'))}
      {field('email', { type: 'email', autoComplete: 'email', maxLength: 254 }, label('email'))}
      {field('phone', { type: 'tel', autoComplete: 'tel', maxLength: 40 }, label('phone'))}
      <PhoneConsentChoices declaration={consent} phone={values.phone} ticks={ticks} onChange={setTicks} disabled={busy} />
      {field('company', { autoComplete: 'organization', maxLength: 120 }, label('company'))}
      {field('note', { multiline: true, maxLength: 600 }, label('note'))}
      {error && <p className="aeaw__field-error" role="alert" data-code={error}>{t(`widget.carry.register.refused.${error}`)}</p>}
      <button type="submit" className="aeaw__action" disabled={busy} aria-busy={busy}>
        {busy ? t('widget.contact.submitting') : t('widget.contact.submit')}
      </button>
    </form>
  );
}
