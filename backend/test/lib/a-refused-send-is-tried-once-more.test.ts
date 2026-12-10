/**
 * A REFUSED SEND IS TRIED ONCE MORE (`deniedOnceRetried`, `workflow-sends.ts`).
 *
 * A run's send that the service refuses (`AccessDeniedException`) before any part of it went out is tried once more after a short
 * wait, so a person's approval card is not lost to one refusal the next post would not have met. What this proves:
 *  - a send refused once and allowed next is posted, once, after DENIED_SEND_RETRY_MS;
 *  - DENY: a send refused twice is not tried a third time, and the refusal reaches the caller;
 *  - DENY: an error that is not a refusal is not retried;
 *  - DENY: a refusal after a part already went out is not retried, so no part is posted twice;
 *  - the router's sends go through it, and a send that still fails logs the service's own words with the error's name.
 */
process.env.CLASSIFICATION = 'premium';
import { readFileSync } from 'fs';
import { join } from 'path';
import { DENIED_SEND_RETRY_MS, deniedOnceRetried, errorMessageOf } from '../../lambda/src/lib/router/workflow-sends';

const denied = () => Object.assign(new Error('User is not authorized to perform: chime:SendChannelMessage'), { name: 'AccessDeniedException' });

/** A client whose sends answer from a script: an error to throw, or a value to return. */
function scripted(answers: Array<Error | string>) {
  const sent: string[] = [];
  const client = {
    async send(cmd: string) {
      const next = answers.shift();
      if (next instanceof Error) throw next;
      sent.push(cmd);
      return next;
    },
  };
  return { client, sent };
}

describe('a send the service refused before anything went out', () => {
  it('is tried once more after the wait, and posted once', async () => {
    const { client, sent } = scripted([denied(), 'ok']);
    const waits: number[] = [];
    const out = await deniedOnceRetried((c) => c.send('card' as never), { client, wait: async (ms) => { waits.push(ms); } });
    expect(out).toBe('ok');
    expect(sent).toEqual(['card']);
    expect(waits).toEqual([DENIED_SEND_RETRY_MS]);
  });

  it('DENY: refused twice, it is not tried a third time and the refusal reaches the caller', async () => {
    const { client, sent } = scripted([denied(), denied(), 'ok']);
    let tries = 0;
    await expect(deniedOnceRetried((c) => { tries++; return c.send('card' as never); }, { client, wait: async () => undefined }))
      .rejects.toMatchObject({ name: 'AccessDeniedException' });
    expect(tries).toBe(2);
    expect(sent).toEqual([]);
  });

  it('DENY: an error that is not a refusal is not retried', async () => {
    const throttled = Object.assign(new Error('slow down'), { name: 'ThrottledClientException' });
    const { client } = scripted([throttled, 'ok']);
    let tries = 0;
    await expect(deniedOnceRetried((c) => { tries++; return c.send('card' as never); }, { client, wait: async () => undefined }))
      .rejects.toMatchObject({ name: 'ThrottledClientException' });
    expect(tries).toBe(1);
  });
});

describe('DENY: a refusal after a part went out is not retried', () => {
  it('posts no part twice', async () => {
    const { client, sent } = scripted(['first', denied(), 'second', 'third']);
    let tries = 0;
    await expect(deniedOnceRetried(async (c) => { tries++; await c.send('part 1' as never); return c.send('part 2' as never); }, { client, wait: async () => undefined }))
      .rejects.toMatchObject({ name: 'AccessDeniedException' });
    expect(tries).toBe(1);
    expect(sent).toEqual(['part 1']);
  });
});

describe("the router's sends go through it", () => {
  const src = readFileSync(join(__dirname, '..', '..', 'lambda', 'src', 'lib', 'router', 'workflow-sends.ts'), 'utf8');
  it('a run message is posted on the retrying client', () => {
    expect(src).toContain("const sent = await deniedOnceRetried((client) => speakingAs({ botArn: args.botArn, channelArn: args.channelArn, purpose: 'event' }, () => sendInParts(client, {");
  });
  it("a send that still fails logs the service's own words with the error's name", () => {
    expect(src).toContain("console.error('[Router][event-workflow] a send could not be posted', { step: args.step, errName: (err as Error)?.name, message: errorMessageOf(err) });");
    expect(errorMessageOf(denied())).toBe('User is not authorized to perform: chime:SendChannelMessage');
    expect(errorMessageOf(new Error('x'.repeat(500)))).toHaveLength(400);
    expect(errorMessageOf(undefined)).toBe('');
  });
});
