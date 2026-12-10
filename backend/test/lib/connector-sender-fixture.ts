/**
 * A CONNECTOR SENDER WITH EVERY DEPENDENCY RECORDED, for the sender's deny tests: an in-memory send record, a kill switch, the
 * watched keys, a rate counter, a secret whose every read is counted, and a vendor whose every call is kept.
 */
import { answerSendRequest, type ConnectorSenderConfig, type SendAnswer, type SenderDeps } from '../../lambda/src/connector-sender';
import { SEND_RATE } from '../../lambda/src/lib/connectors/send-record';

export const APP = 'arn:aws:chime:us-east-1:111122223333:app-instance/app-1';
export const ROOM = `${APP}/channel/incident-1`;
export const OTHER_ROOM = `${APP}/channel/incident-2`;
export const INCIDENT = 'Q1ABCD2EFG';

export const CONFIG: ConnectorSenderConfig = {
  connectorId: 'pagerduty', vendor: 'pagerduty', classification: 'premium', appInstanceArn: APP,
  events: ['resolve', 'acknowledge', 'add_note'], from: 'integration@example.com',
  secretName: 'ae/connector/pagerduty/service-secret', table: 'replay', killSwitchParameter: '/ae/connectors/pagerduty/sender-kill-switch',
};

export interface Harness {
  deps: SenderDeps;
  items: Map<string, Record<string, unknown>>;
  secretReads: number;
  calls: Array<{ url: string; init: RequestInit }>;
  paused: boolean;
  rateUsed: number;
  watched: Map<string, string>;
  vendorStatus: number;
  send(req: Record<string, unknown>): Promise<SendAnswer>;
}

export function harness(over: Partial<ConnectorSenderConfig> = {}): Harness {
  const h = {
    items: new Map<string, Record<string, unknown>>(), secretReads: 0, calls: [] as Harness['calls'], paused: false, rateUsed: 0,
    watched: new Map<string, string>([[`watch#ref#premium#pagerduty#${INCIDENT}`, ROOM]]), vendorStatus: 200,
  } as Harness;
  h.deps = {
    config: { ...CONFIG, ...over },
    notPaused: async () => { if (h.paused) throw new Error('paused'); },
    watcher: async (key) => h.watched.get(key) ?? null,
    store: {
      peek: async (key) => h.items.get(key) ?? null,
      claim: async (item) => {
        const existing = h.items.get(String(item.pk));
        if (existing) return existing;
        h.items.set(String(item.pk), { ...item });
        return 'claimed';
      },
      settle: async (key, o) => { h.items.set(key, { ...(h.items.get(key) ?? {}), ...o }); },
      countEcho: async (key, delta, sendId) => {
        const cur = h.items.get(key) ?? { pending: 0 };
        h.items.set(key, { ...cur, pending: Number(cur.pending ?? 0) + delta, lastSendId: sendId });
      },
      takeRate: async () => { if (h.rateUsed >= SEND_RATE.max) return false; h.rateUsed += 1; return true; },
    },
    secret: async () => { h.secretReads += 1; return 'u+service-key'; },
    fetch: (async (url: string, init: RequestInit) => {
      h.calls.push({ url, init });
      return new Response(JSON.stringify({ note: { id: 'PNOTE01' } }), { status: h.vendorStatus });
    }) as unknown as typeof fetch,
    now: () => Date.parse('2026-11-24T12:00:00Z'),
  };
  h.send = (req) => answerSendRequest(req, h.deps);
  return h;
}

/** A resolve the router would ask for after the lead's press. */
export const resolveRequest = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  event: 'resolve', values: { incident: INCIDENT }, channelArn: ROOM, runKey: 'run#ops-room#1', step: 'pd-resolve', decidedBy: 'person-1', ...over,
});
