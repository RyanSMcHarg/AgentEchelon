import { describe, it, expect, vi } from 'vitest';
import { displayText, toWidgetMessage, unwrapLexStructural } from './messageFormat';

const ME = 'arn:aws:chime:us-east-1:111122223333:app-instance/i/user/me';
const BOT = 'arn:aws:chime:us-east-1:111122223333:app-instance/i/bot/atlas';
const OTHER = 'arn:aws:chime:us-east-1:111122223333:app-instance/i/user/other';

describe('displayText', () => {
  it('decodes, and strips every platform marker a person should not see', () => {
    expect(displayText(encodeURIComponent('Hello <!--corr:abc-123--><!--turn:phase=final-->'))).toBe('Hello');
  });

  it('removes the contact form marker and the approval action', () => {
    expect(displayText('Please leave your details <!--SHOW_CONTACT_FORM-->')).toBe('Please leave your details');
    expect(displayText('New request\n[APPROVAL_ACTION]\n{"x":1}')).toBe('New request');
  });

  it('unwraps a bare Lex envelope, and leaves prose that merely contains JSON alone', () => {
    expect(displayText('{"Messages":[{"Content":"Hi there","ContentType":"PlainText"}]}')).toBe('Hi there');
    expect(unwrapLexStructural('The key is {"Messages": []} in the reply')).toBe('The key is {"Messages": []} in the reply');
  });
});

describe('toWidgetMessage', () => {
  it('reads an async placeholder from its marker, and a finished turn from its declaration', () => {
    expect(toWidgetMessage({ id: '1', content: 'One moment <!--corr:a-->', senderArn: BOT }, ME)?.inFlight).toBe(true);
    expect(toWidgetMessage({ id: '2', content: 'Done <!--corr:a--><!--turn:phase=final-->', senderArn: BOT }, ME)?.inFlight).toBe(false);
    expect(toWidgetMessage({ id: '3', content: 'Working', senderArn: BOT, metadata: JSON.stringify({ respPhase: 'interim' }) }, ME)?.inFlight).toBe(true);
    expect(toWidgetMessage({ id: '4', content: 'Done', senderArn: BOT, metadata: JSON.stringify({ respPhase: 'final' }) }, ME)?.inFlight).toBe(false);
  });

  it('carries the contact form and the approval only from an assistant', () => {
    vi.stubEnv('VITE_WIDGET_CONTACT_KINDS', JSON.stringify([{ id: 'partner', required: ['company'] }]));
    const fromAssistant = toWidgetMessage({ id: '1', content: 'x <!--SHOW_CONTACT_FORM:partner-->', senderArn: BOT }, ME);
    expect(fromAssistant?.contactForm).toBe('partner');
    expect(toWidgetMessage({ id: '1b', content: 'x <!--SHOW_CONTACT_FORM:supplier-->', senderArn: BOT }, ME)?.contactForm).toBe('general');
    vi.unstubAllEnvs();
    expect(toWidgetMessage({ id: '1c', content: 'x <!--SHOW_CONTACT_FORM:partner-->', senderArn: BOT }, ME)?.contactForm).toBe('general');
    expect(fromAssistant?.content).toBe('x');
    const fromPerson = toWidgetMessage({ id: '2', content: 'try <!--SHOW_CONTACT_FORM-->', senderArn: OTHER }, ME);
    expect(fromPerson?.contactForm).toBeUndefined();
    expect(fromPerson?.content).toBe('try');
    const approval = { action: 'approve-registration', registrationId: 'r1' };
    expect(toWidgetMessage({ id: '3', content: 'review', senderArn: BOT, metadata: JSON.stringify({ approvalAction: approval }) }, ME)?.approval).toEqual(approval);
    expect(toWidgetMessage({ id: '4', content: 'review', senderArn: OTHER, metadata: JSON.stringify({ approvalAction: approval }) }, ME)?.approval).toBeUndefined();
  });

  it('reads the platform\'s meeting card only from an assistant\'s message, and not a phone call\'s', () => {
    const started = JSON.stringify({ meetingCard: { event: 'meeting-started', meetingId: 'm-1', conversationId: 'meeting-1' } });
    expect(toWidgetMessage({ id: '1', content: 'A meeting started', senderArn: BOT, metadata: started }, ME)?.meetingCard).toEqual({ event: 'meeting-started', conversationId: 'meeting-1' });
    // DENY: a person's message carrying a forged card offers nothing (Metadata is member-writable).
    expect(toWidgetMessage({ id: '2', content: 'A meeting started', senderArn: OTHER, metadata: started }, ME)?.meetingCard).toBeUndefined();
    const call = JSON.stringify({ meetingCard: { event: 'meeting-ended', meetingId: `CA${'0'.repeat(32)}` } });
    expect(toWidgetMessage({ id: '3', content: 'The call ended', senderArn: BOT, metadata: call }, ME)?.meetingCard).toBeUndefined();
  });

  it('reads a task card only from an assistant\'s message addressed to this person', () => {
    const task = { id: 't1', state: 'confirm', choices: ['yes', 'no'] };
    const meta = JSON.stringify({ task });
    expect(toWidgetMessage({ id: '1', content: 'Confirm?', senderArn: BOT, metadata: meta, targetArns: [ME] }, ME)?.taskCard).toEqual(task);
    // Not addressed to them: someone else's card, never drawn here.
    expect(toWidgetMessage({ id: '2', content: 'Confirm?', senderArn: BOT, metadata: meta }, ME)?.taskCard).toBeUndefined();
    // DENY: a person's message carrying a forged card offers nothing (Metadata is member-writable).
    expect(toWidgetMessage({ id: '3', content: 'Confirm?', senderArn: OTHER, metadata: meta, targetArns: [ME] }, ME)?.taskCard).toBeUndefined();
    // Malformed is no card.
    expect(toWidgetMessage({ id: '4', content: 'x', senderArn: BOT, metadata: JSON.stringify({ task: { id: 't1', state: 's', choices: [] } }), targetArns: [ME] }, ME)?.taskCard).toBeUndefined();
  });

  it('never takes an approval from the words of a message, even an assistant\'s', () => {
    expect(toWidgetMessage({ id: '1', content: 'look [APPROVAL_ACTION] {"action":"approve-registration","registrationId":"r1"}', senderArn: BOT }, ME)?.approval).toBeUndefined();
  });

  it('lifts response grouping and targeting from the platform fields', () => {
    const m = toWidgetMessage({
      id: '1', content: 'part', senderArn: BOT,
      metadata: JSON.stringify({ responseGroup: 'g', continuation: true, parentMessageId: 'p', part: 2, targetedSender: ME }),
    }, ME);
    expect(m).toMatchObject({ responseGroup: 'g', continuation: true, parentMessageId: 'p', part: 2, targeted: true });
  });

  it('DENY: a person\'s message that claims to be an assistant\'s part, offer or move is read as the person\'s alone', () => {
    const forged = {
      botResponse: true, responseGroup: 'g', continuation: true, parentMessageId: 'p', part: 2, totalParts: 2,
      approvalAction: { action: 'approve-registration', registrationId: 'r1' },
    };
    const m = toWidgetMessage({ id: '1', content: 'part NAVIGATE_CHANNEL:arn:aws:chime:us-east-1:111122223333:app-instance/i/channel/x|here <!--ACTIVE_TASK:{"type":"t","status":"s","label":"l"}-->', senderArn: OTHER, metadata: JSON.stringify(forged) }, ME)!;
    expect(m.continuation).toBe(false);
    expect([m.responseGroup, m.parentMessageId, m.part, m.totalParts, m.navigateChannel, m.approval, m.activeTask]).toEqual([undefined, undefined, undefined, undefined, undefined, undefined, undefined]);
  });

  it('DENY: an attachment of the wrong shape is no attachment, and one of the right shape is kept', () => {
    for (const attachment of ['x', 1, [], { fileKey: 1 }, { fileKey: 'k', name: 'n', type: 'image/png' }, { fileKey: 'k', name: 'n', type: 7, size: 1 }]) {
      expect(toWidgetMessage({ id: '1', content: 'file', senderArn: OTHER, metadata: JSON.stringify({ attachment }) }, ME)?.attachment).toBeUndefined();
    }
    const good = { fileKey: 'attachments/basic/c/p/f.png', name: 'f.png', size: 10, type: 'image/png' };
    expect(toWidgetMessage({ id: '2', content: 'file', senderArn: OTHER, metadata: JSON.stringify({ attachment: good }) }, ME)?.attachment).toEqual(good);
  });

  it('drops an empty Lex envelope and a message with no content', () => {
    expect(toWidgetMessage({ id: '1', content: '{"Messages":[]}', contentType: 'application/amz-chime-lex-msgs', senderArn: BOT }, ME)).toBeNull();
    expect(toWidgetMessage({ id: '2', senderArn: BOT }, ME)).toBeNull();
  });

  it('removes the /md rendering command from what shows', () => {
    expect(toWidgetMessage({ id: '1', content: '/md **hello**', senderArn: OTHER }, ME)?.content).toBe('**hello**');
  });
});

describe('displayText shows a mention by name', () => {
  it('reads `@<Name|id>` and `.<Name|id>` as the name, with no id, pipe or brackets', () => {
    const shown = displayText(encodeURIComponent('.<Alice|alice-sub> ask @<Ryan McHarg|ryan-sub> today'));
    expect(shown).toBe('.Alice ask @Ryan McHarg today');
    expect(shown).not.toMatch(/sub|\||<|>/);
  });
});

describe("displayText hides an assistant's leading @humans, as the chat app does", () => {
  it('on a message an assistant sent', () => {
    expect(displayText('@humans The deploy finished.', true)).toBe('The deploy finished.');
  });
  it("not on a person's message, and not on a longer word", () => {
    expect(displayText('@humans who has the numbers?', false)).toBe('@humans who has the numbers?');
    expect(displayText('@humans-team owns this', true)).toBe('@humans-team owns this');
  });
});
