/**
 * `read_link` ON A PERSON'S TURN (DESIGN-URL-FETCH-TOOL): offered only where the deployment declares `url-fetch` (so the
 * fetcher exists, `READS_LINKS`), the turn's tools allow it, and the person's own message carries a link.
 *
 * The fetcher is invoked on the processor's own role with the URL and nothing else: no conversation, no person and no
 * credentials reach it.
 */
import { LambdaClient, InvokeCommand } from '@aws-sdk/client-lambda';
import { LINK_FETCHES_PER_HOUR, READ_LINK_TOOL, urlFetcherName, linksInMessage, readLink, type FetchOutcome } from './link-reading.js';
import { checkLinkFetchLimit } from './abuse-controls.js';
import { untrustedVendorBlock } from './relay-file-read.js';

let client: LambdaClient | undefined;
const lambda = (): LambdaClient => (client ??= new LambdaClient({ region: process.env.AWS_REGION || 'us-east-1' }));

async function invokeFetcher(functionName: string, url: string): Promise<FetchOutcome> {
  try {
    const out = await lambda().send(new InvokeCommand({ FunctionName: functionName, Payload: Buffer.from(JSON.stringify({ url })) }));
    if (out.FunctionError || !out.Payload) return { ok: false, refused: 'unreachable' };
    const parsed = JSON.parse(Buffer.from(out.Payload).toString('utf8')) as FetchOutcome;
    return parsed && typeof parsed === 'object' && 'ok' in parsed ? parsed : { ok: false, refused: 'unreachable' };
  } catch (err) {
    console.error('[LinkReader] the fetcher could not be invoked:', (err as Error)?.message);
    return { ok: false, refused: 'unreachable' };
  }
}

export interface LinkReaderTurn {
  /** What the person wrote this turn, and nothing the platform assembled around it. */
  personText: string | undefined;
  personId: string;
  tools: readonly string[] | undefined;
  /** The input guardrail, as the person's own message is screened. */
  blocked: (text: string) => Promise<boolean>;
}

/** The turn's `linkReader`, or nothing when the tool is not offered here. */
export function linkReaderFor(turn: LinkReaderTurn): { linkReader?: { links: string[]; read: (input: Record<string, unknown>) => Promise<Record<string, unknown>> } } {
  // WHERE THE DEPLOYMENT DECLARES url-fetch (`READS_LINKS`); the fetcher's name is derived, to keep the processor's environment small.
  const prefix = process.env.DEPLOYMENT_FUNCTION_PREFIX || '';
  if (process.env.READS_LINKS !== '1' || !prefix || !turn.personId) return {};
  const functionName = urlFetcherName(prefix);
  if (turn.tools !== undefined && !turn.tools.includes(READ_LINK_TOOL)) return {};
  const links = linksInMessage(turn.personText);
  if (links.length === 0) return {};
  return {
    linkReader: {
      links,
      read: (input) => readLink(links, input, {
        fetch: (url) => invokeFetcher(functionName, url),
        allow: () => checkLinkFetchLimit(turn.personId, LINK_FETCHES_PER_HOUR),
        blocked: turn.blocked,
        wrap: (text, source) => untrustedVendorBlock(text, source, undefined, 'page'),
        refusedEvent: (reason, host) => console.warn('[LinkReader][SecurityEvent] refused', JSON.stringify({ reason, host: host ?? null })),
      }),
    },
  };
}
