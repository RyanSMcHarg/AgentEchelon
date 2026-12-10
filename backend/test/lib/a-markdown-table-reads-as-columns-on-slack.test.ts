/**
 * A MARKDOWN TABLE READS AS COLUMNS ON SLACK (dev, 2026-12-03: an incident's telemetry-read table arrived in its Slack channel as raw
 * pipes). Slack's mrkdwn has no table, so the surface says one as a code block whose columns are padded to their widest cell. What this
 * proves:
 *  - a table between paragraphs is its own aligned code block, the paragraphs around it as they were;
 *  - inline Markdown in a cell is said as its words (emphasis, code marks and a link's brackets dropped), so the columns stay aligned;
 *  - a delimiter row of GitHub Flavored Markdown's every form (one dash, alignment colons, no outer pipes) makes a table, and a right or
 *    centred column is aligned so;
 *  - a table that pushes the message past one section's limit is closed at the section's end and opened again in the next, so every
 *    section, and the notification text, reads as balanced mrkdwn;
 *  - a table ends where its rows end: a body row has the header's cell count and outer pipes, and the pipe inside a member's address
 *    (`@<Name|id>`, `.<Name|id>`) is never a cell separator, so a line naming members after a table keeps its Slack mentions;
 *  - pipes that are not a table (a header row with no delimiter row, a delimiter of another column count, a shell pipe) are left alone.
 */
import { SLACK_SECTION_MAX, escapeSlack, sectionTexts, slackMrkdwn, slackSurface } from '../../lambda/src/lib/client-surface/slack';

const md = (text: string) => slackMrkdwn(escapeSlack(text));
const FENCE = '```';
const fences = (t: string) => t.split('\n').filter((l) => l.startsWith(FENCE)).length;

describe('a table is an aligned code block', () => {
  it('between paragraphs, the paragraphs said as before and the table in columns', () => {
    const out = md('**Telemetry** for the last 15 minutes:\n\n| Metric | p50 | p99 |\n|---|---:|---:|\n| Latency (ms) | 120 | 2400 |\n| Errors | 3 | 41 |\n\nThe alarm is **in ALARM**.');
    expect(out).toBe([
      '*Telemetry* for the last 15 minutes:',
      '',
      FENCE,
      'Metric        p50   p99',
      'Latency (ms)  120  2400',
      'Errors          3    41',
      FENCE,
      '',
      'The alarm is *in ALARM*.',
    ].join('\n'));
  });

  it('inline Markdown in a cell is said as its words, so the columns stay aligned', () => {
    const out = md('| Signal | Value |\n|:--|:--|\n| **5xx rate** | `4.2%` |\n| _trend_ | [graph](https://example.com/g?a=1&b=2) |\n| ~~old~~ a \\| b | x |');
    expect(out).toBe([
      FENCE,
      'Signal     Value',
      '5xx rate   4.2%',
      'trend      graph (https://example.com/g?a=1&amp;b=2)',
      'old a | b  x',
      FENCE,
    ].join('\n'));
  });

  it('a centred column is centred', () => {
    expect(md('| Host | State |\n|---|:---:|\n| api | ok |\n| worker | degraded |')).toBe([FENCE, 'Host     State', `api${' '.repeat(8)}ok`, 'worker  degraded', FENCE].join('\n'));
  });

  it('a delimiter row with one dash and no outer pipes still makes a table', () => {
    expect(md('Name | Count\n-|-\nalpha | 1')).toBe(`${FENCE}\nName   Count\nalpha  1\n${FENCE}`);
  });

  it('DENY: a markup a model wrote in a cell stays escaped', () => {
    const out = md('| a | b |\n|---|---|\n| <!channel> | <@U123> |');
    expect(out).not.toMatch(/<|>/);
  });
});

describe('a table past a section\'s limit is split with each section balanced', () => {
  const rows = Array.from({ length: 120 }, (_, i) => `| host-${String(i).padStart(3, '0')}.prod.example | ${i * 7} ms | **ok** |`);
  const text = `Telemetry read:\n\n| Host | Latency | State |\n|---|---|---|\n${rows.join('\n')}\n\nEnd of the read.`;
  const words = md(text);

  it('every section fits, ends on a line, and opens and closes its own code block', () => {
    expect(words.length).toBeGreaterThan(SLACK_SECTION_MAX);
    const parts = sectionTexts(words);
    expect(parts.length).toBeGreaterThan(1);
    for (const p of parts) {
      expect(p.length).toBeLessThanOrEqual(SLACK_SECTION_MAX);
      expect(fences(p) % 2).toBe(0);
    }
    // EVERY ROW IS SAID ONCE, in order, across the sections.
    const said = parts.join('\n').split('\n').filter((l) => l.startsWith('host-'));
    expect(said).toHaveLength(120);
    expect(said[0]).toMatch(/^host-000\.prod\.example  0 ms +ok$/);
    expect(parts.at(-1)).toMatch(/End of the read\.$/);
  });

  it('the posted blocks are those sections, and the notification text is the first, balanced', () => {
    const req = slackSurface.request({ op: 'post', channel: 'C0123456789', text })!;
    const blocks = JSON.parse(req.form.blocks) as Array<{ text: { text: string } }>;
    expect(blocks.map((b) => b.text.text)).toEqual(sectionTexts(words));
    expect(req.form.text).toBe(blocks[0].text.text);
    expect(fences(req.form.text) % 2).toBe(0);
  });

  it('a line too long for any section is cut on whole characters', () => {
    const long = '😀'.repeat(SLACK_SECTION_MAX);
    const parts = sectionTexts(long);
    for (const p of parts) expect(p.length).toBeLessThanOrEqual(SLACK_SECTION_MAX);
    expect(parts.join('')).toBe(long);
  });
});

describe('a table ends where its rows end, and an address is never a cell', () => {
  const TABLE = '| Metric | Value |\n|---|---|\n| Errors | 41 |';
  const NOTE = '@<Jordan Reyes|p-jordan> and .<Ops|b-ops> please look';

  it('a line naming members right after a table stays outside its code block, its addresses said as Slack mentions', () => {
    const req = slackSurface.request({ op: 'post', channel: 'C0123456789', text: `${TABLE}\n${NOTE}`, mentions: [{ id: 'p-jordan', user: 'U0JORDAN' }] })!;
    const text = (JSON.parse(req.form.blocks) as Array<{ text: { text: string } }>)[0].text.text;
    expect(text).toBe([FENCE, 'Metric  Value', 'Errors  41', FENCE, '<@U0JORDAN> and .&lt;Ops|b-ops&gt; please look'].join('\n'));
  });

  it('a body row is a row of the header\'s shape: as many cells, and the outer pipes the header had', () => {
    // FEWER CELLS, OR NO OUTER PIPES WHERE THE HEADER HAD THEM: prose, said as written.
    expect(md(`${TABLE}\nsee a | b`)).toBe(`${FENCE}\nMetric  Value\nErrors  41\n${FENCE}\nsee a | b`);
    expect(md(`${TABLE}\nx | y`)).toBe(`${FENCE}\nMetric  Value\nErrors  41\n${FENCE}\nx | y`);
    // A HEADER WITHOUT OUTER PIPES takes rows without them.
    expect(md('Name | Count\n-|-\nalpha | 1\nbeta | 2')).toBe(`${FENCE}\nName   Count\nalpha  1\nbeta   2\n${FENCE}`);
  });

  it('an address inside a cell keeps its pipe and stays one cell', () => {
    expect(md('| Who | State |\n|---|---|\n| @<Jordan Reyes|p-jordan> | paged |')).toBe([
      FENCE, `${'Who'.padEnd('@<Jordan Reyes|p-jordan>'.length)}  State`, '@&lt;Jordan Reyes|p-jordan&gt;  paged', FENCE,
    ].join('\n'));
  });
});

describe('a post and its edit cut the words into sections once', () => {
  it('the notification text is the first section, the blocks every section, and a join button after them', () => {
    const src = require('fs').readFileSync(require('path').join(__dirname, '..', '..', 'lambda', 'src', 'lib', 'client-surface', 'slack.ts'), 'utf8') as string;
    expect(src.match(/sectionsOf\(/g)?.length).toBe(3); // its definition, `sectionTexts` and `messageForm`
    expect(src.match(/sectionTexts\(/g)?.length).toBe(1); // its definition alone
    expect(src).not.toMatch(/JSON\.parse\(blocks\)/);
    const req = slackSurface.request({ op: 'update', channel: 'C0123456789', messageRef: '1800000000.000100', text: 'Status' })!;
    expect(req.form.text).toBe('Status');
    expect(JSON.parse(req.form.blocks)).toEqual([{ type: 'section', text: expect.objectContaining({ text: 'Status' }) }]);
  });
});

describe('pipes that are not a table are left alone', () => {
  it('a header row with no delimiter row, a delimiter of another column count, and a shell pipe', () => {
    expect(md('| just | pipes |\nno table here')).toBe('| just | pipes |\nno table here');
    expect(md('| a | b |\n|---|\n| c | d |')).toBe('| a | b |\n|---|\n| c | d |');
    expect(md('run `ps aux | grep node` and a | b')).toBe('run `ps aux | grep node` and a | b');
    // A RULE IS NOT A DELIMITER ROW: a line of dashes after a line with a pipe is still a rule.
    expect(md('a | b\n---')).toBe('a | b\n───');
  });
});
