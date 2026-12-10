/**
 * THE SLACK ADAPTER OF THE CLIENT-SURFACE LAYER (integrated edition PLAN, Phase 4a): Slack's Web API calls on its one origin, its
 * answers, its interactions and how a Slack account is keyed. Everything else is the layer's (`surface.ts`).
 *
 * Every call is a form POST to `https://slack.com/api/<method>` built from the call's ids and text alone; the connector's bot token
 * is added by its sender, which alone holds it. Links and media never unfurl, so a mirrored message fetches nothing on anyone's
 * behalf. A card is a Block Kit message whose buttons carry the task, the state the card showed and the choice, which the press
 * hands back to the same transition check the chat app's card uses.
 */
import { slackSubjectOf } from '../connectors/slack-keys.js';
import { slackHints, verifySlackDelivery, type SlackDeliveryKind } from '../connectors/slack-delivery.js';
import { CONVERSATION_REF, isDocumentLink, SURFACE_CONNECTOR_ID, declaredJoinLink, declaredLink, type SurfaceJoin, type SurfaceSaidLinks, SURFACE_PENDING_ID, modalMetaFrom, type SurfaceAdapter, type SurfaceAnswer, type SurfaceCall, type SurfaceChange, type SurfaceHomeOpened, type SurfaceInbound, type SurfaceInteraction, type SurfaceJoined, type SurfaceLink, type SurfaceMention, type SurfaceModal, type SurfaceRequest, type SurfacePartLayout } from './surface.js';
import { FORM_FIELD_NAME, MAX_FORM_TEXT } from '../task-step.js';
import { wholeCodePoints } from '../chime/send.js';
import { RECORD_LINK } from '../connector-fact-record.js';

const SLACK_ID = /^[A-Z0-9]{2,32}$/;
const SLACK_TS = /^\d{9,11}\.\d{1,6}$/;
const EVENT_ID = /^Ev[A-Z0-9]{4,40}$/;
/** The longest text the extractor returns; the vend refuses anything longer. */
export const SLACK_TEXT_MAX = 40_000;

/**
 * A VERIFIED EVENTS API BODY'S MESSAGE FROM A PERSON: an `event_callback` with an `event_id`, a plain `message` (no subtype, no bot)
 * with its user, its channel and its `ts`, and the user's own workspace where Slack Connect names one. Anything else is refused,
 * by the reason the vend counts.
 */
function messageOf(raw: string): SurfaceInbound | { refused: string } {
  let body: Record<string, unknown>;
  try {
    body = obj(JSON.parse(raw));
  } catch {
    return { refused: 'unreadable' };
  }
  if (body.type === 'url_verification') return { refused: 'url-verification-on-queue' };
  if (body.type !== 'event_callback') return { refused: 'unreadable' };
  const teamId = str(body.team_id);
  const appId = str(body.api_app_id);
  const event = obj(body.event);
  if (!(typeof body.event_id === 'string' && EVENT_ID.test(body.event_id))) return { refused: 'no-event-id' };
  const userId = SLACK_ID.test(str(event.user)) ? str(event.user) : '';
  const channelId = SLACK_ID.test(str(event.channel)) ? str(event.channel) : '';
  if (event.type !== 'message' || event.subtype !== undefined || event.bot_id !== undefined || !userId || !channelId) return { refused: 'not-a-person-message' };
  const messageTs = SLACK_TS.test(str(event.ts)) ? str(event.ts) : '';
  if (!messageTs) return { refused: 'no-message-ts' };
  // THE USER'S OWN WORKSPACE: a Slack Connect channel delivers another organization's user under this workspace's `team_id`.
  if (event.user_team !== undefined && !(typeof event.user_team === 'string' && SLACK_ID.test(event.user_team))) return { refused: 'undeclared-workspace' };
  const userTeam = typeof event.user_team === 'string' ? event.user_team : teamId;
  const threadTs = SLACK_TS.test(str(event.thread_ts)) && str(event.thread_ts) !== messageTs ? str(event.thread_ts) : '';
  return { teamId, appId, userTeam, userId, channelId, messageTs, ...(threadTs ? { threadTs } : {}) };
}

/** A plain message's `event.text`, as Slack sent it, read in the extractor alone; anything else is null. */
function textOf(kind: string, raw: string): string | null {
  if (kind !== 'events' || raw.length > 200_000) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const e = (parsed as { event?: { type?: unknown; subtype?: unknown; text?: unknown; message?: { text?: unknown } } } | null)?.event;
  // AN EDIT'S WORDS are the edited message's.
  const text = e?.subtype === 'message_changed' ? e.message?.text : e?.text;
  if (!e || e.type !== 'message' || typeof text !== 'string') return null;
  return text.length <= SLACK_TEXT_MAX ? text : null;
}
const TASK_ID = /^[A-Za-z0-9_.:#-]{1,128}$/;
const TOKEN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/** The action ids a card and the app's link button carry. */
export const SLACK_CARD_ACTION = 'ae-task-choice';
export const SLACK_LINK_ACTION = 'ae-link-account';
/** The app home's button for one vendor (`<action>-<connector id>`, its value the connector id), and a pending vendor link's two. */
export const SLACK_VENDOR_CONNECT_ACTION = 'ae-vendor-connect';
export const SLACK_VENDOR_CONFIRM_ACTION = 'ae-vendor-link-confirm';
export const SLACK_VENDOR_DISCARD_ACTION = 'ae-vendor-link-discard';

/** A card's open button, for a card with a form or a document, and the modal it opens. */
export const SLACK_CARD_OPEN_ACTION = 'ae-task-open';
export const SLACK_CARD_MODAL = 'ae-task-modal';
/** A modal's link button to the card in the chat app: Slack opens its URL, and the press that also arrives is answered with nothing. */
export const SLACK_MODAL_OPEN_LINK = 'ae-open-in-app';
const TRIGGER_ID = /^[0-9]{1,20}\.[0-9]{1,20}\.[0-9a-f]{8,64}$/;
const VIEW_ID = /^V[A-Z0-9]{2,32}$/;
/**
 * A CHANNEL BOOKMARK'S ID, as Slack answers it: an opaque token, held only to what is safe to store and send back (at most 64
 * characters, no whitespace and no control character). Slack documents no format, so an id is never refused for its shape.
 */
const BOOKMARK_ID = /^[^\s\u0000-\u001f\u007f]{1,64}$/;
/** The shape Slack's reference shows (`Bk033XFJ9BTJ`): an id of another shape is logged, and recorded all the same. */
const BOOKMARK_ID_AS_DOCUMENTED = /^Bk[A-Z0-9]{4,30}$/;

const quiet = { unfurl_links: 'false', unfurl_media: 'false' };
/**
 * A MESSAGE'S TEXT IS NEVER PARSED FOR MENTIONS: `parse: 'none'` and no `link_names` on every call that says text, and every mrkdwn
 * text object `verbatim` (`mrkdwn`), so a plain `@channel`, `@here` or `@everyone` a member or an assistant wrote is said as written
 * and notifies no one. Escaping (`escapeSlack`) covers the bracketed forms; this covers the bare words Slack would parse.
 */
const inert = { parse: 'none', link_names: 'false' };
/** A mrkdwn text object Slack reads verbatim: no mention, channel name or bare URL in it is parsed. */
const mrkdwn = (text: string) => ({ type: 'mrkdwn', text, verbatim: true });

/**
 * TEXT AS SLACK READS IT, INERT: `&`, `<` and `>` escaped as Slack documents, so no mirrored word is a mention, a workspace-wide ping
 * (`<!channel>`, `<!here>`), a user (`<@U...>`) or a link whose label hides its target; a URL stays visible as itself.
 */
export const escapeSlack = (text: string): string => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** A member address (`@<Name|id>`) as it reads once escaped: `@&lt;Name|id&gt;`, with no `<` or `>` of its own inside. */
const ESCAPED_ADDRESS = /@&lt;((?:(?!&lt;|&gt;)[^\n]){1,640}?)&gt;/g;
const unescapeSlack = (text: string): string => text.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

/**
 * EACH MEMBER ADDRESS IN ALREADY ESCAPED TEXT, SAID AS SLACK SAYS ONE. An address the conversation's composer wrote (`@<Name|id>`,
 * `delimitedMentionTokens`) whose id the layer resolved to a Slack user (`mentions`, read from the platform's own records: a linked
 * person's account, an assistant's app's own user) becomes Slack's own mention, `<@U...>`; any other address, one with no id, or one
 * whose id names nobody on this surface, becomes its name alone, with no `@`, so it addresses nobody here. This runs AFTER the text is
 * escaped (`escapeSlack`), and the only markup it writes is `<@` + a user id the call carries (held to Slack's user id shape by
 * `surfaceCallMisfit`) + `>`: nothing a member wrote becomes a mention, a `<!channel>` or a link.
 *
 * WHY THE MENTION RENDERS UNDER `parse: 'none'` AND `verbatim`: Slack's `chat.postMessage` reference ("Formatting messages") says
 * "Set parse to none to remove the hyperlinks" and "By default, or when parse is set to none, mrkdwn formatting is implemented"; its
 * text composition object reference says of `verbatim`: "When set to true, Slack will continue to process all markdown formatting and
 * manual parsing strings, but it won't modify any plain-text content". `<@U...>` is that manual mention syntax ("Formatting text for
 * app surfaces", "Mentioning users"), so it notifies its user, while a bare `@name` stays inert as before.
 */
function saidMentions(escaped: string, mentions: ReadonlyArray<SurfaceMention> | undefined): string {
  const users = new Map((mentions ?? []).filter((x) => SLACK_USER_ID.test(x.user)).map((x) => [x.id, x.user] as const));
  return escaped.replace(ESCAPED_ADDRESS, (all, inner: string) => {
    const raw = unescapeSlack(inner);
    if (raw.length > 128) return all;
    const cut = raw.lastIndexOf('|');
    const hasId = cut > 0 && cut < raw.length - 1;
    const user = hasId ? users.get(raw.slice(cut + 1)) : undefined;
    if (user) return `<@${user}>`;
    return escapeSlack(hasId ? raw.slice(0, cut) : raw);
  });
}
const SLACK_USER_ID = /^[UW][A-Z0-9]{2,31}$/;
/** A chat app link relative to the app: a conversation, with a view or a message or task it focuses where it names one. */
const APP_RELATIVE_LINK = /^\?conversation=[A-Za-z0-9._:%-]{1,200}(?:&view=[a-z]{1,20})?(?:#(?:message|task)=[A-Za-z0-9._:%-]{1,200})?$/;

/**
 * A table's delimiter row, as GitHub Flavored Markdown writes one: one or more dashes per column, each with an optional `:` for its
 * alignment, between pipes, with at least one pipe (so a rule, `---`, is never one).
 */
const TABLE_SEPARATOR = /^\s*(?=[^\n]*\|)\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;
/** A line that may be a table's row: it holds a pipe that is not escaped. */
const TABLE_ROW = /(^|[^\\])\|/;
/**
 * A MEMBER OR PRIVATE ADDRESS (`@<Name|id>`, `.<Name|id>`) as it reads once escaped. Its pipe separates its name from its id and is
 * never a table's cell separator, so it is masked (`ADDRESS_PIPE`) before a line is read as a row and said as a pipe again after.
 */
const ESCAPED_ADDRESS_TOKEN = /[@.]&lt;(?:(?!&lt;|&gt;)[^\n]){1,640}?&gt;/g;
const ADDRESS_PIPE = '\u0001';
const maskAddressPipes = (line: string): string => line.split(ADDRESS_PIPE).join('').replace(ESCAPED_ADDRESS_TOKEN, (t) => t.replace(/\|/g, ADDRESS_PIPE));
const unmaskAddressPipes = (text: string): string => text.split(ADDRESS_PIPE).join('|');
/** A row's cells: split on its pipes that are not escaped, its outer pipes dropped, an escaped pipe said as a pipe. */
const cellsOf = (row: string): string[] => row.trim().replace(/^\|/, '').replace(/(^|[^\\])\|$/, '$1').split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'));
/** Whether a row opens and closes with a pipe of its own (one that is not escaped). */
const rowEdges = (row: string) => ({ opens: row.trim().startsWith('|'), closes: /(^|[^\\])\|$/.test(row.trim()) });
/**
 * WHETHER A LINE IS A BODY ROW OF THE TABLE THIS HEADER OPENS: it holds a pipe outside any address, as many cells as the header, and
 * an outer pipe on each side the header had one. A line of prose after the table, one naming a member included, is never pulled in.
 */
const rowOfTable = (row: string, header: string): boolean => {
  if (!row.trim() || !TABLE_ROW.test(row) || cellsOf(row).length !== cellsOf(header).length) return false;
  const h = rowEdges(header);
  const r = rowEdges(row);
  return (!h.opens || r.opens) && (!h.closes || r.closes);
};
/** How a delimiter row aligns each column: `---:` right, `:---:` centre, anything else left. */
const alignsOf = (separator: string): Array<'left' | 'right' | 'center'> =>
  cellsOf(separator).map((c) => (c.endsWith(':') ? (c.startsWith(':') ? 'center' : 'right') : 'left'));

/**
 * A CELL'S WORDS AS A CODE BLOCK SAYS THEM: a code block shows its marks as typed, so inline Markdown is said as its words: emphasis and
 * code marks dropped, and a link as its label with its address after it in brackets.
 */
const plainCell = (cell: string): string => cell
  .replace(/\[([^\]\n]{1,200})\]\(([^)\s]{1,500})\)/g, '$1 ($2)')
  .replace(/`/g, '')
  .replace(/\*\*(?=\S)([^*\n]+?)\*\*/g, '$1').replace(/__(?=\S)([^_\n]+?)__/g, '$1')
  .replace(/(^|[^*\w])\*(?=\S)([^*\n]+?)\*(?!\w)/g, '$1$2').replace(/(^|[^_\w])_(?=\S)([^_\n]+?)_(?!\w)/g, '$1$2')
  .replace(/~~(?=\S)([^~\n]+?)~~/g, '$1');

/**
 * A MARKDOWN TABLE AS SLACK SHOWS ONE: a code block, its rows aligned in columns, each padded to its widest cell (measured as read,
 * `&amp;` as one character) and aligned as the delimiter row says, the delimiter row itself dropped. Slack's `table` block is not
 * used: a message's text arrives as mrkdwn sections, and a code block is said by every Slack client and in a notification's text alike.
 */
function tableAsBlock(header: string, separator: string, body: string[]): string {
  const aligns = alignsOf(separator);
  const cells = [header, ...body].map((r) => cellsOf(r).map((c) => unmaskAddressPipes(plainCell(c))));
  const columns = Math.max(...cells.map((r) => r.length));
  const width = (c: string) => [...unescapeSlack(c)].length;
  const widths = Array.from({ length: columns }, (_, i) => Math.max(0, ...cells.map((r) => width(r[i] ?? ''))));
  const pad = (c: string, i: number) => {
    const gap = widths[i] - width(c);
    if (aligns[i] === 'right') return ' '.repeat(gap) + c;
    if (aligns[i] === 'center') return ' '.repeat(Math.floor(gap / 2)) + c + ' '.repeat(gap - Math.floor(gap / 2));
    return c + ' '.repeat(gap);
  };
  return '```\n' + cells.map((row) => Array.from({ length: columns }, (_, i) => pad(row[i] ?? '', i)).join('  ').trimEnd()).join('\n') + '\n```';
}

/** Inline Markdown emphasis as Slack's mrkdwn, outside code: `**b**`/`__b__` bold, `*i*` italic, `~~s~~` struck. */
function inlineMrkdwn(text: string): string {
  return text.split(/(`[^`\n]+`)/).map((part, i) => {
    if (i % 2 === 1) return part;
    const BOLD = '\u0000';
    return part
      .replace(/\*\*(?=\S)([^*\n]+?)\*\*/g, `${BOLD}$1${BOLD}`)
      .replace(/__(?=\S)([^_\n]+?)__/g, `${BOLD}$1${BOLD}`)
      .replace(/(^|[^*\w])\*(?=\S)([^*\n]+?)\*(?!\w)/g, '$1_$2_')
      .replace(/~~(?=\S)([^~\n]+?)~~/g, '~$1~')
      .split(BOLD).join('*');
  }).join('');
}

/**
 * MARKDOWN AS SLACK READS IT (mrkdwn): an assistant writes Markdown, which Slack shows as its raw marks. Run on text already escaped
 * (`escapeSlack`), and it writes only `*`, `_`, `~`, `•` and backticks, never `<` or `>`, so nothing it makes is a mention or a link and
 * the escaping's guarantee holds. Fenced code is said as written, its language tag dropped (Slack shows it as text); a heading is a bold
 * line; a bullet is `•`; a table is a padded code block (`tableAsBlock`).
 */
export function slackMrkdwn(escaped: string): string {
  const lines = escaped.split('\n');
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = /^\s*```/.exec(line);
    if (fence) {
      const end = lines.findIndex((l, j) => j > i && /^\s*```\s*$/.test(l));
      if (end > i) { out.push('```', ...lines.slice(i + 1, end), '```'); i = end; continue; }
    }
    // A TABLE: a header row, then a delimiter row of as many columns, then the rows that follow while each is a row of that table
    // (`rowOfTable`). A pipe inside an address is never a cell separator, and pipes in any other line are said as written.
    const header = maskAddressPipes(line);
    if (TABLE_ROW.test(header) && i + 1 < lines.length && TABLE_SEPARATOR.test(lines[i + 1]) && cellsOf(header).length === cellsOf(lines[i + 1]).length) {
      let j = i + 2;
      while (j < lines.length && rowOfTable(maskAddressPipes(lines[j]), header)) j++;
      out.push(tableAsBlock(header, lines[i + 1], lines.slice(i + 2, j).map(maskAddressPipes)));
      i = j - 1;
      continue;
    }
    const heading = /^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
    if (heading) { out.push(`*${inlineMrkdwn(heading[1]).replace(/\*/g, '')}*`); continue; }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { out.push('───'); continue; }
    const bullet = /^(\s*)[-*+]\s+(.*)$/.exec(line);
    if (bullet) { out.push(`${bullet[1]}• ${inlineMrkdwn(bullet[2])}`); continue; }
    out.push(inlineMrkdwn(line));
  }
  return out.join('\n');
}

/**
 * A mirrored message as Slack shows it: who said it, in bold, on its own line, then what they said, each escaped. A platform link to
 * another conversation that the layer resolved to that conversation's bound channel (`links`, its workspace and channel) opens the
 * channel: the markdown link whose target is exactly that platform link becomes Slack's own mention of the channel (`<#C...>`), which
 * Slack says as the channel's name in its channel style, so it reads apart from a link to a record and names where it goes. Its channel
 * id is the binding's, held to Slack's id shape (`surfaceCallMisfit`), never the text's. Nothing else in the text becomes a link.
 */
const said = (call: { text: string; author?: string; links?: ReadonlyArray<SurfaceLink>; markdownLinks?: true; mentions?: ReadonlyArray<SurfaceMention> }, declared?: SurfaceSaidLinks): string => {
  let text = slackMrkdwn(escapeSlack(call.text));
  for (const l of call.links ?? []) {
    const url = slackChannelLink(l.teamId, l.channelId);
    if (!SLACK_CHANNEL_LINK.test(url) || !CONVERSATION_REF.test(l.ref)) continue;
    text = text.replace(/\[([^\]\n]{1,200})\]\(([^)\s]{1,160})\)/g, (all, _label: string, target: string) => (target === l.ref ? `<#${l.channelId}>` : all));
  }
  // AN ASSISTANT'S MARKDOWN LINK (a template's meeting card, a status message's record link) becomes Slack's own link, where its target
  // is the one safe link shape a status message holds (`RECORD_LINK`: https, bounded, nothing that closes the link or opens markup) and a
  // link the deployment declares (`declaredLink`: a declared vendor's own shape, or the chat app's own origin). Any other such link an
  // assistant writes is said as its label with its full address beside it, so no label hides where it goes. The text is escaped already,
  // so the target is read back as written; anything else stays as the person or the model wrote it.
  if (call.markdownLinks) {
    text = text.replace(/\[([^\]\n]{1,200})\]\((https:\/\/[^)\s]{1,600})\)/g, (all, label: string, escaped: string) => {
      const target = escaped.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
      if (!RECORD_LINK.test(target)) return all;
      return declaredLink(target, declared) ? `<${escaped}|${label.replace(/[|>]/g, ' ')}>` : `${label} (${escaped})`;
    });
    // A LINK RELATIVE TO THE CHAT APP (`?conversation=<id>`, with a view or a message where it names one) that no binding said as its
    // Slack channel above opens the chat app: the declared app origin (`declared.appUrl`, https alone) before it, or its label alone.
    text = text.replace(/\[([^\]\n]{1,200})\]\((\?conversation=[^)\s]{1,300})\)/g, (all, label: string, escaped: string) => {
      const target = escaped.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
      if (!APP_RELATIVE_LINK.test(target)) return all;
      const base = declared?.appUrl && /^https:\/\/[^\s<>|]+$/.test(declared.appUrl) ? declared.appUrl.replace(/\/+$/, '') : '';
      return base ? `<${base}/${escaped}|${label.replace(/[|>]/g, ' ')}>` : label;
    });
  }
  text = saidMentions(text, call.mentions);
  return call.author ? `*${escapeSlack(call.author.replace(/[*_~`]/g, ' ').trim())}*\n${text}` : text;
};

/** Slack's https deep link to one channel in one workspace (Slack, "Deep linking into Slack": `app_redirect`). */
const SLACK_CHANNEL_LINK = /^https:\/\/slack\.com\/app_redirect\?channel=[CG][A-Z0-9]{2,31}&team=[TE][A-Z0-9]{2,31}$/;
export const slackChannelLink = (teamId: string, channelId: string): string => `https://slack.com/app_redirect?channel=${channelId}&team=${teamId}`;

/** One Slack section block holds at most this much text (UNVERIFIED against Slack at build). */
export const SLACK_SECTION_MAX = 3000;
/** One Slack message holds at most this much text (UNVERIFIED against Slack at build), well inside its 50 blocks. */
export const SLACK_MESSAGE_MAX = 39_000;

/** The first `max` characters of a text, ending on a whole character. */
const whole = (text: string, max: number): string => text.slice(0, wholeCodePoints(text, Math.min(max, text.length)));

const FENCE = '```';
/**
 * A MESSAGE'S TEXT IN SECTIONS of at most `max` characters, at most 50: each section ends at a line's end where the line fits, and on a
 * whole character where it does not, so a surrogate pair is never split between two. A code block (a table above all) that runs past a
 * section's end is closed there and opened again at the next section's start, so each section reads as its own mrkdwn.
 */
export function sectionTexts(text: string, max = SLACK_SECTION_MAX): string[] {
  return sectionsOf(text, max).sections;
}

/**
 * A MESSAGE'S SECTIONS (`sectionTexts`), and how each one joins the next, so the words read back are the words written: `fence` names
 * each section whose code block the cut closed and the next opened again, and `glue` each section whose last line the next continues.
 */
export function sectionsOf(text: string, max = SLACK_SECTION_MAX): { sections: string[]; fence: number[]; glue: number[] } {
  const out: string[] = [];
  const fence: number[] = [];
  const glue: number[] = [];
  // ROOM IS KEPT FOR A CLOSING FENCE on every section.
  const room = max - (FENCE.length + 1);
  let cur = '';
  let open = false;
  const flush = (midLine: boolean) => {
    if (open) fence.push(out.length);
    if (midLine) glue.push(out.length);
    out.push(open ? `${cur}\n${FENCE}` : cur);
    cur = open ? FENCE : '';
  };
  for (const full of text.split('\n')) {
    let line = full;
    let placed = false;
    while (!placed && out.length < 50) {
      const sep = cur ? '\n' : '';
      const space = room - cur.length - sep.length;
      if (line.length <= space) { cur += sep + line; placed = true; break; }
      // A LINE THAT DOES NOT FIT starts a new section; one too long for any section is cut on whole characters.
      if (cur && cur !== FENCE) { flush(false); continue; }
      const n = wholeCodePoints(line, Math.max(1, space)) || 1;
      cur += sep + line.slice(0, n);
      line = line.slice(n);
      flush(true);
    }
    if (/^\s*```/.test(full)) open = !open;
  }
  if (cur && cur !== FENCE && out.length < 50) out.push(cur);
  // A JOIN NAMED PAST THE LAST SECTION (the cap reached) joins nothing.
  const within = (i: number) => i < out.length - 1;
  return { sections: out.length ? out : [''], fence: fence.filter(within), glue: glue.filter(within) };
}
/**
 * A CALL'S JOIN BUTTON: one primary button that opens the call's join link in the presser's browser. Built only for a join link the
 * deployment declares (`declaredJoinLink`); any other link makes no button.
 */
const joinBlock = (join: SurfaceJoin | undefined, declared?: SurfaceSaidLinks) => (join && declaredJoinLink(join.url, declared)
  ? { type: 'actions', block_id: 'ae-join', elements: [{ type: 'button', action_id: 'ae-join-open', style: 'primary', url: join.url, text: { type: 'plain_text', text: join.label } }] }
  : undefined);
/**
 * A MESSAGE'S POST OR EDIT, from its words cut into sections once (`sectionTexts`): the notification text is the first section, and the
 * blocks are each section, so a long one reads whole and an update replaces a card's buttons, then its join button where it starts a
 * call, within Slack's 50 blocks.
 */
const messageForm = (words: string, join: ReturnType<typeof joinBlock>, layout?: SurfacePartLayout): { text: string; blocks: string; metadata?: string } => {
  const { sections, fence, glue } = sectionsOf(words);
  const blocks: unknown[] = sections.filter((t) => t).map((t) => ({ type: 'section', text: mrkdwn(t) }));
  // HOW THE WORDS ARE LAID OUT, in the message's own metadata, which the app reads back with them (`read`): each value a short list of
  // numbers, and no words.
  const payload = {
    ...(fence.length ? { fence: fence.join(',') } : {}),
    ...(glue.length ? { glue: glue.join(',') } : {}),
    ...(layout?.parts.length ? { parts: layout.parts.map(([n, len]) => `${n}:${len}`).join(',') } : {}),
    ...(layout?.full ? { full: '1' } : {}),
  };
  return {
    text: sections[0], blocks: JSON.stringify(join ? [...blocks.slice(0, 49), join] : blocks),
    ...(Object.keys(payload).length ? { metadata: JSON.stringify({ event_type: SAID_EVENT, event_payload: payload }) } : {}),
  };
};

/** The event type of the metadata a message's layout is written in (`messageForm`). */
const SAID_EVENT = 'ae_said';
/** A list of section indexes, as the layout writes it. */
const indexesOf = (v: unknown): Set<number> => new Set(typeof v === 'string' && /^\d{1,2}(,\d{1,2}){0,49}$/.test(v) ? v.split(',').map(Number) : []);
/** A list of parts and their lengths, as the layout writes it, or undefined for any other value. */
const partsOf = (v: unknown): Array<[number, number]> | undefined =>
  (typeof v === 'string' && /^\d{1,4}:\d{1,6}(,\d{1,4}:\d{1,6}){0,999}$/.test(v) ? v.split(',').map((p) => p.split(':').map(Number) as [number, number]) : undefined);

/**
 * A MESSAGE'S WORDS AS THIS APP SAID THEM: its sections' mrkdwn rejoined as its layout says they were cut (`sectionsOf`), or its `text`
 * where it holds no section. A button block (a call's join) is not words and is left out.
 */
function shownWords(message: Record<string, unknown>, fence: Set<number>, glue: Set<number>): string {
  const sections = (Array.isArray(message.blocks) ? message.blocks : []).map(obj)
    .filter((x) => str(x.type) === 'section').map((x) => str(obj(x.text).text)).filter(Boolean);
  if (!sections.length) return str(message.text);
  let words = sections[0];
  for (let i = 1; i < sections.length; i++) {
    const closed = fence.has(i - 1);
    const before = closed && words.endsWith(`\n${FENCE}`) ? words.slice(0, -(FENCE.length + 1)) : words;
    const next = closed && sections[i].startsWith(`${FENCE}\n`) ? sections[i].slice(FENCE.length + 1) : sections[i];
    words = `${before}${glue.has(i - 1) ? '' : '\n'}${next}`;
  }
  return words;
}

/** One part of a response rendered as any assistant's text, for a message the sender lays out part by part (`append`). */
const partWords = (part: { text: string; author?: string; markdownLinks?: true }, links?: SurfaceSaidLinks): string => said(part, links);

/** The app's link button, labelled from its template. */
const signInBlock = (label: string) => ({ type: 'actions', elements: [{ type: 'button', action_id: SLACK_LINK_ACTION, style: 'primary', text: { type: 'plain_text', text: label } }] });


function request(call: SurfaceCall, declared?: SurfaceSaidLinks): SurfaceRequest | undefined {
  switch (call.op) {
    case 'post': {
      // A CALL'S START is its own card: its words, then the primary Join button.
      return { path: '/api/chat.postMessage', form: { channel: call.channel, ...messageForm(said(call, declared), joinBlock(call.join, declared)), ...(call.thread ? { thread_ts: call.thread } : {}), ...quiet, ...inert } };
    }
    // A MESSAGE THIS APP POSTED, read back by its own ts with its metadata (its layout): in a thread from the thread's replies, at the
    // top level from the channel's history, each bounded to that one ts (Slack's `oldest`, `latest` and `inclusive`).
    case 'read': {
      const one = { channel: call.channel, oldest: call.messageRef, latest: call.messageRef, inclusive: 'true', include_all_metadata: 'true' };
      return call.thread
        ? { path: '/api/conversations.replies', form: { ...one, ts: call.thread, limit: '2' } }
        : { path: '/api/conversations.history', form: { ...one, limit: '1' } };
    }
    case 'update-said': {
      return { path: '/api/chat.update', form: { channel: call.channel, ts: call.messageRef, ...messageForm(call.said, undefined, call.layout), ...inert } };
    }
    case 'post-said': {
      return { path: '/api/chat.postMessage', form: { channel: call.channel, thread_ts: call.thread, ...messageForm(call.said, undefined, call.layout), ...quiet, ...inert } };
    }
    case 'update': {
      return { path: '/api/chat.update', form: { channel: call.channel, ts: call.messageRef, ...messageForm(said(call, declared), joinBlock(call.join, declared)), ...inert } };
    }
    case 'delete':
      return { path: '/api/chat.delete', form: { channel: call.channel, ts: call.messageRef } };
    case 'ephemeral': {
      const text = call.link ? `${escapeSlack(call.text)} <${call.link}>` : escapeSlack(call.text);
      return { path: '/api/chat.postEphemeral', form: { channel: call.channel, user: call.user, text, ...inert, ...(call.thread ? { thread_ts: call.thread } : {}), ...(call.signIn ? { blocks: JSON.stringify([{ type: 'section', text: mrkdwn(text) }, signInBlock(call.signIn)]) } : {}) } };
    }
    case 'private-thread': {
      // A USER ID AS THE CHANNEL posts into the app's own direct message with that user, which only they and the app read.
      const text = call.channelRef ? `${escapeSlack(call.text)} <#${call.channelRef}>` : escapeSlack(call.text);
      // A VENDOR LINK OFFER'S BUTTON opens its URL in the presser's browser; the URL is never in the message's words.
      const offer = call.offer ? { type: 'actions', elements: [{ type: 'button', action_id: 'ae-vendor-offer-open', style: 'primary', url: call.offer.url, text: { type: 'plain_text', text: call.offer.label } }] } : undefined;
      // A RING'S BUTTON opens the call's join link, as the call's card in the channel does.
      const join = joinBlock(call.join, declared);
      const extra = [...(call.signIn ? [signInBlock(call.signIn)] : []), ...(offer ? [offer] : []), ...(join ? [join] : [])];
      return { path: '/api/chat.postMessage', form: { channel: call.user, text, ...(extra.length ? { blocks: JSON.stringify([{ type: 'section', text: mrkdwn(text) }, ...extra]) } : {}), ...quiet, ...inert } };
    }
    case 'link-confirm': {
      // THE ACCOUNT THE VENDOR NAMED IS PLAIN TEXT: nothing a vendor's display name carries is markup, a mention or a link.
      const value = JSON.stringify({ p: call.pending, k: call.connector });
      const blocks = [
        { type: 'section', text: { type: 'plain_text', text: call.text } },
        {
          type: 'actions', block_id: 'ae-vendor-link',
          elements: [
            { type: 'button', action_id: SLACK_VENDOR_CONFIRM_ACTION, style: 'primary', value, text: { type: 'plain_text', text: call.confirm } },
            { type: 'button', action_id: SLACK_VENDOR_DISCARD_ACTION, value, text: { type: 'plain_text', text: call.discard } },
          ],
        },
      ];
      return { path: '/api/chat.postMessage', form: { channel: call.user, text: escapeSlack(call.text), blocks: JSON.stringify(blocks), ...quiet, ...inert } };
    }
    case 'create-channel':
      return { path: '/api/conversations.create', form: { name: call.name, is_private: 'true' } };
    case 'whoami':
      return { path: '/api/auth.test', form: {} };
    case 'info':
      return { path: '/api/conversations.info', form: { channel: call.channel } };
    case 'user-info':
      return { path: '/api/users.info', form: { user: call.user } };
    case 'permalink':
      return { path: '/api/chat.getPermalink', form: { channel: call.channel, message_ts: call.messageRef } };
    // THE CONVERSATION'S STATUS MESSAGE, PINNED (`pins:write`): the one message the sender confirmed is that conversation's status.
    case 'pin':
      return { path: '/api/pins.add', form: { channel: call.channel, timestamp: call.messageRef } };
    // A CHANNEL BOOKMARK BESIDE THE STATUS MESSAGE (`bookmarks:write`): Slack's `bookmarks.add`, `bookmarks.edit` and `bookmarks.remove`,
    // each by the channel and the bookmark's own id. The dashboard's app-relative link is said under the declared app origin, as a said
    // link is; with no origin declared, there is no dashboard bookmark.
    case 'bookmark': {
      if (call.action === 'remove') return { path: '/api/bookmarks.remove', form: { channel_id: call.channel, bookmark_id: call.bookmark! } };
      const base = declared?.appUrl && /^https:\/\/[^\s<>|]+$/.test(declared.appUrl) ? declared.appUrl.replace(/\/+$/, '') : '';
      const link = call.url!.startsWith('?') ? (base ? `${base}/${call.url}` : '') : call.url!;
      if (!link) return undefined;
      return call.action === 'add'
        ? { path: '/api/bookmarks.add', form: { channel_id: call.channel, title: call.title!, type: 'link', link } }
        : { path: '/api/bookmarks.edit', form: { channel_id: call.channel, bookmark_id: call.bookmark!, title: call.title!, link } };
    }
    case 'home': {
      const blocks: unknown[] = [{ type: 'section', text: { type: 'plain_text', text: call.home.text } }];
      if (call.home.signIn) blocks.push(signInBlock(call.home.signIn));
      if (call.home.open) blocks.push({ type: 'actions', elements: [{ type: 'button', action_id: 'ae-open-account', url: call.home.open.url, text: { type: 'plain_text', text: call.home.open.label } }] });
      // ONE BUTTON PER VENDOR THE MEMBER MAY LINK HERE: its press is a signed interaction naming the connector, decided by the vend.
      if (call.home.connect?.length) {
        blocks.push({ type: 'actions', block_id: 'ae-vendor-connect', elements: call.home.connect.map((x) => ({ type: 'button', action_id: `${SLACK_VENDOR_CONNECT_ACTION}-${x.connector}`, value: x.connector, text: { type: 'plain_text', text: x.label } })) });
      }
      return { path: '/api/views.publish', form: { user_id: call.user, view: JSON.stringify({ type: 'home', blocks }) } };
    }
    case 'invite':
      return { path: '/api/conversations.invite', form: { channel: call.channel, users: call.user } };
    case 'remove':
      return { path: '/api/conversations.kick', form: { channel: call.channel, user: call.user } };
    case 'members':
      return { path: '/api/conversations.members', form: { channel: call.channel, limit: '1000' } };
    case 'card': {
      const blocks = [
        // A CARD'S TITLE IS SAID AS ANY MIRRORED MESSAGE IS: escaped, then its Markdown as mrkdwn, so nothing in it is a mention or a link.
        { type: 'section', text: mrkdwn(whole(slackMrkdwn(escapeSlack(call.card.title)), SLACK_SECTION_MAX)) },
        // WHEN IT ENDS, in the reader's own time zone: Slack's date token, written here from a whole number of seconds alone, with the
        // time in UTC for a client that cannot render it, after the template's plain words.
        ...(call.card.until ? [{ type: 'context', elements: [mrkdwn(`${escapeSlack(call.card.until.label)} <!date^${Math.trunc(call.card.until.at)}^{time}|${new Date(call.card.until.at * 1000).toISOString().slice(11, 16)} UTC>`)] }] : []),
        {
          type: 'actions',
          block_id: 'ae-task',
          // A CARD WITH A FORM OR A DOCUMENT offers one button, which opens its modal; its value names the task and the state alone.
          elements: call.card.open !== undefined
            ? [{ type: 'button', action_id: SLACK_CARD_OPEN_ACTION, style: 'primary', text: { type: 'plain_text', text: call.card.open }, value: JSON.stringify({ t: call.card.taskId, s: call.card.state }) }]
            : call.card.choices.map((x) => ({
              type: 'button', action_id: `${SLACK_CARD_ACTION}-${x.choice}`, text: { type: 'plain_text', text: x.label },
              value: JSON.stringify({ t: call.card.taskId, s: call.card.state, c: x.choice }),
            })),
        },
      ];
      const form = { channel: call.channel, text: escapeSlack(call.card.title), blocks: JSON.stringify(blocks), ...inert };
      return call.messageRef ? { path: '/api/chat.update', form: { ...form, ts: call.messageRef } } : { path: '/api/chat.postMessage', form: { ...form, ...(call.thread ? { thread_ts: call.thread } : {}), ...quiet } };
    }
    case 'modal-open':
      return { path: '/api/views.open', form: { trigger_id: call.trigger, view: JSON.stringify(modalView(call.modal, declared)) } };
    case 'modal-update':
      return { path: '/api/views.update', form: { view_id: call.viewId, view: JSON.stringify(modalView(call.modal, declared)) } };
    default:
      return undefined;
  }
}

/**
 * A MODAL AS SLACK SHOWS IT: every word a `plain_text` object, which Slack renders as written, with no markup, mention, channel link or
 * URL parsed in it; a form's fields as inputs, each named by its field (`f-<name>`); the card's choices as one radio input (`choice`).
 */
function modalView(m: SurfaceModal, declared?: SurfaceSaidLinks): Record<string, unknown> {
  const plain = (text: string) => ({ type: 'plain_text', text, emoji: false });
  const blocks: unknown[] = m.text.map((t) => ({ type: 'section', text: plain(t) }));
  // THE DOCUMENT'S DOWNLOAD: a link button to the task service's presigned link (`isDocumentLink`), which the browser downloads as the
  // file the approval binds to. A link of any other shape draws no button.
  if (m.open && isDocumentLink(m.open.url)) {
    blocks.push({ type: 'actions', block_id: 'ae-open', elements: [{ type: 'button', action_id: SLACK_MODAL_OPEN_LINK, text: plain(m.open.label), url: m.open.url }] });
  }
  for (const f of m.fields ?? []) {
    const element = f.type === 'text' ? { type: 'plain_text_input', action_id: 'v', multiline: true, max_length: MAX_FORM_TEXT }
      : f.type === 'number' ? { type: 'number_input', action_id: 'v', is_decimal_allowed: true }
        : { type: 'radio_buttons', action_id: 'v', options: [{ text: plain(m.yesNo!.yes), value: 'yes' }, { text: plain(m.yesNo!.no), value: 'no' }] };
    blocks.push({ type: 'input', block_id: `f-${f.name}`, optional: !f.required, label: plain(f.label), element });
  }
  if (m.choices?.length) {
    blocks.push({ type: 'input', block_id: 'choice', label: plain(m.choiceLabel ?? ''), element: { type: 'radio_buttons', action_id: 'v', options: m.choices.map((x) => ({ text: plain(x.label), value: x.choice })) } });
  }
  return {
    type: 'modal', callback_id: SLACK_CARD_MODAL, title: plain(m.title), close: plain(m.close), ...(m.submit ? { submit: plain(m.submit) } : {}),
    ...(m.meta ? { private_metadata: m.meta } : {}), blocks,
  };
}

/** A submitted modal's answers: each field's value by its element's own type, an empty optional one left out. */
function modalAnswersOf(values: Record<string, unknown>): { choice: string; answers: Record<string, string | number | boolean> } | null {
  const answers: Record<string, string | number | boolean> = {};
  let choice = '';
  for (const [block, actions] of Object.entries(values)) {
    const v = obj(obj(actions).v);
    if (block === 'choice') {
      choice = str(obj(v.selected_option).value);
      continue;
    }
    const name = block.startsWith('f-') ? block.slice(2) : '';
    if (!FORM_FIELD_NAME.test(name)) return null;
    if (v.type === 'plain_text_input') {
      if (typeof v.value === 'string' && v.value.trim()) answers[name] = v.value;
    } else if (v.type === 'number_input') {
      if (typeof v.value === 'string' && v.value.trim()) {
        const n = Number(v.value);
        if (!Number.isFinite(n)) return null;
        answers[name] = n;
      }
    } else if (v.type === 'radio_buttons') {
      const picked = str(obj(v.selected_option).value);
      if (picked === 'yes' || picked === 'no') answers[name] = picked === 'yes';
      else if (picked) return null;
    } else {
      return null;
    }
  }
  return { choice, answers };
}

function answer(call: SurfaceCall, status: number, body: unknown): SurfaceAnswer {
  const b = obj(body);
  if (status < 200 || status >= 300) return { ok: false, error: `http-${status}` };
  // A STATUS MESSAGE PINNED ALREADY is the pin done.
  if (call.op === 'pin' && b.ok !== true && str(b.error) === 'already_pinned') return { ok: true };
  // A BOOKMARK REMOVED ALREADY (on Slack, or by a removal whose answer was lost) is the removal done.
  if (call.op === 'bookmark' && call.action === 'remove' && b.ok !== true && str(b.error) === 'not_found') return { ok: true };
  if (b.ok !== true) return { ok: false, error: str(b.error).slice(0, 64) || 'refused' };
  if (call.op === 'members') {
    const members = Array.isArray(b.members) ? b.members.filter((m): m is string => typeof m === 'string' && SLACK_ID.test(m)) : null;
    // A LIST THAT CONTINUES IS NOT THE WHOLE CHANNEL: the membership rule reads every member or decides nothing.
    if (!members || str(obj(b.response_metadata).next_cursor)) return { ok: false, error: 'members-incomplete' };
    return { ok: true, members };
  }
  if (call.op === 'create-channel') {
    const ch = obj(b.channel);
    return SLACK_ID.test(str(ch.id)) ? { ok: true, channel: str(ch.id), ...(SLACK_ID.test(str(ch.creator)) ? { self: str(ch.creator) } : {}) } : { ok: false, error: 'no-channel' };
  }
  if (call.op === 'user-info') {
    const u = obj(b.user);
    const profile = obj(u.profile);
    const name = (str(profile.display_name) || str(profile.real_name) || str(u.name)).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 80);
    return name ? { ok: true, name, ...(u.is_bot === true ? { bot: true as const } : {}) } : { ok: false, error: 'no-name' };
  }
  if (call.op === 'info') {
    const ch = obj(b.channel);
    const ids = (v: unknown) => (Array.isArray(v) ? v.filter((t): t is string => typeof t === 'string' && SLACK_ID.test(t)) : []);
    // EVERY WORKSPACE IT IS SHARED WITH, from each list Slack keeps; an externally shared channel with none listed is unknown, so refused.
    const teams = [...new Set([...ids(ch.shared_team_ids), ...ids(ch.connected_team_ids), ...ids(ch.internal_team_ids), ...(SLACK_ID.test(str(ch.context_team_id)) ? [str(ch.context_team_id)] : [])])];
    if (ch.is_ext_shared === true && !teams.length) return { ok: false, error: 'shared-with-unknown' };
    // A DIRECT CHANNEL'S ONE USER, as Slack keeps it: the account the app's 1:1 is with, whatever a stored row says.
    return { ok: true, private: ch.is_private === true, teams, ...(ch.is_im === true && SLACK_ID.test(str(ch.user)) ? { user: str(ch.user) } : {}) };
  }
  if (call.op === 'whoami') return SLACK_ID.test(str(b.user_id)) ? { ok: true, self: str(b.user_id) } : { ok: false, error: 'no-user' };
  if (call.op === 'modal-open' || call.op === 'modal-update') {
    const id = str(obj(b.view).id);
    return VIEW_ID.test(id) ? { ok: true, viewId: id } : { ok: false, error: 'no-view' };
  }
  if (call.op === 'bookmark') {
    if (call.action === 'remove') return { ok: true };
    // SLACK'S `ok: true` WITH AN ID IS THE BOOKMARK ADDED, and the id is recorded so a rewrite edits it rather than adding another.
    const id = str(obj(b.bookmark).id);
    if (!BOOKMARK_ID.test(id)) return { ok: false, error: 'no-bookmark' };
    if (!BOOKMARK_ID_AS_DOCUMENTED.test(id)) console.warn('[surface][slack] a bookmark id is not of the shape Slack\'s reference shows; it is recorded as given', { length: id.length });
    return { ok: true, bookmark: id };
  }
  if (call.op === 'permalink') return PERMALINK.test(str(b.permalink)) ? { ok: true, url: str(b.permalink) } : { ok: false, error: 'no-permalink' };
  if (call.op === 'read') {
    const found = (Array.isArray(b.messages) ? b.messages : []).map(obj).find((x) => str(x.ts) === call.messageRef);
    if (!found) return { ok: false, error: 'message_not_found' };
    const app = str(found.app_id) || str(obj(found.bot_profile).app_id);
    // ITS LAYOUT, from metadata this app wrote alone (`messageForm`): another event type, or a value of another shape, is no layout.
    const meta = obj(found.metadata);
    const laid = str(meta.event_type) === SAID_EVENT ? obj(meta.event_payload) : {};
    const parts = partsOf(laid.parts);
    return {
      ok: true, text: shownWords(found, indexesOf(laid.fence), indexesOf(laid.glue)), ...(app ? { app } : {}),
      ...(parts ? { layout: { parts, ...(laid.full === '1' ? { full: true as const } : {}) } } : {}),
    };
  }
  const ts = str(b.ts) || str(obj(b.message).ts);
  const channel = str(b.channel);
  return { ok: true, ...(SLACK_TS.test(ts) ? { messageRef: ts } : {}), ...(SLACK_ID.test(channel) ? { channel } : {}) };
}

/** What a verified `block_actions` interaction asks: a card's choice, or a link of the presser's account. */
function interactionOf(rawBody: string): SurfaceInteraction | null {
  let p: Record<string, unknown>;
  try {
    p = obj(JSON.parse(new URLSearchParams(rawBody).get('payload') ?? ''));
  } catch {
    return null;
  }
  const user = obj(p.user);
  const teamId = str(obj(p.team).id);
  const userId = str(user.id);
  const userTeam = str(user.team_id) || teamId;
  // A CARD'S MODAL SUBMITTED: the task, state, channel and thread its own metadata names, held to their shapes, and the answers given.
  if (p.type === 'view_submission') {
    const view = obj(p.view);
    if (view.callback_id !== SLACK_CARD_MODAL || !SLACK_ID.test(teamId) || !SLACK_ID.test(userId) || !SLACK_ID.test(userTeam)) return null;
    // WHAT THE MODAL WAS OPENED FOR, by the layer's one reading of its metadata (`modalMetaFrom`), held to Slack's id shapes.
    const meta = modalMetaFrom(str(view.private_metadata), { channel: SLACK_ID, messageRef: SLACK_TS });
    if (!meta) return null;
    const given = modalAnswersOf(obj(obj(view.state).values));
    if (!given || !TOKEN.test(given.choice)) return null;
    return {
      kind: 'card-submit', teamId, userTeam, userId, channelId: meta.channelId, taskId: meta.taskId, state: meta.state, choice: given.choice, answers: given.answers,
      appId: str(p.api_app_id), ...(meta.threadTs ? { threadTs: meta.threadTs } : {}), ...(meta.document ? { document: meta.document.key, documentSha256: meta.document.sha256 } : {}),
    };
  }
  if (p.type !== 'block_actions') return null;
  const channelId = str(obj(p.channel).id) || str(obj(p.container).channel_id);
  // A PRESS IN A THREAD (a member's private thread) names the thread, which names its conversation. A press on a thread's own parent
  // (a top-level card that has replies) is a press at the top level: Slack names the parent's own `ts` as its thread, as `messageOf` reads.
  const pressed = str(obj(p.container).message_ts) || str(obj(p.message).ts);
  const named = str(obj(p.container).thread_ts) || str(obj(p.message).thread_ts);
  const threadTs = named && named !== pressed ? named : '';
  const actions = Array.isArray(p.actions) ? p.actions : [];
  if (actions.length !== 1 || !SLACK_ID.test(teamId) || !SLACK_ID.test(userId) || !SLACK_ID.test(userTeam)) return null;
  const action = obj(actions[0]);
  const actionId = str(action.action_id);
  const appId = str(p.api_app_id);
  // A MODAL'S LINK TO THE CHAT APP: Slack opened its URL, and the press it also sends asks nothing of the deployment.
  if (actionId === SLACK_MODAL_OPEN_LINK) return null;
  if (actionId === SLACK_LINK_ACTION) return { kind: 'link-request', teamId, userTeam, userId, appId, ...(SLACK_ID.test(channelId) ? { channelId } : {}) };
  // THE APP HOME'S BUTTON FOR ONE VENDOR: the action id and its value name the same connector, of the connector id's shape.
  if (actionId.startsWith(`${SLACK_VENDOR_CONNECT_ACTION}-`)) {
    const connectorId = str(action.value);
    if (!SURFACE_CONNECTOR_ID.test(connectorId) || actionId !== `${SLACK_VENDOR_CONNECT_ACTION}-${connectorId}`) return null;
    return { kind: 'vendor-link-request', teamId, userTeam, userId, appId, connectorId, ...(SLACK_ID.test(channelId) ? { channelId } : {}) };
  }
  // A PENDING VENDOR LINK'S CARD: "Link it" or "This isn't me", each carrying the pending link's id and its connector.
  if (actionId === SLACK_VENDOR_CONFIRM_ACTION || actionId === SLACK_VENDOR_DISCARD_ACTION) {
    let v: Record<string, unknown>;
    try {
      v = obj(JSON.parse(str(action.value)));
    } catch {
      return null;
    }
    const pendingId = str(v.p);
    const connectorId = str(v.k);
    if (!SURFACE_PENDING_ID.test(pendingId) || !SURFACE_CONNECTOR_ID.test(connectorId)) return null;
    return {
      kind: 'vendor-link-decision', teamId, userTeam, userId, appId, connectorId, pendingId,
      decision: actionId === SLACK_VENDOR_CONFIRM_ACTION ? 'confirm' : 'discard', ...(SLACK_ID.test(channelId) ? { channelId } : {}),
    };
  }
  // A CARD'S OPEN BUTTON: the task and the state alone, and the trigger Slack issued for this press, which opens one modal once.
  if (actionId === SLACK_CARD_OPEN_ACTION) {
    let v: Record<string, unknown>;
    try {
      v = obj(JSON.parse(str(action.value)));
    } catch {
      return null;
    }
    const taskId = str(v.t);
    const state = str(v.s);
    const trigger = str(p.trigger_id);
    if (!SLACK_ID.test(channelId) || !TASK_ID.test(taskId) || !TOKEN.test(state) || !TRIGGER_ID.test(trigger) || Object.keys(v).some((k) => k !== 't' && k !== 's')) return null;
    return { kind: 'card-open', teamId, userTeam, userId, channelId, taskId, state, trigger, appId, ...(SLACK_TS.test(threadTs) ? { threadTs } : {}) };
  }
  if (!actionId.startsWith(`${SLACK_CARD_ACTION}-`) || !SLACK_ID.test(channelId)) return null;
  let v: Record<string, unknown>;
  try {
    v = obj(JSON.parse(str(action.value)));
  } catch {
    return null;
  }
  const taskId = str(v.t);
  const state = str(v.s);
  const choice = str(v.c);
  if (!TASK_ID.test(taskId) || !TOKEN.test(state) || !TOKEN.test(choice) || actionId !== `${SLACK_CARD_ACTION}-${choice}`) return null;
  // THE PRESSED CARD'S OWN MESSAGE, so a press that ended nothing can close the card where it was pressed.
  const messageTs = str(obj(p.container).message_ts) || str(obj(p.message).ts);
  return { kind: 'card-press', teamId, userTeam, userId, channelId, taskId, state, choice, appId, ...(SLACK_TS.test(threadTs) ? { threadTs } : {}), ...(SLACK_TS.test(messageTs) ? { messageTs } : {}) };
}

const PERMALINK = /^https:\/\/[a-z0-9-]+\.slack\.com\/archives\/[A-Z0-9]+\/p[0-9]+(\?[A-Za-z0-9_=&.%-]*)?$/;

/**
 * A VERIFIED EVENTS API BODY SAYING A PERSON'S OWN MESSAGE CHANGED: `message_changed`, an edit its author made (`edited.user` is the message's
 * `user`), or `message_deleted`, which names its message's author and never who deleted it. A bot's message, or one with no author, is none.
 */
function changeOf(raw: string): SurfaceChange | null {
  let body: Record<string, unknown>;
  try {
    body = obj(JSON.parse(raw));
  } catch {
    return null;
  }
  const event = obj(body.event);
  if (body.type !== 'event_callback' || event.type !== 'message') return null;
  const kind = event.subtype === 'message_changed' ? 'edit' : event.subtype === 'message_deleted' ? 'delete' : null;
  if (!kind) return null;
  const target = obj(kind === 'edit' ? event.message : event.previous_message);
  // AN EDIT ITS AUTHOR MADE, of an ordinary message, that changed its words: never a thread's reply count, an unfurl, a tombstone or a
  // replacement Slack made, whose `edited` names no one or someone else.
  let editedAt: string | undefined;
  if (kind === 'edit') {
    const edited = obj(target.edited);
    if (target.subtype !== undefined || str(edited.user) !== str(target.user) || !SLACK_TS.test(str(edited.ts))) return null;
    if (str(target.text) === str(obj(event.previous_message).text)) return null;
    editedAt = str(edited.ts);
  }
  const teamId = str(body.team_id);
  const userId = str(target.user);
  const channelId = str(event.channel);
  const messageTs = kind === 'edit' ? str(target.ts) : str(event.deleted_ts) || str(target.ts);
  const userTeam = str(target.user_team) || teamId;
  if (target.bot_id !== undefined || ![teamId, userId, channelId, userTeam].every((v) => SLACK_ID.test(v)) || !SLACK_TS.test(messageTs)) return null;
  // A REPLY'S THREAD, which binds a member's private thread to its conversation.
  const threadTs = SLACK_TS.test(str(target.thread_ts)) && str(target.thread_ts) !== messageTs ? str(target.thread_ts) : '';
  return { kind, teamId, appId: str(body.api_app_id), userTeam, userId, channelId, messageTs, ...(editedAt ? { editedAt } : {}), ...(threadTs ? { threadTs } : {}) };
}

/** A verified Events API body saying a member joined a channel. */
function joinedOf(raw: string): SurfaceJoined | null {
  let body: Record<string, unknown>;
  try {
    body = obj(JSON.parse(raw));
  } catch {
    return null;
  }
  const event = obj(body.event);
  if (body.type !== 'event_callback' || event.type !== 'member_joined_channel') return null;
  const teamId = str(body.team_id);
  const userId = str(event.user);
  const channelId = str(event.channel);
  const userTeam = str(event.team) || teamId;
  if (![teamId, userId, channelId, userTeam].every((v) => SLACK_ID.test(v))) return null;
  return { teamId, appId: str(body.api_app_id), userTeam, userId, channelId };
}

/** A verified Events API body saying a member opened the app's home tab. */
function homeOf(raw: string): SurfaceHomeOpened | null {
  let body: Record<string, unknown>;
  try {
    body = obj(JSON.parse(raw));
  } catch {
    return null;
  }
  const event = obj(body.event);
  if (body.type !== 'event_callback' || event.type !== 'app_home_opened' || event.tab !== 'home') return null;
  const teamId = str(body.team_id);
  const userId = str(event.user);
  if (!SLACK_ID.test(teamId) || !SLACK_ID.test(userId)) return null;
  return { teamId, appId: str(body.api_app_id), userTeam: teamId, userId };
}

/**
 * A USER MENTION AS SLACK SENDS IT in a message's `text`: `<@U...>`, or `<@U...|label>`, the markup Slack's composer writes for a
 * mention typed in its UI. A `<` a person types arrives escaped (`&lt;`), so this markup is Slack's own.
 */
const SLACK_USER_MENTION = /<@([UW][A-Z0-9]{2,31})(?:\|[^<>\n]{0,128})?>/g;

/** Each user mention in a Slack message's text, in order. */
export function slackMentionsOf(text: string): Array<{ raw: string; user: string }> {
  return [...text.matchAll(SLACK_USER_MENTION)].map((m) => ({ raw: m[0], user: m[1] }));
}

export const slackSurface: SurfaceAdapter = {
  vendor: 'slack',
  homeOf,
  joinedOf,
  changeOf,
  appOf: (kind: string, raw: string) => slackHints(kind as SlackDeliveryKind, raw)?.appId,
  isDirect: (channelId) => /^D[A-Z0-9]{2,31}$/.test(channelId),
  messageMax: SLACK_MESSAGE_MAX,
  verify: (d, secret, nowMs) => {
    const v = verifySlackDelivery(d as Parameters<typeof verifySlackDelivery>[0], secret, nowMs);
    return v.verified ? { verified: true } : { verified: false, reason: v.reason };
  },
  messageOf,
  textOf,
  origin: 'https://slack.com',
  request,
  answer,
  partWords,
  ephemeral: true,
  subjectOf: slackSubjectOf,
  interactionOf,
  ids: {
    channel: /^[CGD][A-Z0-9]{2,31}$/, user: /^[UW][A-Z0-9]{2,31}$/, team: /^[TE][A-Z0-9]{2,31}$/, messageRef: SLACK_TS,
    channelName: /^[a-z0-9][a-z0-9-]{0,79}$/, permalink: PERMALINK, trigger: TRIGGER_ID, view: VIEW_ID, channelLink: SLACK_CHANNEL_LINK, bookmark: BOOKMARK_ID,
  },
  channelLink: slackChannelLink,
  displayName: 'Slack',
  mentionsOf: slackMentionsOf,
};
