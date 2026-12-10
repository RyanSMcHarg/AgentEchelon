/**
 * A DASHBOARD IS LINKED FROM SLACK.
 *
 * A conversation's dashboard message, as a surface says it, carries a link to its dashboard in the chat app (`?conversation=<id>&view=dashboard`),
 * where the conversation opens with its dashboard pinned at its top. The chat app shows the dashboard on the message itself, so only
 * the surface's copy carries the link, and only for an assistant's dashboard of the conversation it is in. A client surface says a chat-app link as a link to the app, under
 * the deployment's declared app origin; with none declared, the label alone, never a bare relative target.
 */
import { withDashboardLink, withFileLink } from '../../lambda/src/lib/client-surface/mirror-on-delivery';
import { DASHBOARD_VIEW } from '../../lambda/src/lib/router/status-message';
import { slackSurface } from '../../lambda/src/lib/client-surface/slack';

const APP = 'https://app.example.com';
const LINK = `?conversation=conv-checkout-incident-1&${DASHBOARD_VIEW}`;
const said = (text: string, appUrl?: string) => {
  const r = slackSurface.request!({ op: 'post', channel: 'C0INCIDENT', text, markdownLinks: true } as never, { vendors: [], ...(appUrl ? { appUrl } : {}) }) as unknown as { form: { text: string } };
  return r.form.text;
};

const I = 'arn:aws:chime:us-east-1:111122223333:app-instance/inst';
const ROOM = `${I}/channel/conv-checkout-incident-1`;
const BOT = `${I}/bot/ops`;
const LINE = 'The dashboard is updated: In alarm at 14:42 UTC.';

describe('the dashboard message carries its link on a surface', () => {
  it('an assistant\x27s dashboard of this conversation', () => {
    expect(withDashboardLink(LINE, ROOM, BOT, { dashboard: { conversationId: 'conv-checkout-incident-1' } })).toBe(`${LINE}
[Open the dashboard](${LINK})`);
  });
  it.each([
    ['a person\x27s message', `${I}/user/jordan`, { dashboard: { conversationId: 'conv-checkout-incident-1' } }],
    ['a dashboard of another conversation', BOT, { dashboard: { conversationId: 'conv-other' } }],
    ['a message with no dashboard', BOT, {}],
  ])('DENY: %s carries none', (_why, sender, metadata) => {
    expect(withDashboardLink(LINE, ROOM, sender, metadata as never)).toBe(LINE);
  });
});

describe('Slack says a chat-app link as a link to the app', () => {
  it('under the declared app origin', () => {
    expect(said(`The dashboard is updated. [Open the dashboard](${LINK})`, `${APP}/`)).toContain(`<${APP}/?conversation=conv-checkout-incident-1&amp;view=dashboard|Open the dashboard>`);
  });

  it('a message or task it focuses is kept', () => {
    expect(said('[See it](?conversation=conv-1#message=m-1)', APP)).toContain(`<${APP}/?conversation=conv-1#message=m-1|See it>`);
  });

  it('DENY: with no app origin declared, or one not https, the label alone', () => {
    expect(said(`[Open the dashboard](${LINK})`)).toBe('Open the dashboard');
    expect(said(`[Open the dashboard](${LINK})`, 'http://app.example.com')).toBe('Open the dashboard');
  });

  it('DENY: a relative target of any other shape is not made a link', () => {
    const odd = '[x](?conversation=conv-1&next=https://evil.example)';
    expect(said(odd, APP)).not.toContain('<');
  });
});

describe("an assistant's file message links the file in the chat app", () => {
  const FILE = { attachment: { fileKey: 'generated-docs/premium/conv-checkout-incident-1/document-1.md', name: 'document-1.md' } };
  const SAID = 'Attached: document-1.md. Download it to edit, then attach your edited version here.';
  it('to the message, where the file opens', () => {
    expect(withFileLink(SAID, ROOM, 'msg-1', BOT, FILE)).toBe(`${SAID}\n[Open the file](?conversation=conv-checkout-incident-1#message=msg-1)`);
    expect(said(withFileLink(SAID, ROOM, 'msg-1', BOT, FILE), APP)).toContain(`<${APP}/?conversation=conv-checkout-incident-1#message=msg-1|Open the file>`);
  });
  it.each([
    ["a person's message", `${I}/user/jordan`, FILE],
    ['a file of another conversation', BOT, { attachment: { fileKey: 'generated-docs/premium/conv-other/document-1.md' } }],
    ['a file outside the delivered documents', BOT, { attachment: { fileKey: 'attachments/premium/conv-checkout-incident-1/jordan/a.md' } }],
    ['a message with no file', BOT, {}],
  ])('DENY: %s carries none', (_why, sender, metadata) => {
    expect(withFileLink(SAID, ROOM, 'msg-1', sender, metadata as never)).toBe(SAID);
  });
});
