/**
 * THE FIGURES ON SCREEN ARE THE ANSWER TO THE FILTERS ON SCREEN.
 *
 * A tab's reads are sent again whenever the bar changes, and an earlier read can finish after a later one. The dashboard kept
 * whichever answer arrived last, so a slow read for one version could land after the read for "All versions" and the cards
 * then described the version nobody had chosen any more. Seen live on the Ops assistant's Performance view: "All versions"
 * showed 0 turns beside relevance judged over 50, the two cards answering two different bars. Only the newest read's answers
 * are kept.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import '@ae/shared/i18n';

const ACCESS = {
  status: 'ready' as const,
  role: 'admins' as const,
  capabilities: new Set(['view-analytics', 'view-events']),
  assistants: [] as string[],
  teams: [] as string[],
  owners: {},
  onRequest: null,
};
vi.mock('../../capabilities', () => ({
  useConsoleAccess: () => ACCESS,
  useCan: () => (c: string) => ACCESS.capabilities.has(c),
}));
vi.mock('../../services/adminApi', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  adminApiConfigured: () => true,
  adminUrl: (_surface: string, path: string) => `https://api.test${path}`,
}));

const flowRow = (turns: number, version: number) => ({ path: 'platform', intent: 'dashboard_refresh', outcome: 'task', turns, profile_version: version, assistant: 'ops-premium' });
/** The version-100 read is held until the test releases it, so it finishes after the read the person asked for next. */
let releaseV100: () => void = () => {};
const sigv4PostJson = vi.fn(async (_url: unknown, body: Record<string, unknown>) => {
  if (body.queryType === 'message_flow') {
    const params = (body.params ?? body) as Record<string, unknown>;
    if (String(params.profileVersion ?? '') === '100') {
      await new Promise<void>((resolve) => { releaseV100 = resolve; });
      return { data: [flowRow(4, 100)], columns: [] };
    }
    return { data: [flowRow(4, 100), flowRow(66, 99)], columns: [] };
  }
  if (body.queryType === 'latency_metrics') return { data: [flowRow(4, 100), flowRow(66, 99)], columns: [] };
  return { data: [], columns: [] };
});
vi.mock('../../services/sigv4Fetch', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  consoleCredentials: async () => ({ accessKeyId: 'a', secretAccessKey: 's', sessionToken: 't' }),
  sigv4PostJson: (url: unknown, body: Record<string, unknown>) => sigv4PostJson(url, body),
}));

import AdminDashboard from './AdminDashboard';

beforeEach(() => {
  sigv4PostJson.mockClear();
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200 })));
});

describe('the Performance cards', () => {
  it('describe the newest filters when an earlier read finishes after a later one', async () => {
    window.history.replaceState(null, '', '/?admin=effectiveness&as=ops-premium');
    render(<AdminDashboard onBack={() => {}} analyticsMode="aurora" />);
    expect(await screen.findByText(/70 started by the platform/)).toBeInTheDocument();

    // The person narrows the bar to version 100, and widens it again before that read has answered.
    fireEvent.click(screen.getByRole('button', { name: /Version:/ }));
    fireEvent.click(screen.getByLabelText('v100'));
    await waitFor(() => expect(sigv4PostJson.mock.calls.some(([, b]) => b.queryType === 'message_flow' && String(((b.params ?? b) as Record<string, unknown>).profileVersion ?? '') === '100')).toBe(true));
    fireEvent.click(screen.getByLabelText('All versions'));
    await waitFor(() => expect(sigv4PostJson.mock.calls.filter(([, b]) => b.queryType === 'message_flow').length).toBeGreaterThanOrEqual(3));

    // The superseded read finishes last; the cards keep describing every version.
    releaseV100();
    await new Promise((r) => setTimeout(r, 100));
    expect(screen.getByText(/70 started by the platform/)).toBeInTheDocument();
    expect(screen.queryByText(/^4 started by the platform/)).toBeNull();
  });
});
