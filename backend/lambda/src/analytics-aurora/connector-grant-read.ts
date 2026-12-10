/**
 * ARCHIVAL READS THE GRANT (DESIGN-CONNECTOR-PERSON-MESSAGES 4.1; integrated edition PLAN, Phase 4a): how a person's message that a
 * person vend posted arrived, from the vend's own grant record and never from the message's Metadata alone.
 *
 * The vend learns a message's id only after it posts, so archival looks the grant up for every person message whose Metadata carries a
 * connector hint (`via`, `grant`), with a bounded retry (three reads over about two seconds) only while the grant exists and is not yet
 * posted; a hint with no grant behind it costs one read. The hint is member-writable, so it is
 * only an index: the row is filled only where the grant was posted with this very message id, by this very sender, into this very
 * conversation. A hint with no such grant is an ordinary message, and nothing is written for it.
 */

/** The grant record's fields archival reads. */
export interface GrantRow {
  state?: unknown;
  messageId?: unknown;
  person?: unknown;
  conversation?: unknown;
  connectorId?: unknown;
  via?: unknown;
  vendorSent?: unknown;
  ingressReceived?: unknown;
  vendStarted?: unknown;
  evidenceVerified?: unknown;
  /** Every part's message id, where a long message was posted in parts. */
  parts?: unknown;
}

/** What archival writes on the message's row (migration 111). */
export interface ConnectorFields {
  connector_id: string | null;
  assurance: string | null;
  /** The inbound leg's instants, epoch milliseconds, as JSON: vendor_sent, ingress_received, vend_started, evidence_verified. */
  connector_instants: string | null;
}

export const NO_CONNECTOR: ConnectorFields = { connector_id: null, assurance: null, connector_instants: null };

/**
 * A REMOVAL ON A CLIENT SURFACE, AS THE ARCHIVE FILES IT (migration 112): on the row of a redaction a person vend made because the
 * message was deleted on its surface, the connector and the surface (its registry kind) it was deleted on, and how (`surface-delete`).
 * No actor: no surface's delete says who made it. NULL on every other redaction, an admin's in the console among them.
 */
export interface RemovalFields {
  connector_id: string | null;
  removed_on: string | null;
  removed_by: string | null;
}
export const NO_REMOVAL: RemovalFields = { connector_id: null, removed_on: null, removed_by: null };

/** The key family a person vend writes one removal record per part under, by the part's message id, before it redacts. */
export const REMOVAL_KEY_PREFIX = 'removal#';

/** A removal record's fields archival reads. */
export interface RemovalRow {
  state?: unknown;
  connectorId?: unknown;
  surface?: unknown;
  removedBy?: unknown;
  person?: unknown;
  conversation?: unknown;
  /** When the vend's attempt claimed it, epoch milliseconds: each attempt claims it again. */
  claimedAt?: unknown;
}

const TOKEN = /^[a-z][a-z0-9-]{0,63}$/;

/**
 * HOW LONG A CLAIMED REMOVAL WAITS FOR ITS REDACTION: a `pending` record names a redaction made within this window after its attempt
 * claimed it (the vend claims, then redacts at once), and no other. One the vend never finished, a redaction it was refused, names
 * nothing a later redaction does, an admin's in the console among them. A `redacted` record names its redaction however late it is
 * archived. `REMOVAL_CLOCK_SKEW_MS` allows the two clocks (the vend's and the Amazon Chime SDK's) to disagree by that much.
 */
export const REMOVAL_PENDING_WINDOW_MS = 15 * 60_000;
export const REMOVAL_CLOCK_SKEW_MS = 60_000;

/** A grant read that failed on every try, other than for want of a table: the archival batch is retried, never filed without it. */
export class GrantReadError extends Error {
  constructor(readonly messageId: string, readonly failure: unknown) {
    super(`[connector-grant-read] the removal record of ${messageId} could not be read: ${(failure as Error)?.name ?? 'error'}`);
    this.name = 'GrantReadError';
  }
}

/** A classification with no person vend has no grant table: that read answers "nothing here", at once and for good. */
const isNoTable = (err: unknown): boolean => (err as { name?: string })?.name === 'ResourceNotFoundException';

/**
 * THE SOURCE OF A REDACTION, for its archive row: read from the removal record a person vend writes for each part before it redacts it,
 * by the redacted message's own id, in the grant table of each classification it may be (`classifications`; the row's own where it
 * carries one). A classification with no grant table answers nothing at once. A read that fails is tried again on the post's schedule,
 * and one that fails every time fails the transform (`GrantReadError`), so the batch is retried rather than filed without its source.
 * Kept only where the record names this conversation and, where the event names one, this sender, and is `redacted`, or `pending` and
 * claimed within `REMOVAL_PENDING_WINDOW_MS` before this redaction (`redacted_at`). Anything else, an admin's redaction included, is none.
 */
export async function surfaceRemovalOf(
  message: { event_type: string; base_message_id: string | null; sender_arn: string | null; channel_arn: string | null; conversation_classification: string | null; redacted_at: string | null },
  classifications: readonly string[],
  read: (classification: string, key: string) => Promise<RemovalRow | null>,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<RemovalFields> {
  if (message.event_type !== 'REDACT_CHANNEL_MESSAGE' || !message.base_message_id || !message.channel_arn) return NO_REMOVAL;
  const tables = message.conversation_classification ? [message.conversation_classification] : classifications;
  const redactedAt = message.redacted_at ? Date.parse(message.redacted_at) : NaN;
  for (const classification of tables.filter((c) => /^[a-z][a-z0-9-]{0,31}$/.test(c))) {
    let row: RemovalRow | null | undefined;
    let failure: unknown;
    for (const delay of GRANT_READ_DELAYS_MS) {
      if (delay) await sleep(delay);
      try {
        row = await read(classification, `${REMOVAL_KEY_PREFIX}${message.base_message_id}`);
        failure = undefined;
        break;
      } catch (err) {
        row = undefined;
        failure = err;
        if (isNoTable(err)) break;
      }
    }
    if (failure !== undefined && !isNoTable(failure)) throw new GrantReadError(message.base_message_id, failure);
    if (!row) continue;
    const claimedAt = typeof row.claimedAt === 'number' ? row.claimedAt : NaN;
    const ofThisRedaction = row.state === 'redacted'
      || (row.state === 'pending' && Number.isFinite(redactedAt) && Number.isFinite(claimedAt)
        && claimedAt <= redactedAt + REMOVAL_CLOCK_SKEW_MS && redactedAt - claimedAt <= REMOVAL_PENDING_WINDOW_MS);
    if (!ofThisRedaction) continue;
    if (row.conversation !== message.channel_arn || (message.sender_arn && row.person !== message.sender_arn)) continue;
    if (typeof row.connectorId !== 'string' || typeof row.surface !== 'string' || !TOKEN.test(row.surface) || row.removedBy !== 'surface-delete') continue;
    return { connector_id: row.connectorId, removed_on: row.surface, removed_by: 'surface-delete' };
  }
  return NO_REMOVAL;
}

/** The delays before each read: at once, then twice more within about two seconds. */
export const GRANT_READ_DELAYS_MS = [0, 500, 1500] as const;

const GRANT_KEY = /^[0-9a-f]{64}$/;
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null);

/**
 * The connector fields for one archived message: read from the grant the hint names, and kept only where the grant agrees with the
 * message on every point. `read` answers the grant row or null; it may throw, which counts as no answer for that try.
 */
export async function connectorFieldsOf(
  message: { is_bot: boolean; event_type: string; message_id: string | null; sender_arn: string | null; channel_arn: string | null; conversation_classification: string | null; metadata: unknown },
  read: (classification: string, key: string) => Promise<GrantRow | null>,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<ConnectorFields> {
  if (message.is_bot || message.event_type !== 'CREATE_CHANNEL_MESSAGE') return NO_CONNECTOR;
  const meta = (message.metadata && typeof message.metadata === 'object' ? message.metadata : {}) as Record<string, unknown>;
  const key = typeof meta.grant === 'string' && GRANT_KEY.test(meta.grant) ? meta.grant : null;
  // The table the hint points at; the grant read from it must still agree on everything below, so a rewritten hint finds nothing.
  const hinted = typeof meta.classification === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(meta.classification) ? meta.classification : null;
  const classification = message.conversation_classification ?? hinted;
  if (meta.via !== 'slack' || !key || !classification || !message.message_id || !message.sender_arn || !message.channel_arn) return NO_CONNECTOR;
  for (const delay of GRANT_READ_DELAYS_MS) {
    if (delay) await sleep(delay);
    let row: GrantRow | null = null;
    try {
      row = await read(classification, key);
    } catch {
      // A READ THAT FAILED IS NO ANSWER, and is tried again.
      continue;
    }
    // NO GRANT IS NO CONNECTOR, at once: only a grant that exists and is not yet posted is worth waiting for, so a hint a member
    // wrote on their own message costs one read.
    if (!row) return NO_CONNECTOR;
    if (row.state !== 'posted') continue;
    // THE GRANT DECIDES: the same message, by the same sender, in the same conversation, or nothing is recorded.
    // A PART OF A LONG MESSAGE is the grant's where the grant lists it.
    const ofGrant = row.messageId === message.message_id || (Array.isArray(row.parts) && row.parts.includes(message.message_id));
    if (!ofGrant || row.person !== message.sender_arn || row.conversation !== message.channel_arn) return NO_CONNECTOR;
    if (typeof row.connectorId !== 'string' || row.via !== 'slack') return NO_CONNECTOR;
    return {
      connector_id: row.connectorId,
      assurance: 'vendor-signed',
      connector_instants: JSON.stringify({
        vendor_sent: num(row.vendorSent), ingress_received: num(row.ingressReceived), vend_started: num(row.vendStarted), evidence_verified: num(row.evidenceVerified),
      }),
    };
  }
  return NO_CONNECTOR;
}
