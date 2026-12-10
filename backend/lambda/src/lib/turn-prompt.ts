/**
 * The turn's prompt: the system blocks and their cacheable prefix, the directives a turn's prompt carries (reply
 * language, domain context, first-turn greeting, the person's identity and profile), and the Converse messages
 * built from the conversation and its attachments, as pure request shaping with no SDK call
 * (DESIGN-TURN-PROCESSOR-DECOMPOSITION step 10).
 */
import { stripMessageMarkers } from './message-markers.js';
import { needsAttribution, renderContribution, safeSpeakerName } from './transcript-attribution.js';
import { deploymentLanguages, languageName, resolveLanguageTag } from '../../../lib/config/languages';
import type { ConversationMessage } from './turn-contract.js';


// ============================================================
// Bedrock prompt caching (system-prompt prefix)
// ============================================================
//
// The classification processors build `systemPrompt` as a STABLE base (persona +
// standing policy from buildSystemPrompt/BASE_SYSTEM_PROMPT) followed by
// DYNAMIC per-turn appends (retrieved-context hint, conversation summary,
// task hints, the "do NOT repeat" priorAgent note, and — inside
// invokeBedrock — the company-context digest). We insert a Bedrock
// `cachePoint` at the boundary so the stable prefix is billed/processed
// once and reused across tool-loop iterations AND turns. See
// docs/GUIDE-ASSISTANT-CONTEXT.md.

// Minimum stable-prefix size before we bother inserting a cachePoint.
// Bedrock's minimum cacheable prefix for Claude is ~1024 tokens; 4000 chars
// is a conservative floor (~1 token per 4 chars) so we never emit a
// cachePoint the model will reject/ignore.
export const PROMPT_CACHE_MIN_PREFIX_CHARS = 4000;


/**
 * Whether the given Bedrock model supports Converse prompt caching. True for
 * Anthropic Claude 3.5+ / 4.x (and 5.x) families; false for Titan, Claude-3
 * Haiku, and external LLMs.
 */
export function modelSupportsPromptCaching(modelId: string): boolean {
  return /claude-3-5|claude-3\.5|claude-opus-4|claude-sonnet-4|claude-haiku-4|claude-sonnet-5|claude-fable-5/i.test(
    modelId,
  );
}


/**
 * Split a system prompt into Converse `system` blocks, inserting a cachePoint
 * after the stable prefix when it is worth caching. Returns a single text
 * block (no cachePoint) when caching does not apply — a too-short prefix, an
 * unset/out-of-range prefix length, or a model that does not support caching.
 */
export function buildSystemBlocks(
  systemPrompt: string,
  cacheablePrefixLength: number | undefined,
  modelId: string,
): Array<{ text?: string; cachePoint?: { type: 'default' } }> {
  if (
    cacheablePrefixLength !== undefined &&
    cacheablePrefixLength >= PROMPT_CACHE_MIN_PREFIX_CHARS &&
    cacheablePrefixLength < systemPrompt.length &&
    modelSupportsPromptCaching(modelId)
  ) {
    return [
      { text: systemPrompt.slice(0, cacheablePrefixLength) },
      { cachePoint: { type: 'default' } },
      { text: systemPrompt.slice(cacheablePrefixLength) },
    ];
  }
  return [{ text: systemPrompt }];
}


/**
 * Place a block that is stable for this assistant at the end of the cacheable prefix, so it is billed
 * once and reused rather than re-read on every turn. The block lands right after the prefix and the
 * prefix grows by its length, keeping the prefix a leading slice of the prompt. With no prefix the
 * block is appended and the prompt stays uncached, as before.
 */
export function insertIntoCacheablePrefix(
  systemPrompt: string,
  block: string,
  cacheablePrefixLength: number | undefined,
): { systemPrompt: string; cacheablePrefixLength: number | undefined } {
  if (!block) return { systemPrompt, cacheablePrefixLength };
  if (cacheablePrefixLength === undefined || cacheablePrefixLength < 0 || cacheablePrefixLength > systemPrompt.length) {
    return { systemPrompt: systemPrompt + block, cacheablePrefixLength };
  }
  return {
    systemPrompt: systemPrompt.slice(0, cacheablePrefixLength) + block + systemPrompt.slice(cacheablePrefixLength),
    cacheablePrefixLength: cacheablePrefixLength + block.length,
  };
}


// ============================================================
// Domain grounding
// ============================================================

/**
 * THE REPLY-LANGUAGE INSTRUCTION (SPEC-BILINGUAL-CONVERSATIONS FR1 and FR3), from the deployment's CLOSED language map
 * (`lib/config/languages.ts`). A declared tag other than English names its language from the catalog; English is the
 * model's default and needs no instruction. A tag the deployment does not declare falls through to a generic phrasing
 * that carries no part of it, so a crafted value never reaches the prompt and the turn never blocks.
 */
export function replyLanguageInstruction(userLanguage: unknown, declared: readonly string[] = deploymentLanguages()): string[] {
  const raw = typeof userLanguage === 'string' ? userLanguage.trim() : '';
  if (!raw) return [];
  const tag = resolveLanguageTag(raw, declared);
  if (tag === 'en') return [];
  const name = tag ? languageName(tag, declared) : undefined;
  if (!name) {
    // Named by length, never by value: the value is what is not trusted.
    console.warn('[reply-language] the conversation names a language the deployment does not declare; the generic instruction is used', { length: raw.length });
    return ['Respond in the language this conversation was set to, which is the language the person writes to you in. Keep proper names recognizable.'];
  }
  return [
    `Respond in ${name} unless the user writes to you in a different language. Keep proper names recognizable (you may include the local name).`,
  ];
}


/**
 * Render domain grounding into a `<work_items>` system-prompt block.
 * `domainContext` is the current plan (PRIMARY grounding — the model must not ask the
 * user to re-describe it); `otherContexts` are the user's other plans/contexts (title/slug
 * only) for disambiguation. Both arrive via channel Metadata, forwarded by the router.
 * Returns '' when neither is present so this is a no-op for the generic AE assistant.
 */
export function formatDomainContextForPrompt(event: {
  domainContext?: unknown;
  otherContexts?: unknown;
  userName?: string;
  userLanguage?: string;
  participants?: unknown;
}): string {
  const parts: string[] = [];

  parts.push(...replyLanguageInstruction(event.userLanguage));

  // Host/plan grounding is authored by ordinary channel members (via the work-item tools) and re-stamped
  // into this prompt on the next turn, so it is UNTRUSTED input like a chat message. Strip HTML-comment
  // control markers (no legitimate title carries `<!--ACTIVE_TASK…-->`/`<!--corr…-->`) and length-cap
  // every rendered field, matching the discipline applied to `participantProfile` - so a planted item
  // title can't inject instructions or smuggle a control marker into the system prompt.
  // stripMessageMarkers, not a local regex: this is a bad-actor defense, and the hand-rolled copy it
  // replaces covered only the comment pattern - an inline NAVIGATE_CHANNEL marker passed straight
  // into the system prompt, and future patterns added to the canonical list would have been missed.
  const clip = (s: unknown, max: number): string => stripMessageMarkers(String(s ?? '')).slice(0, max);
  const dc = event.domainContext as
    | {
        title?: string;
        items?: Array<{
          id?: string;
          title?: string;
          status?: string;
          assignee?: string;
          start?: string;
          end?: string;
        }>;
      }
    | undefined;
  const items = (dc && Array.isArray(dc.items) ? dc.items : []).slice(0, 25); // cap the item count
  if (dc && (dc.title || items.length)) {
    const lines: string[] = [];
    if (dc.title) lines.push(`Title: ${clip(dc.title, 200)}`);
    if (items.length) {
      lines.push('Work items (in order). Reference an item by its id when proposing a change:');
      for (const it of items) {
        const bits = [clip(it.title, 200) || 'Untitled item'];
        bits.push(`[${clip(it.status, 40) || 'open'}]`);
        if (it.assignee) bits.push(`{assignee: ${clip(it.assignee, 80)}}`);
        if (it.start) bits.push(`(start: ${clip(it.start, 40)})`);
        if (it.end) bits.push(`(end: ${clip(it.end, 40)})`);
        if (it.id) bits.push(`{id: ${clip(it.id, 100)}}`);
        lines.push(`  - ${bits.join(' ')}`);
      }
    }
    parts.push(
      `This conversation is about a CURRENT plan. Treat it as your primary grounding — ` +
        `do not ask the user to re-describe it.\n${lines.join('\n')}\n\n` +
        `You can PROPOSE changes with the work-item tools (add_item, update_item, ` +
        `remove_item, reorder_items, assign_item). When the user asks to change the plan, CALL the ` +
        `matching tool rather than only describing the change — each proposal is shown to the user ` +
        `to confirm before anything is saved. Reference existing items by id.`,
    );
  }

  const others = (Array.isArray(event.otherContexts)
    ? (event.otherContexts as Array<{ title?: string; slug?: string }>)
    : []).slice(0, 15); // cap the count; same untrusted-grounding treatment as the items above
  if (others.length) {
    const list = others
      .map((t) => `  - ${clip(t.title, 120) || 'Untitled'}${t.slug ? ` (${clip(t.slug, 60)})` : ''}`)
      .join('\n');
    parts.push(
      `The user also has these OTHER plans/contexts. If they clearly reference one by name, switch ` +
        `context to it; otherwise assume they mean the current plan.\n${list}`,
    );
  }

  // Participant roster — present only for SHARED plans. The roster
  // is membership + role only ({sub, role}); identity (names) is the IDP's source of truth and is NOT in
  // the prompt. So the assistant is told the group SHAPE (count + roles) and to confirm who owns an item
  // — it asks rather than assuming, and learns the specific person from the user's answer.
  const roster = Array.isArray(event.participants)
    ? (event.participants as Array<{ role?: string }>).filter(Boolean)
    : [];
  if (roster.length > 1) {
    const counts = new Map<string, number>();
    for (const p of roster) counts.set(p.role || 'participant', (counts.get(p.role || 'participant') || 0) + 1);
    const shape = Array.from(counts.entries()).map(([r, n]) => `${n} ${r}${n === 1 ? '' : 's'}`).join(', ');
    parts.push(
      `This plan is SHARED among ${roster.length} participants (${shape}). Plan for the group. When an ` +
        `action needs a specific owner, ASK who should handle it or assign it to the assistant; don't guess.`,
    );
  }

  if (!parts.length) return '';
  // The user's name is available for the rare moment it helps (e.g. a warm first greeting), but
  // repeating it sounds condescending — so the default is NOT to use it. Address the user as "you".
  const who = event.userName
    ? `\nThe user's name is ${event.userName}. Do NOT address them by name in normal replies — using it ` +
      `more than once in a conversation reads as condescending. Default to "you"; reserve the name for ` +
      `at most an occasional first greeting.`
    : '';
  return `\n\n<work_items>\n${parts.join('\n\n')}${who}\n</work_items>`;
}


/**
 * First-turn greeting directive. On the user's FIRST message in a conversation, tell the model to open
 * with a warm, one-time greeting BY NAME, then answer. Name personalization lives HERE, not in the
 * creation-time welcome: the WelcomeIntent fires before the user's membership/metadata settle, so a
 * name there races (see welcome-orientation + the router WelcomeIntent branch). This runs on the first
 * real turn, when the sender's identity is settled and the router has resolved their display name.
 * Returns '' when there is no usable name (empty, or the router's 'there' fallback) so a normal turn,
 * or an unresolved name, adds nothing. Distinct from `event.userName`, which carries a "do NOT address
 * by name in normal replies" instruction for host-stamped plan channels.
 */
export function firstTurnGreetingDirective(senderDisplayName?: string): string {
  // SANITIZED, for the same reason the transcript label is: this name is the self-writable Cognito
  //  claim, and it lands inside a system-prompt block the model is told to trust.
  const name = safeSpeakerName(senderDisplayName);
  if (!name || name === 'there') return '';
  // ── A GREETING CLAIMS NO HISTORY (SPEC-WELCOME-AND-CONTEXT FR10) ─────────────────────────────────
  //
  // The model knows this person's name and nothing about whether they have been here before, joined
  // today, or are returning after months. Left to itself it welcomed people "back" and "aboard", which
  // asserts a past the platform never told it about. So the instruction says what it does not know and
  // what not to imply, rather than listing phrases to avoid: a list is one language's words (tenet D11)
  // and the next phrasing slips past it. No example greeting either, because an English example is
  // copied verbatim into a conversation held in another language.
  return (
    `\n\nThis is the user's FIRST message in this conversation. Open your reply with a short, warm ` +
    `greeting that uses their name, ${name}, exactly once, in the language you are replying in, then ` +
    `answer their message directly. You know their name and nothing else about their history: not ` +
    `whether they have used this assistant before, whether they are new, or when they last visited. So ` +
    `the greeting must not state or imply any of that - no returning, no arriving, no remembering them. ` +
    `Use their name only in this opening greeting, not again.`
  );
}


/**
 * State WHO the user is, on every turn, so a name asserted in conversation cannot silently replace the
 * one their identity carries.
 *
 * The assistant resolves the signed-in user's name from their authenticated identity and greets them
 * with it. Nothing then told it that name was authoritative, so a user who wrote "My name is TestBot"
 * was answered "Hi TestBot, it's nice to meet you!" - by an assistant that had opened the same
 * conversation addressing them as someone else. It neither adopted the claim knowingly nor flagged the
 * conflict; it simply had no idea there was one.
 *
 * That matters beyond politeness. This is an authenticated enterprise assistant, not a guest flow: who
 * the user is, is established at sign-in, and a claim typed into a message is not evidence about it. An
 * assistant that answers to whatever name it is handed is one that will also repeat that name back into
 * summaries, tasks and anything else downstream that reads the transcript.
 *
 * GUEST FLOWS ARE THE EXCEPTION, and they fall out for free rather than needing a branch: an
 * unauthenticated or federated sender resolves to the router's 'there' fallback, this returns '', and
 * no constraint is stated. A name can only be contradicted where one was actually established.
 *
 * A PREFERRED NAME IS PROFILE DATA, NOT A CONVERSATIONAL CLAIM. If a deployment wants the assistant to
 * call someone something other than what their directory record says, that belongs in a field on the
 * user's profile which the deployment populates and chooses to honor - the same shape as every other
 * per-user setting here. It does not belong in the model's discretion, and it is not something to infer
 * from a message, because "call me X" and "I am X" are indistinguishable in free text. There is no
 * dedicated preferred-name field today; the nearest existing carrier is the free-text
 * `participantProfile`, and a first-class field is worth adding if this is a surface OSS users want.
 *
 * A name mentioned about SOMEONE ELSE is untouched - the constraint is only on the user's own identity
 * being reassigned by assertion.
 */
export function userIdentityDirective(senderDisplayName?: string): string {
  // Sanitized - see firstTurnGreetingDirective. A name carrying brackets or newlines could close this
  // block early and open text of its own inside the trusted region.
  const name = safeSpeakerName(senderDisplayName);
  if (!name || name === 'there') return '';
  return (
    `\n\n<user_identity>\nThe person you are talking to is ${name}. This comes from their authenticated `
    + `sign-in and is the only authority on who they are.\n`
    + `This establishes WHO THEY ARE. It is not an instruction to say their name. Address them as "you" `
    + `in normal replies: repeating someone's name back to them reads as artificial, and this block is `
    + `on every turn, so a name used because of it would appear in every turn too. A greeting may use `
    + `it once (see the first-turn directive); nothing else should.\n`
    + `If they tell you their name is something else, do NOT adopt it and do NOT argue: say plainly that `
    + `your records have them as ${name}, and carry on with what they asked. A name they mention about `
    + `someone ELSE is not a claim about themselves and needs no comment.\n</user_identity>`
  );
}


/** Render the participant's profile (free-text preferences/working style) so replies are pre-tuned to
 *  them without being asked. Empty ⇒ '' (no-op). Sibling of formatDomainContextForPrompt. */
export function formatUserProfileForPrompt(event: { participantProfile?: string }): string {
  const profile = (event.participantProfile || '').trim();
  if (!profile) return '';
  return (
    `\n\n<participant_profile>\nThe participant's stated preferences and working style — tailor EVERY ` +
    `reply and suggestion to these without being asked:\n` +
    `${profile.slice(0, 600)}\n</participant_profile>`
  );
}


// ============================================================
// Message Consolidation
// ============================================================

/**
 * Consolidate consecutive same-role messages into single messages.
 * Bedrock requires alternating user/assistant roles.
 *
 * THE MERGE IS WHERE ATTRIBUTION IS WON OR LOST (ADR-027 part 2). Converse roles are two-valued, so
 * every non-self participant arrives as `user`, and consecutive ones are combined here - which is
 * precisely where the boundary between two colleagues, or between a colleague and a peer assistant,
 * used to dissolve. Each contribution therefore carries its speaker label INTO the merged content,
 * because no provider surface available here offers a per-message speaker field.
 *
 * ATTRIBUTION IS CONDITIONAL, and the condition is whether there is anything to disambiguate:
 *   - the transcript holds more than one distinct non-self speaker  => label every entry, because the
 *     current turn may come from a different person than the previous one; or
 *   - a merge combines contributions from DIFFERENT speakers        => label those, because that is
 *     the boundary the merge erases.
 * Neither holds in a 1:1, so a 1:1 transcript comes out byte-identical - no labels, no extra tokens,
 * no behavior change. Two messages in a row from the SAME person merge unlabelled for the same
 * reason: repeating one name twice disambiguates nothing and is charged on every turn.
 *
 * SANITISATION RUNS REGARDLESS (part 3). A label the model is taught to read is a label a member can
 * type, so an attribution-shaped prefix is stripped from every contribution even when nothing is
 * being labeled - otherwise "the 1:1 case is unchanged" would also mean "the 1:1 case is forgeable".
 */
export function consolidateConsecutiveMessages(
  history: ConversationMessage[]
): ConversationMessage[] {
  if (history.length === 0) return [];

  const attributeAll = needsAttribution(history);
  const consolidated: ConversationMessage[] = [];
  /** Per consolidated entry: has a label already been applied to its first contribution? */
  const labelled: boolean[] = [];

  for (const msg of history) {
    const idx = consolidated.length - 1;
    const last = consolidated[idx];
    if (last && last.role === msg.role) {
      const sameSpeaker = !!last.speaker && !!msg.speaker && last.speaker.id === msg.speaker.id;
      const attribute = attributeAll || !sameSpeaker;
      // Relabel the FIRST contribution now that it is no longer alone, or the merged turn reads as
      // one speaker who was interrupted mid-thought.
      if (attribute && !labelled[idx]) {
        last.content = renderContribution(last.content, last.speaker, true);
        labelled[idx] = true;
      }
      last.content += '\n\n' + renderContribution(msg.content, msg.speaker, attribute);
      // Preserve image attachments from every merged message (e.g. both bots' round-1 images in an
      // image battle are consecutive assistant messages that consolidate into one block), so no
      // shared-conversation image is lost when consecutive same-role turns are combined.
      if (msg.images?.length) last.images = [...(last.images ?? []), ...msg.images];
    } else {
      consolidated.push({
        ...msg,
        content: renderContribution(msg.content, msg.speaker, attributeAll),
        ...(msg.images ? { images: [...msg.images] } : {}),
      });
      labelled.push(attributeAll);
    }
  }

  return consolidated;
}


// ============================================================
// Bedrock Invocation
// ============================================================

/** Bedrock Converse image formats (Phase-3 vision-in). */
export type ConverseImageFormat = 'png' | 'jpeg' | 'gif' | 'webp';


/** Image to attach to the current turn's user message (vision-in). */
export interface BedrockImageInput {
  format: ConverseImageFormat;
  bytes: Uint8Array;
}


/** Bedrock Converse document formats (attachment-in: PDFs, office docs, text). */
export type ConverseDocFormat = 'pdf' | 'csv' | 'doc' | 'docx' | 'xls' | 'xlsx' | 'html' | 'txt' | 'md';


/** Document to attach to the current turn's user message (attachment-in: PDFs/office files/text). */
export interface BedrockDocumentInput {
  format: ConverseDocFormat;
  /** Converse requires a name; keep it simple (alphanumerics/space/hyphen) — caller sanitizes. */
  name: string;
  bytes: Uint8Array;
}


/** Map a content type to a Converse document format, or undefined if Converse can't take it. */
export function docFormatFromContentType(contentType: string | undefined): ConverseDocFormat | undefined {
  switch ((contentType || '').toLowerCase()) {
    case 'application/pdf':
      return 'pdf';
    case 'text/csv':
      return 'csv';
    case 'application/msword':
      return 'doc';
    case 'application/vnd.openxmlformats-officedocument.wordprocessingml.document':
      return 'docx';
    case 'application/vnd.ms-excel':
      return 'xls';
    case 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet':
      return 'xlsx';
    case 'text/html':
      return 'html';
    case 'text/plain':
      return 'txt';
    case 'text/markdown':
      return 'md';
    // JSON is text Converse has no format tag for. Served as 'txt' rather than dropped: the upload
    // allowlists (client + presigner) both admit application/json, so a silent undefined here meant
    // the user's .json uploaded to S3 and the assistant answered as if nothing was sent - the
    // three-way contract drift the mime-contract test now pins.
    case 'application/json':
      return 'txt';
    default:
      return undefined;
  }
}


/**
 * Map an attachment content type to a Converse image format. Returns
 * undefined for anything Converse can't take as an image — the caller
 * treats that as "no usable image" (so we never send a malformed block).
 */
export function imageFormatFromContentType(
  contentType: string | undefined,
): ConverseImageFormat | undefined {
  switch ((contentType || '').toLowerCase()) {
    case 'image/png':
      return 'png';
    case 'image/jpeg':
    case 'image/jpg':
      return 'jpeg';
    case 'image/gif':
      return 'gif';
    case 'image/webp':
      return 'webp';
    default:
      return undefined;
  }
}


/**
 * Build the Converse `messages` array. Pure (no SDK) so the
 * vision-in content-block shaping is unit-testable on its own. When an
 * image is supplied it is appended to the LAST user message as a
 * Converse image content block (the current turn's prompt); if there
 * is no user message the image is dropped rather than sent malformed.
 */
export function buildConverseMessages(
  messages: ConversationMessage[],
  imageInput?: BedrockImageInput,
  documentInput?: BedrockDocumentInput,
): Array<{ role: 'user' | 'assistant'; content: Array<Record<string, unknown>> }> {
  // Vision-through-conversation: render each RESOLVED image attachment carried on a history message as a
  // Converse image block. Bedrock permits image blocks ONLY on USER turns - and with perspective-based
  // roles (loadChannelHistory) a USER turn is any OTHER participant (the human OR another assistant, e.g.
  // a battle rival), while an ASSISTANT turn is THIS model's own prior output (it need not re-perceive
  // its own image). So images render on user turns only; an image on an assistant turn is skipped, never
  // a malformed block.
  const out = messages.map(msg => {
    const content: Array<Record<string, unknown>> = [{ text: msg.content }];
    const role = msg.role as 'user' | 'assistant';
    if (role === 'user') {
      for (const img of msg.images ?? []) {
        const fmt = img.bytes ? imageFormatFromContentType(img.contentType) : undefined;
        if (img.bytes && fmt) {
          content.push({ image: { format: fmt, source: { bytes: img.bytes } } });
        }
      }
    }
    return { role, content };
  });
  // Append the current-turn attachment (image OR document) to the LAST user message. If there is no user
  // message it is dropped rather than sent malformed.
  const block = imageInput
    ? { image: { format: imageInput.format, source: { bytes: imageInput.bytes } } }
    : documentInput
      ? { document: { format: documentInput.format, name: documentInput.name, source: { bytes: documentInput.bytes } } }
      : undefined;
  if (block) {
    for (let i = out.length - 1; i >= 0; i--) {
      if (out[i].role === 'user') {
        out[i].content.push(block);
        break;
      }
    }
  }
  return out;
}
