/**
 * THE ROUTER SPLIT HOLDS ITS LATENCY BOUND (DESIGN-ROUTER-DECOMPOSITION section 7.1).
 *
 * Every turn is measured, so the split's cost is read from the product's own turn records rather than assumed: the time to
 * first feedback and to the answer per interaction kind (`latency_by_interaction`, the console's "Latency by interaction"
 * panel), the warm time to first feedback (`latency_metrics`), and the router's steps (`router_steps`), over the query
 * functions' trailing window, read as the test admin through the signed analytics path. Each run writes its numbers to
 * `test-results/router-latency-<label>.json`, labelled by `E2E_LATENCY_LABEL` (`before-split` on the deployment before the
 * split, `after-split` after it), and when both files are present it compares them: a regression in the warm time to first
 * feedback beyond the noise between two windows of real traffic fails the run.
 */
import * as fs from 'fs';
import * as path from 'path';
import { test, expect } from './helpers/fixtures';
import { guardBackendErrors } from './helpers/turn-guards';
import { signedAnalyticsPost } from './helpers/signed-analytics';
import { ANALYTICS_API, adminSessionOrSkip } from './helpers/model-routes';

const OUT = path.join(__dirname, '..', '..', 'test-results');
const LABEL = (process.env.E2E_LATENCY_LABEL || 'current').replace(/[^a-z0-9-]/gi, '');
/** Slack for the noise between two windows of real traffic, as a fraction of the earlier warm time to first feedback. */
const NOISE = 0.15;

test.describe('the router split holds its latency bound', () => {
  guardBackendErrors('the-router-split-holds-its-latency-bound');
  let idToken = '';

  test.beforeAll(async () => {
    const s = await adminSessionOrSkip();
    test.skip(!!s.skip, s.skip);
    idToken = s.idToken!;
  });

  test('records time to first feedback and to the answer per interaction kind, and the router\'s steps', async () => {
    // No dateRange is named, so each query reads its own trailing window.
    const byKind = await signedAnalyticsPost(ANALYTICS_API, idToken, { queryType: 'latency_by_interaction' });
    const overall = await signedAnalyticsPost(ANALYTICS_API, idToken, { queryType: 'latency_metrics' });
    const steps = await signedAnalyticsPost(ANALYTICS_API, idToken, { queryType: 'router_steps' });
    const rows = (byKind?.data ?? []) as Array<Record<string, unknown>>;
    expect(rows.length, `latency_by_interaction answered ${JSON.stringify(byKind).slice(0, 300)}`).toBeGreaterThan(0);
    const metrics = ((overall?.data ?? []) as Array<Record<string, unknown>>)[0] ?? {};
    expect(metrics.avg_ttff_warm_ms, `latency_metrics answered ${JSON.stringify(overall).slice(0, 300)}`).toBeDefined();
    fs.mkdirSync(OUT, { recursive: true });
    const record = { label: LABEL, at: new Date().toISOString(), byKind: rows, metrics, routerSteps: steps?.data ?? steps };
    fs.writeFileSync(path.join(OUT, `router-latency-${LABEL}.json`), JSON.stringify(record, null, 2));
    console.log(`[router-latency] ${LABEL}: ${JSON.stringify(rows.map((r) => ({ kind: r.interaction, turns: r.turn_count, ack: r.avg_ack_ms, ttff: r.avg_ttff_ms, e2e: r.avg_e2e_ms })))}`);
    console.log(`[router-latency] ${LABEL}: warm TTFF ${metrics.avg_ttff_warm_ms} ms, router ${metrics.avg_router_ms} ms, cold starts ${metrics.cold_start_count}`);
  });

  test('the warm time to first feedback does not regress after the split', async () => {
    const before = path.join(OUT, 'router-latency-before-split.json');
    const after = path.join(OUT, 'router-latency-after-split.json');
    test.skip(!(fs.existsSync(before) && fs.existsSync(after)), 'compares once both the before-split and after-split records exist');
    const read = (f: string) => JSON.parse(fs.readFileSync(f, 'utf8')).metrics as Record<string, unknown>;
    const was = Number(read(before).avg_ttff_warm_ms);
    const now = Number(read(after).avg_ttff_warm_ms);
    expect(Number.isFinite(was) && Number.isFinite(now), `warm TTFF before ${was}, after ${now}`).toBe(true);
    console.log(`[router-latency] warm TTFF ${was} ms before, ${now} ms after`);
    expect(now, `warm time to first feedback regressed from ${was} ms to ${now} ms`).toBeLessThanOrEqual(was * (1 + NOISE));
  });
});
