/**
 * A REFUSED SEND IS TRIED AGAIN BY THE CLIENT (`lib/chime/refused-once.ts`), NOT BY THE RUN THAT SENDS IT (`workflow-sends.ts`).
 *
 * A run's send the service refuses (`AccessDeniedException`) is retried part by part by the messaging client the router sends on,
 * for as long as the conversation's tag may still be arriving, so a person's approval card is not lost to one refusal the next
 * post would not have met, and no part already posted is posted again. A second retry in the run would only stack on that one.
 * What this proves:
 *  - the router's run messages are posted on the router's own conversation client, which carries the retry, with no retry of their own;
 *  - a send that still fails logs the service's own words with the error's name.
 */
process.env.CLASSIFICATION = 'premium';
import { readFileSync } from 'fs';
import { join } from 'path';
import { errorMessageOf } from '../../lambda/src/lib/router/workflow-sends';

const denied = () => Object.assign(new Error('User is not authorized to perform: chime:SendChannelMessage'), { name: 'AccessDeniedException' });
describe("the router's sends go through it", () => {
  const src = readFileSync(join(__dirname, '..', '..', 'lambda', 'src', 'lib', 'router', 'workflow-sends.ts'), 'utf8');
  it('a run message is posted on the router\'s conversation client, which carries the retry, and retries nothing itself', () => {
    expect(src).toContain("const sent = await speakingAs({ botArn: args.botArn, channelArn: args.channelArn, purpose: 'event' }, () => sendInParts(chimeClient, {");
    expect(src).not.toMatch(/deniedOnceRetried|DENIED_SEND_RETRY_MS/);
    const env = readFileSync(join(__dirname, '..', '..', 'lambda', 'src', 'lib', 'router', 'router-env.ts'), 'utf8');
    expect(env).toContain('export const chimeClient = sessionClient(ChimeSDKMessagingClient,');
  });
  it("a send that still fails logs the service's own words with the error's name", () => {
    expect(src).toContain("console.error('[Router][event-workflow] a send could not be posted', { step: args.step, errName: (err as Error)?.name, message: errorMessageOf(err) });");
    expect(errorMessageOf(denied())).toBe('User is not authorized to perform: chime:SendChannelMessage');
    expect(errorMessageOf(new Error('x'.repeat(500)))).toHaveLength(400);
    expect(errorMessageOf(undefined)).toBe('');
  });
});
