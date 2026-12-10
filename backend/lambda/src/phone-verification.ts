/**
 * THE REGISTERED NUMBER'S VERIFICATION, IN A FUNCTION OF ITS OWN (GUEST-ISSUER, "The registered number").
 *
 * `POST /upgrade/phone/call`, `POST /upgrade/phone/text` and `POST /upgrade/phone/confirm` are served here and nowhere else. This
 * function holds what verifying a number needs: placing the call or sending the text, the code's rows, the write of the verified number to the account's own pool record, and the
 * consent recorded with it. The registration writer (`guest-upgrade.ts`), which anonymous visitors reach through `/guest/register`,
 * holds none of it, so nothing a visitor can reach can write a pool record.
 *
 * Every route is for a signed-in account: a guest token is refused here (`callerPerson` admits no guest), as it is at the edge,
 * and the account, its pool and its subject come from the verified token alone. The handlers themselves live in `guest-upgrade.ts`
 * beside the registration they read.
 */
import { callToVerifyPhone, confirmPhone, textToVerifyPhone, PHONE_CALL_ROUTE, PHONE_CONFIRM_ROUTE, PHONE_TEXT_ROUTE } from './guest-upgrade.js';
import { loadProfileRegistry } from '../../lib/profile-registry';
import { responder } from './lib/http-response.js';

const http = responder({ origin: { fixed: '*' }, allowHeaders: '*' });

export const handler = async (event: any) => {
  await loadProfileRegistry();
  if (event?.httpMethod === 'OPTIONS') return http.empty(204);
  const route = String(event?.resource || event?.path || '');
  if (route === PHONE_CALL_ROUTE) return callToVerifyPhone(event);
  if (route === PHONE_TEXT_ROUTE) return textToVerifyPhone(event);
  if (route === PHONE_CONFIRM_ROUTE) return confirmPhone(event);
  return http.respond(404, { code: 'NOT_FOUND', message: 'no such route' });
};
