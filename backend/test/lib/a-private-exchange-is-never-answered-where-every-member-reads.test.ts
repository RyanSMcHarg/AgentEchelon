/**
 * A PRIVATE EXCHANGE IS NEVER ANSWERED WHERE EVERY MEMBER READS (`exchangeIsPublic`, `assistant-async-processor.ts`).
 *
 * Two answers are posted with no Target holding them: a fan-out's consolidated reply, which the coordinator writes into the turn's
 * placeholder, and the message the processor posts when the router left no placeholder. An exchange is public only when its task,
 * where it works one, is not private and the message it answers was sent to the room.
 *
 * - DENY: a turn working a private task, or answering a targeted message or one whose Target cannot be read, is not offered the
 *   fan-out: it answers in place, where finalize targets the answer.
 * - DENY: with no placeholder, such a turn's answer is posted targeted at its sender, and with no person to target it is not
 *   posted at all.
 */
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { exchangeIsPublic } from '../../lambda/src/lib/task-visibility';

const room = async () => 'conversation' as const;
const targeted = async () => 'private' as const;
const unreadable = async (): Promise<'conversation' | 'private'> => { throw new Error('throttled'); };

describe('whether an exchange is public', () => {
  it('a room message on no task, or on a task the conversation sees, is public', async () => {
    expect(await exchangeIsPublic(null, room)).toBe(true);
    expect(await exchangeIsPublic({ visibility: 'conversation' }, room)).toBe(true);
  });

  it('DENY: a private task, or a task whose visibility was never recorded, is private whatever the message', async () => {
    expect(await exchangeIsPublic({ visibility: 'private' }, room)).toBe(false);
    expect(await exchangeIsPublic({}, room)).toBe(false);
  });

  it('DENY: a targeted message, or one whose Target cannot be read, is private', async () => {
    expect(await exchangeIsPublic(null, targeted)).toBe(false);
    expect(await exchangeIsPublic(null, unreadable)).toBe(false);
  });
});

describe('the processor answers a private exchange only where a Target holds it', () => {
  const src = readFileSync(resolve(__dirname, '../../lambda/src/assistant-async-processor.ts'), 'utf8');

  it('DENY: the fan-out is withheld from a private exchange', () => {
    expect(src).toMatch(/const fanOutWithheld = [\s\S]{0,300}!\(await exchangeIsPublic\(turnTaskRow, inboundVisibility\)\);/);
    // The message's own Target where the turn names one; a person's turn that names none is private, a workflow's step the room's.
    expect(src).toContain("? requestVisibility(messagingClient, event.channelArn, event.userMessageId, event.botArn)\n      : (event.senderArn?.includes('/user/') ? 'private' : 'conversation'));");
    expect(src).toMatch(/if \(isTriageTurn \|\| battleOn \|\| event\.stopEvaluation \|\| fanOutWithheld \|\|/);
  });

  it('DENY: with no placeholder, a private exchange\'s answer is targeted at its person, and not posted without one', () => {
    const at = src.indexOf('// ── NO PLACEHOLDER: THE ANSWER IS POSTED AS A NEW MESSAGE, BY THIS ASSISTANT ──');
    const branch = src.slice(at, src.indexOf('// ── THE FILE THAT WAS NOT READ', at));
    expect(branch).toMatch(/const privateTo = \(await exchangeIsPublic\(turnTaskRow, inboundVisibility\)\)/);
    expect(branch).toMatch(/if \(privateTo === null\) throw new Error/);
    expect(branch).toMatch(/\.\.\.\(privateTo \? \{ Target: \[\{ MemberArn: privateTo \}\] \} : \{\}\),/);
    // The send that posts the answer is the one the Target is set on.
    expect(branch.indexOf('if (privateTo === null)')).toBeLessThan(branch.indexOf('await sendChannelMessage('));
  });
});
