/**
 * A CONVERSATION'S DASHBOARD (DESIGN-CONVERSATION-DASHBOARDS): its card is drawn only from an assistant's own message, the
 * in-app dashboard is read with the member's own signed request and shown in a frame that runs nothing, an open dashboard
 * reads again when its message is updated, and the page opens on a signed link.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { SignatureV4 } from '@smithy/signature-v4';
import { Sha256 } from '@aws-crypto/sha256-js';
import '@ae/shared/i18n';
import { DashboardCard } from './DashboardCard';
import { dashboardFromMetadata, dashboardDocument, dashboardPageLink, presignedGet, readDashboardSnapshot } from '../services/dashboardService';

const shared = vi.hoisted(() => ({
  person: 'p1',
  served: true,
  exchange: vi.fn(),
  sessionEnded: [] as Array<() => void>,
}));
vi.mock('@ae/shared/services/ensureFreshToken.ts', async (orig) => ({ ...(await orig<typeof import('@ae/shared/services/ensureFreshToken.ts')>()), ensureFreshIdToken: async () => 'token' }));
vi.mock('@ae/shared', async (actual) => ({
  ...await actual<typeof import('@ae/shared')>(),
  ensureFreshIdToken: async () => 'token',
  resolvePersonIdentity: async () => ({ personId: shared.person, userArn: '', consoleRole: null }),
  exchangeCredentials: shared.exchange,
  onSessionEnd: (listener: () => void) => { shared.sessionEnded.push(listener); },
  personApiServes: () => shared.served,
  personUrl: (path: string) => `https://person.example${path}`,
}));

const ROOM = 'arn:aws:chime:us-east-1:1:app-instance/i/channel/esc-1';
const OPS = 'arn:aws:chime:us-east-1:1:app-instance/i/bot/ops';
const PERSON = 'arn:aws:chime:us-east-1:1:app-instance/i/user/p1';
const snapshot = { kind: 'snapshot' as const, conversationId: 'esc-1', updatedAt: '2026-11-08T13:00:00.000Z', state: 'ALARM' as const };

describe('the dashboard message', () => {
  it('is drawn from an assistant\'s message, and from no person\'s however its Metadata reads', () => {
    const metadata = { botResponse: true, dashboard: snapshot };
    expect(dashboardFromMetadata(metadata, OPS)).toEqual(snapshot);
    expect(dashboardFromMetadata(metadata, PERSON)).toBeUndefined();
  });

  it('accepts a conversation id with an underscore, and refuses one that is not an id', () => {
    expect(dashboardFromMetadata({ dashboard: { ...snapshot, conversationId: 'conv-incident_room-1' } }, OPS)?.conversationId).toBe('conv-incident_room-1');
    expect(dashboardFromMetadata({ dashboard: { ...snapshot, conversationId: '../x' } }, OPS)).toBeUndefined();
  });
});

describe('the card links the dashboard by its own address', () => {
  it('a link, the same address a client surface links to, opened in a tab that cannot reach this one', () => {
    render(<DashboardCard dashboard={snapshot} channelArn={ROOM} />);
    const open = screen.getByRole('link', { name: 'Open dashboard' });
    expect(open.getAttribute('href')).toBe('?conversation=esc-1&view=dashboard');
    expect(open.getAttribute('target')).toBe('_blank');
    expect(open.getAttribute('rel')).toBe('noopener noreferrer');
  });

  it('a page dashboard is linked the same way, and the window goes on to its member link', () => {
    render(<DashboardCard dashboard={{ ...snapshot, kind: 'page' }} channelArn={ROOM} />);
    expect(screen.getByRole('link', { name: 'Open dashboard page' }).getAttribute('href')).toBe('?conversation=esc-1&view=dashboard');
  });
});

describe('the dashboard document', () => {
  it('resolves its links against the app and opens them in a new tab, never in the frame', () => {
    const doc = dashboardDocument('<a href="?conversation=c1#task=t1">card</a>', 'en', 'https://app.example.com/');
    expect(doc).toContain('<base href="https://app.example.com/" target="_blank">');
    expect(dashboardDocument('<main>x</main>', 'en', 'javascript:alert(1)')).not.toContain('<base');
  });

  it('wraps the markup in a document whose policy loads and runs nothing', () => {
    const doc = dashboardDocument('<main>x</main>', 'en');
    expect(doc).toContain("default-src 'none'");
    expect(doc).not.toMatch(/script-src/);
  });
});

describe('the page link', () => {
  afterEach(() => { shared.served = true; vi.unstubAllGlobals(); });

  it('DENY: where the deployment does not serve the route, no request is made', async () => {
    shared.served = false;
    const fetched = vi.fn();
    vi.stubGlobal('fetch', fetched);
    await expect(dashboardPageLink('esc-1')).rejects.toMatchObject({ code: 'UNAVAILABLE' });
    expect(fetched).not.toHaveBeenCalled();
  });
});

describe('the exchange\'s answer, held', () => {
  const vended = () => ({
    credentials: { accessKeyId: 'a', secretAccessKey: 'b', sessionToken: 'c', expiration: new Date(Date.now() + 900_000) },
    dashboard: { bucket: 'ae-attachments', key: 'dashboards/premium/esc-1/snapshot.json', region: 'us-east-1' },
  });
  const answering = (status: number) => vi.fn(async () => ({ status, ok: status < 400, json: async () => ({ html: '<main>x</main>' }) }));

  beforeEach(() => {
    for (const end of shared.sessionEnded) end();
    shared.person = 'p1';
    shared.exchange.mockReset();
    shared.exchange.mockImplementation(async () => vended());
    vi.stubGlobal('fetch', answering(200));
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it('serves the same person a second read of the conversation without a new exchange', async () => {
    await readDashboardSnapshot(ROOM);
    await readDashboardSnapshot(ROOM);
    expect(shared.exchange).toHaveBeenCalledTimes(1);
  });

  it('DENY: another person signed in on this client never reads with the first person\'s credential', async () => {
    await readDashboardSnapshot(ROOM);
    shared.person = 'p2';
    await readDashboardSnapshot(ROOM);
    expect(shared.exchange).toHaveBeenCalledTimes(2);
  });

  it('DENY: a sign-out drops what was held', async () => {
    await readDashboardSnapshot(ROOM);
    for (const end of shared.sessionEnded) end();
    await readDashboardSnapshot(ROOM);
    expect(shared.exchange).toHaveBeenCalledTimes(2);
  });

  it('DENY: an answer is held no longer than 60 seconds, so a clearance change is checked again', async () => {
    const start = Date.now();
    await readDashboardSnapshot(ROOM);
    vi.spyOn(Date, 'now').mockReturnValue(start + 61_000);
    await readDashboardSnapshot(ROOM);
    expect(shared.exchange).toHaveBeenCalledTimes(2);
  });

  it.each([403, 404])('reads a %i from S3 as not published yet', async (status) => {
    vi.stubGlobal('fetch', answering(status));
    await expect(readDashboardSnapshot(ROOM)).rejects.toMatchObject({ code: 'NOT_PUBLISHED' });
  });

  it('reads any other failure as unavailable', async () => {
    vi.stubGlobal('fetch', answering(500));
    await expect(readDashboardSnapshot(ROOM)).rejects.toMatchObject({ code: 'UNAVAILABLE' });
  });
});

describe('the member\'s signed read', () => {
  it('signs exactly as the AWS SDK signs, so S3 accepts it', async () => {
    const creds = { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY', sessionToken: 'tok/en+=' };
    const loc = { bucket: 'ae-attachments', key: 'dashboards/premium/esc-1/snapshot.json', region: 'us-east-1' };
    const now = new Date('2026-11-08T13:00:00.000Z');
    const ours = new URL(await presignedGet(loc, creds, now));
    const signer = new SignatureV4({ credentials: creds, region: 'us-east-1', service: 's3', sha256: Sha256, uriEscapePath: false });
    const theirs = await signer.presign({
      method: 'GET', protocol: 'https:', hostname: `${loc.bucket}.s3.us-east-1.amazonaws.com`, path: `/${loc.key}`,
      headers: { host: `${loc.bucket}.s3.us-east-1.amazonaws.com`, 'x-amz-content-sha256': 'UNSIGNED-PAYLOAD' }, query: {},
    }, { signingDate: now, expiresIn: 300, unsignableHeaders: new Set(['x-amz-content-sha256']), unhoistableHeaders: new Set(['x-amz-content-sha256']) });
    expect(ours.searchParams.get('X-Amz-Signature')).toBe(theirs.query?.['X-Amz-Signature']);
  });
});
