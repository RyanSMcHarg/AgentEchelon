/**
 * THE EXTRACTOR (DESIGN-CONNECTOR-PERSON-MESSAGES 6.2): the one place a verified vendor body is read for its words. It runs in a
 * function whose role holds no grant but its own logs, so a flaw in reading a body can reach no credential, no table and no person.
 * The person vend invokes it with a body it has already verified and accepts its answer as text alone.
 *
 * What it reads is its surface's adapter's (`textOf`, `lib/client-surface/`): for Slack's Events API, a plain message's `event.text`, as Slack
 * sent it. Anything else answers `null`, which the vend refuses.
 */
import { CLIENT_SURFACES } from './lib/client-surface/registry.js';

/** What the vend sends: the surface, the kind and the verified raw body. */
export interface ExtractRequest { vendor?: unknown; kind?: unknown; body?: unknown }

/** The longest text the extractor returns; the vend refuses anything longer. */
export const EXTRACT_MAX = 40_000;

export function extractText(req: ExtractRequest): string | null {
  const vendor = typeof req?.vendor === 'string' ? req.vendor : 'slack';
  const adapter = Object.prototype.hasOwnProperty.call(CLIENT_SURFACES, vendor) ? CLIENT_SURFACES[vendor] : undefined;
  if (!adapter || typeof req?.kind !== 'string' || typeof req.body !== 'string' || req.body.length > 200_000) return null;
  const text = adapter.textOf(req.kind, req.body);
  return typeof text === 'string' && text.length <= EXTRACT_MAX ? text : null;
}

export const handler = async (req: ExtractRequest): Promise<{ text: string | null }> => ({ text: extractText(req) });
