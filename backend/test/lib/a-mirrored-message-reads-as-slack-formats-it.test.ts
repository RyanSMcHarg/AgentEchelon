/**
 * A MIRRORED MESSAGE READS AS SLACK FORMATS IT: an assistant writes Markdown, and Slack shows Markdown's marks as typed (dev,
 * 2026-12-01: an incident's telemetry table and bold labels arrived as raw `|---|` and `**`). The surface says it as Slack's mrkdwn,
 * and the translation writes no `<` or `>`, so a mirrored word is still never a mention or a link.
 */
import { escapeSlack, slackMrkdwn, slackSurface } from '../../lambda/src/lib/client-surface/slack';

const md = (text: string) => slackMrkdwn(escapeSlack(text));

describe('Markdown is said as mrkdwn', () => {
  it('bold, italic and struck text take Slack\'s marks', () => {
    expect(md('**Status:** open, _not_ acked')).toBe('*Status:* open, _not_ acked');
    expect(md('__bold__ and *italic* and ~~gone~~')).toBe('*bold* and _italic_ and ~gone~');
  });

  it('a heading is a bold line, a bullet is a dot, a rule is a line', () => {
    expect(md('## Next steps\n- check the **alarm**\n* page the team\n---')).toBe('*Next steps*\n• check the *alarm*\n• page the team\n───');
  });

  it('a table is a padded code block without its separator row', () => {
    expect(md('| Metric | Value |\n|---|---|\n| Errors | 0 (0%) |\n| Invocations | 187 |')).toBe(
      '```\nMetric       Value\nErrors       0 (0%)\nInvocations  187\n```',
    );
  });

  it('code is said as written, a fence losing its language tag', () => {
    expect(md('run `npm **x**` then\n```ts\nconst a = 2 * 3 * 4;\n```')).toBe('run `npm **x**` then\n```\nconst a = 2 * 3 * 4;\n```');
  });

  it('arithmetic and a lone asterisk are not emphasis', () => {
    expect(md('rate is 5 * 3 * 2 per min')).toBe('rate is 5 * 3 * 2 per min');
  });
});

describe('the translation makes nothing a mention or a link', () => {
  it('DENY: a markup a member or a model wrote stays escaped through every rule', () => {
    const out = md('**<!channel>** ## <@U123>\n| <https://evil|ok> | x |\n|---|---|\n- <!here>');
    expect(out).not.toMatch(/<|>/);
    expect(out).toContain('&lt;!channel&gt;');
  });

  it('a mirrored post carries the translated text in its blocks', () => {
    const r = slackSurface.request!({ op: 'post', channel: 'C0123456789', text: '**Status:** open', author: 'Ops' } as never) as unknown as { form: { blocks: string } };
    expect(JSON.parse(r.form.blocks)[0].text.text).toBe('*Ops*\n*Status:* open');
  });
});
