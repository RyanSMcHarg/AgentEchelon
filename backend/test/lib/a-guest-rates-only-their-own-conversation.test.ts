/**
 * A GUEST RATES A REPLY IN THEIR OWN CONVERSATION, AND NOWHERE ELSE (`GUEST_ROUTES`, `user-feedback.ts`).
 *
 * Every turn is measured, whoever started it, so the edge admits a guest token on `POST /feedback`. The second layer is the
 * handler's: it asks for a guest by name (`admit: { guest: true }`), and the conversation check then holds the guest to a
 * conversation they are a member of. Every other handler still resolves nobody for a guest.
 */
import type { APIGatewayProxyEvent } from 'aws-lambda';
import { GUEST_ROUTES } from '../../lib/constructs/trusted-issuers';
import { callerReachesConversation } from '../../lambda/src/lib/conversation-access';
import { callerPersonId } from '../../lambda/src/lib/auth';
import { edgeContext } from '../helpers/edge-context';

const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/test';
const GUEST_ISS = 'https://guest.example.test';
const VISITOR = '0190a000-0000-7000-8000-00000000beef';
const OWN = `${APP}/channel/guest-own`;
const OTHER = `${APP}/channel/someone-elses`;

beforeAll(() => {
  process.env.APP_INSTANCE_ARN = APP;
  process.env.TRUSTED_ISSUERS = JSON.stringify([
    { id: 'guest', kind: 'guest', iss: GUEST_ISS, subject: ['sub'], clearance: { fixed: ['guest'], classifications: ['guest'] }, admin: false, groupsClaim: 'cognito:groups' },
  ]);
});

const guestEvent = () => ({
  httpMethod: 'POST',
  requestContext: { authorizer: edgeContext({ claims: { sub: 'g-sub', iss: GUEST_ISS, ch: 'guest-own' }, personId: VISITOR }) },
}) as unknown as APIGatewayProxyEvent;

/** The visitor is a member of their own conversation alone; each conversation carries the `guest` classification. */
const client = {
  send: jest.fn(async (cmd: { constructor: { name: string }; input: { ChannelArn?: string; ResourceARN?: string } }) => {
    if (cmd.constructor.name === 'DescribeChannelMembershipCommand') {
      if (cmd.input.ChannelArn === OWN) return { ChannelMembership: { Type: 'DEFAULT' } };
      throw Object.assign(new Error('not a member'), { name: 'NotFoundException' });
    }
    if (cmd.constructor.name === 'ListTagsForResourceCommand') return { Tags: [{ Key: 'classification', Value: 'guest' }] };
    return {};
  }),
};
const opts = { appInstanceArn: APP, client: client as never, membershipBearerArn: `${APP}/user/service-admin` };

describe('a guest rates only their own conversation', () => {
  it('the edge admits a guest token on the rating route', () => {
    expect(GUEST_ROUTES).toContain('POST /feedback');
  });

  it('a handler that asks for a guest resolves them; one that does not resolves nobody', async () => {
    expect(await callerPersonId(guestEvent(), { guest: true })).toBe(VISITOR);
    expect(await callerPersonId(guestEvent())).toBeNull();
  });

  it('admitted, a guest reaches the conversation they are a member of', async () => {
    const access = await callerReachesConversation(guestEvent(), OWN, { ...opts, admit: { guest: true } });
    expect(access.ok).toBe(true);
  });

  it('DENY: admitted, a guest is refused a conversation they are not a member of', async () => {
    const access = await callerReachesConversation(guestEvent(), OTHER, { ...opts, admit: { guest: true } });
    expect(access.ok).toBe(false);
  });

  it('DENY: without the admission, a guest reaches nothing, their own conversation included', async () => {
    const access = await callerReachesConversation(guestEvent(), OWN, opts);
    expect(access.ok).toBe(false);
  });
});
