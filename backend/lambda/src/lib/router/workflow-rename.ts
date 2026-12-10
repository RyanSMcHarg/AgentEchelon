/**
 * A RUN NAMES ITS OWN CONVERSATION (DESIGN-EVENT-TARGETS section 14.4, WT140): `action: { tool: 'rename_conversation', name }`.
 *
 * The name is a template over the run's values (`{{position}} at {{company}}`), rendered as a send to the room would be, so a value a
 * person typed names only their own own conversation (a `{person}` pattern) (`fencedForSend`), and a template naming a value the run does not
 * hold names nothing. The rename is the room's primary's, as itself (tenet D1), on the session it speaks in: the acting role holds
 * `chime:UpdateChannel` for the first-turn title, and the router's own role holds none. The channel's Mode and Metadata are kept.
 */
import { DescribeChannelCommand, UpdateChannelCommand } from '@aws-sdk/client-chime-sdk-messaging';
import { cleanMessageValue } from '../message-template.js';
import { fencedForSend } from '../event-values.js';
import { chimeClient } from './router-env.js';
import { speakingAs } from './router-notices.js';

/** The longest name a run gives its conversation. */
export const MAX_RUN_NAME = 120;
const PLACEHOLDER = /\{\{\s*([A-Za-z0-9_.-]+)\s*\}\}/g;

/** The name a template gives the conversation from the run's values, or undefined where a value it names is not held. */
export function runConversationName(template: string, values: Record<string, string>): string | undefined {
  const said = fencedForSend(values, { to: [] });
  let missing = false;
  const filled = template.replace(PLACEHOLDER, (_m, f: string) => {
    const v = said[f];
    if (!v) missing = true;
    return v ?? '';
  });
  if (missing) return undefined;
  const clean = cleanMessageValue('text', filled.replace(/\s+/g, ' ').trim());
  if ('refused' in clean || !clean.value) return undefined;
  return clean.value.slice(0, MAX_RUN_NAME).trim() || undefined;
}

/** Rename the conversation as its primary: `renamed`, `skipped` where the template names a value the run does not hold, or `failed`. */
export async function renameRunConversation(args: { channelArn: string; botArn: string; template: string; values: Record<string, string> }): Promise<'renamed' | 'skipped' | 'failed'> {
  const name = runConversationName(args.template, args.values);
  if (!name) return 'skipped';
  try {
    await speakingAs({ botArn: args.botArn, channelArn: args.channelArn, purpose: 'rename' }, async () => {
      const desc = await chimeClient.send(new DescribeChannelCommand({ ChannelArn: args.channelArn, ChimeBearer: args.botArn }));
      await chimeClient.send(new UpdateChannelCommand({
        ChannelArn: args.channelArn, ChimeBearer: args.botArn, Name: name,
        Mode: desc.Channel?.Mode ?? 'RESTRICTED', ...(desc.Channel?.Metadata !== undefined ? { Metadata: desc.Channel.Metadata } : {}),
      }));
    });
    return 'renamed';
  } catch (err) {
    console.warn('[Router][workflow-rename] the conversation could not be renamed', { name: (err as Error)?.name });
    return 'failed';
  }
}
