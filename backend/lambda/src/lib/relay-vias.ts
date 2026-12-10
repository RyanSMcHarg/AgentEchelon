/**
 * THE TRANSPORTS A RELAYED MESSAGE ARRIVES BY (`relayed-message.ts`). A module that imports nothing, so a conversation type's
 * declaration (`relays`), the synth that stamps the deployment's transports and every reader name the same set.
 *
 * The core carries one transport, a reply by email (`CORE_RELAY_TRANSPORTS`). Every other is a connector vendor's own, declared
 * on its definition (`transports` in `lib/config/connectors.ts`). The transports a deployment carries are stamped at synth on
 * every function (`RELAYED_TRANSPORTS`, `lib/constructs/relayed-transports.ts`), so a reader accepts the core's and the
 * deployment's and nothing else, and a new vendor's transport needs no change here and no schema change in the archive.
 */

/** One transport: its name (`via`), and whether a relayed message by it is its person's turn or a line of the record only. */
export interface RelayTransport {
  via: string;
  turn: boolean;
}

/** The transport the core itself relays: a reply by email, a turn of its person. */
export const CORE_RELAY_TRANSPORTS: readonly RelayTransport[] = [{ via: 'email', turn: true }];

/** The environment variable naming the transports this deployment carries: `email:turn,sms:turn,call:record`. */
export const RELAYED_TRANSPORTS_ENV = 'RELAYED_TRANSPORTS';

/** The shape of a transport's name: a lowercase word, so it stays one value in one column. */
export const RELAY_VIA_SHAPE = /^[a-z][a-z0-9-]{0,31}$/;

/** A transport's name. Open: the set is the core's plus the deployment's. */
export type RelayVia = string;

type Env = Readonly<Record<string, string | undefined>>;

/** The environment value for a set of transports, in the order given. */
export function formatRelayedTransports(transports: readonly RelayTransport[]): string {
  return transports.map((t) => `${t.via}:${t.turn ? 'turn' : 'record'}`).join(',');
}

/** The transports this deployment carries, from its stamped environment. Empty where it carries none. */
export function carriedRelayTransports(env: Env = process.env): RelayTransport[] {
  const out: RelayTransport[] = [];
  for (const part of String(env[RELAYED_TRANSPORTS_ENV] ?? '').split(',')) {
    const [via, kind] = part.trim().split(':');
    if (!via || !RELAY_VIA_SHAPE.test(via) || (kind !== 'turn' && kind !== 'record')) continue;
    if (!out.some((t) => t.via === via)) out.push({ via, turn: kind === 'turn' });
  }
  return out;
}

/** The names of the transports this deployment carries. */
export function carriedRelayVias(env: Env = process.env): RelayVia[] {
  return carriedRelayTransports(env).map((t) => t.via);
}

/** Every transport a reader accepts: the core's and the ones this deployment carries. */
export function relayVias(env: Env = process.env): RelayVia[] {
  return [...new Set([...CORE_RELAY_TRANSPORTS.map((t) => t.via), ...carriedRelayVias(env)])];
}

/** A transport a reader accepts (`relayVias`), or `undefined` for anything else: a value read from a record is never trusted as one. */
export function relayViaOf(raw: unknown, env: Env = process.env): RelayVia | undefined {
  return typeof raw === 'string' && relayVias(env).includes(raw) ? raw : undefined;
}

/** Whether a relayed message by this transport is its person's turn: the core's email, and each carried transport declared a turn. */
export function isTurnVia(via: string, env: Env = process.env): boolean {
  return [...CORE_RELAY_TRANSPORTS, ...carriedRelayTransports(env)].some((t) => t.via === via && t.turn);
}
