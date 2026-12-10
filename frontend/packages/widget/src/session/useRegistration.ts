/**
 * The visit's one registration (`POST /guest/register`, path B): the state both the in-chat contact form and the
 * "Leave your details" form draw, so whichever a visitor uses, the other says it was done.
 */
import { useCallback, useState } from 'react';
import { WidgetRefusal } from './personApi';
import { registerGuest, RegistrationRefusal, type RegistrationConsent, type RegistrationFields, type RegistrationOutcome, type RegistrationRefusalCode } from './upgrade';
import type { WidgetSession } from './widgetSession';

export interface RegistrationState {
  busy: boolean;
  error?: RegistrationRefusalCode;
  done?: { outcome: RegistrationOutcome; email: string };
  onSubmit: (fields: RegistrationFields, email: string, phone?: string, phoneConsent?: RegistrationConsent) => void;
}

export type RegisterFn = (guestToken: string, fields: RegistrationFields, email: string, phone?: string, phoneConsent?: RegistrationConsent) => Promise<{ status: RegistrationOutcome }>;

export function useRegistration(session: WidgetSession | null, register: RegisterFn = registerGuest, onRefused?: (r: WidgetRefusal) => void): RegistrationState {
  const [state, setState] = useState<Pick<RegistrationState, 'busy' | 'error' | 'done'>>({ busy: false });
  const onSubmit = useCallback((fields: RegistrationFields, email: string, phone?: string, phoneConsent?: RegistrationConsent) => {
    if (!session?.bearer) return;
    const bearer = session.bearer;
    setState({ busy: true });
    void (async () => {
      try {
        const { status } = await register(await bearer(), fields, email, phone, phoneConsent);
        setState({ busy: false, done: { outcome: status, email } });
      } catch (err) {
        if (err instanceof WidgetRefusal) {
          setState({ busy: false });
          onRefused?.(err);
          return;
        }
        setState({ busy: false, error: err instanceof RegistrationRefusal ? err.code : 'unavailable' });
      }
    })();
  }, [session, register, onRefused]);
  return { ...state, onSubmit };
}
