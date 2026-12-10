/**
 * THE CHANNELS A VISITOR MAY CONSENT TO BESIDE THEIR NUMBER, as the deployment declares and words them (`phoneConsent` in
 * `config.ts`): one checkbox per channel, unticked, never required, shown only once a number is typed. What the visitor ticks
 * rides with the registration and is recorded on their account once they verify the number (GUEST-ISSUER, "The registered
 * number"). The words are the deployment's, read through `t` like the rest of the declared copy, so they follow the language.
 */
import { useId } from 'react';
import { useTranslation } from 'react-i18next';
import type { PhoneConsentDeclaration, PhoneConsentRoute } from '../config';

export type ConsentTicks = Partial<Record<PhoneConsentRoute, boolean>>;

/** What a registration sends of the ticks: the channels ticked and the version, or nothing when none is ticked. */
export function consentOf(declaration: PhoneConsentDeclaration | null, phone: string, ticks: ConsentTicks): { routes: PhoneConsentRoute[]; version: string } | undefined {
  if (!declaration || !phone.trim()) return undefined;
  const routes = declaration.channels.map((c) => c.route).filter((r) => ticks[r]);
  return routes.length ? { routes, version: declaration.version } : undefined;
}

export function PhoneConsentChoices({ declaration, phone, ticks, onChange, disabled }: {
  declaration: PhoneConsentDeclaration | null;
  phone: string;
  ticks: ConsentTicks;
  onChange: (ticks: ConsentTicks) => void;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  const id = useId();
  if (!declaration || !phone.trim()) return null;
  return (
    <fieldset className="aeaw__consent" data-version={declaration.version}>
      {declaration.channels.map((c) => {
        const inputId = `${id}-${c.route}`;
        return (
          <div className="aeaw__consent-choice" key={c.route}>
            <input
              id={inputId}
              type="checkbox"
              checked={!!ticks[c.route]}
              disabled={disabled}
              onChange={(e) => onChange({ ...ticks, [c.route]: e.target.checked })}
              data-route={c.route}
            />
            <label htmlFor={inputId}>{t(`widget.contact.consent.${c.route}.text`)}</label>
            {c.links.length > 0 && (
              <span className="aeaw__consent-links">
                {c.links.map((l, i) => (
                  <a key={l.href} href={l.href} target="_blank" rel="noopener noreferrer">{t(`widget.contact.consent.${c.route}.link${i}`)}</a>
                ))}
              </span>
            )}
          </div>
        );
      })}
    </fieldset>
  );
}
