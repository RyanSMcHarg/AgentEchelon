/**
 * A TASK'S EARLIER CARDS STOP OFFERING CHOICES ONCE IT MOVES ON (`card-close.ts`). When a task settles or enters a state with its own
 * card, each card its assistant posted for it in an earlier state, or at all once it has ended, is edited to offer no choice, its words
 * and the rest of its Metadata kept, so a surface's copy loses its buttons (the mirror says a card with no choice as its words alone).
 *  - the card for the state an open task is in now stays as it is;
 *  - DENY: a message another sender posted (a person, another assistant), another task's card, a card already offering nothing, and a
 *    message whose Metadata is not an object are never edited.
 */
import { cardsToClose, closeStaleCards } from '../../lambda/src/lib/router/card-close';

const OPS = 'arn:aws:chime:us-east-1:111122223333:app-instance/app/bot/ops';
const OTHER = 'arn:aws:chime:us-east-1:111122223333:app-instance/app/bot/advisor';
const PERSON = 'arn:aws:chime:us-east-1:111122223333:app-instance/app/user/jordan';
const card = (id: string, state: string, choices: string[], extra: Record<string, unknown> = {}) => JSON.stringify({ kind: 'notice', task: { id, state, choices, ...extra } });
const msg = (MessageId: string, Metadata: string | undefined, sender = OPS, Content = 'Words%20of%20the%20card') => ({ MessageId, Content, Metadata, Sender: { Arn: sender } });

describe('which cards close', () => {
  const messages = [
    msg('m-open-now', card('t1', 'acknowledged', ['resolved'])),
    msg('m-open-before', card('t1', 'open', ['acknowledged', 'resolved'], { pinned: true })),
    msg('m-other-task', card('t2', 'offered', ['start', 'decline'])),
    msg('m-already-closed', card('t1', 'open', [])),
    msg('m-person', card('t1', 'open', ['resolved']), PERSON),
    msg('m-other-assistant', card('t1', 'open', ['resolved']), OTHER),
    msg('m-not-json', '{oops'),
    msg('m-a-list', '[1,2]'),
    msg('m-no-metadata', undefined),
  ];

  it('an open task: its cards for an earlier state close, keeping their words and the rest of their Metadata; the current one stays', () => {
    expect(cardsToClose(messages, { taskId: 't1', taskState: 'acknowledged', status: 'pending' }, OPS)).toEqual([
      { messageId: 'm-open-before', content: 'Words%20of%20the%20card', metadata: JSON.stringify({ kind: 'notice', task: { id: 't1', state: 'open', choices: [], pinned: true } }) },
    ]);
  });

  it('an ended task: every card of it that still offers a choice closes, the current state\'s too', () => {
    for (const status of ['completed', 'failed', 'cancelled']) {
      expect(cardsToClose(messages, { taskId: 't1', taskState: 'acknowledged', status }, OPS).map((c) => c.messageId)).toEqual(['m-open-now', 'm-open-before']);
    }
  });

  it('DENY: another task\'s card, a person\'s or another assistant\'s message, and Metadata that is not an object are never edited', () => {
    const closed = cardsToClose(messages, { taskId: 't1', status: 'completed' }, OPS).map((c) => c.messageId);
    for (const id of ['m-other-task', 'm-already-closed', 'm-person', 'm-other-assistant', 'm-not-json', 'm-a-list', 'm-no-metadata']) expect(closed).not.toContain(id);
  });
});

describe('the close edits as the assistant', () => {
  it('reads the latest messages and edits each stale card with the assistant as bearer; a failed edit is counted out, not thrown', async () => {
    const sent: Array<{ name: string; input: Record<string, unknown> }> = [];
    const client = {
      send: async (c: { constructor: { name: string }; input: Record<string, unknown> }) => {
        sent.push({ name: c.constructor.name, input: c.input });
        if (c.constructor.name === 'ListChannelMessagesCommand') {
          return { ChannelMessages: [msg('a', card('t1', 'offered', ['start'])), msg('b', card('t1', 'offered', ['start']))] };
        }
        if (c.input.MessageId === 'b') throw new Error('ForbiddenException');
        return {};
      },
    };
    // READ ON THE ROUTER'S ROLE, EDITED ON THE ASSISTANT'S SESSION: `edit` stands in for speaking as the assistant.
    let spoke = 0;
    expect(await closeStaleCards(client as never, async (work) => { spoke++; return work(client as never); }, client as never, 'arn:room', OPS, { taskId: 't1', taskState: 'offered', status: 'cancelled' })).toBe(1);
    expect(spoke).toBe(1);
    expect(sent[0]).toMatchObject({ name: 'ListChannelMessagesCommand', input: { ChannelArn: 'arn:room', ChimeBearer: OPS, SortOrder: 'DESCENDING' } });
    expect(sent.slice(1).map((s) => [s.input.MessageId, s.input.ChimeBearer, JSON.parse(String(s.input.Metadata)).task.choices])).toEqual([['a', OPS, []], ['b', OPS, []]]);
  });
});

describe('nothing stale, nothing spoken', () => {
  it("reads, finds no stale card, and never takes the assistant's session", async () => {
    let spoke = 0;
    const reader = { send: async () => ({ ChannelMessages: [msg('a', card('t1', 'open', ['resolved']))] }) };
    expect(await closeStaleCards(reader as never, async () => { spoke++; return 0; }, reader as never, 'arn:room', OPS, { taskId: 't1', taskState: 'open', status: 'pending' })).toBe(0);
    expect(spoke).toBe(0);
  });
});
