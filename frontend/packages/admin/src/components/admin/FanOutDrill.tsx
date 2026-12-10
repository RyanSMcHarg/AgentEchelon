import React, { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { queryAnalytics } from '../../services/analyticsService';
import { readFanOutExchange, type FanOutExchange } from '../../services/adminConversationService';
import type { AnalyticsDateRange } from '@ae/shared';

const PICKED = ['btn-primary', 'btn-sm'].join(' ');
const UNPICKED = ['btn-secondary', 'btn-sm'].join(' ');

/** A leaf as `fan_out_leaves` returns it (DESIGN-MULTI-AGENT-STRANDS-RUNTIME section 8.1). */
export interface FanOutDrillLeaf {
  key: string;
  status: string;
  modelId: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  usd: number | null;
  modelMs: number;
  toolMs: number;
  iterations: number | null;
  toolCalls: Array<{ tool: string; outcome: string; ms: number }>;
  guardrail: { input: string[]; output: string[] };
  modelsUsed: string[];
  summary: string | null;
  error: string | null;
}

/** A fan-out as `fan_out_leaves` returns it: wall time, compute, its leaves, and its cost as leaves plus the orchestrator. */
export interface FanOutDrillRow {
  fanOutId: string;
  /** The conversation the reply is in, through which the archived exchange is read. */
  channelArn?: string | null;
  wallMs: number | null;
  computeMs: number;
  leafCount: number;
  partial: boolean;
  orchestrator: { model: string | null; usd: number | null };
  totalUsd: number | null;
  leaves: FanOutDrillLeaf[];
}

/**
 * THE DRILL FROM A STAGE TO ITS FAN-OUTS, AND FROM A FAN-OUT TO EACH LEAF. Reads one fan-out at a time by its id (`fan_out_leaves`),
 * on the same assistant and classification filters the process view reads with, so a team's route returns only fan-outs its own
 * assistant's reply recorded and the panel shows nothing it was not given. Every figure is the backend's, read from the ledger.
 */
const FanOutDrill: React.FC<{
  fanOutIds: string[];
  dateRange: AnalyticsDateRange | undefined;
  assistant?: string | null;
  classification?: string | null;
  fmtDuration: (v: unknown) => string;
  fmtUsd: (v: number | null) => string;
  onClose: () => void;
}> = ({ fanOutIds, dateRange, assistant, classification, fmtDuration, fmtUsd, onClose }) => {
  const { t } = useTranslation();
  const [picked, setPicked] = useState<string>(fanOutIds[0] ?? '');
  const [state, setState] = useState<{ row: FanOutDrillRow | null; loading: boolean; error: boolean }>({ row: null, loading: true, error: false });
  const [openLeaf, setOpenLeaf] = useState<string | null>(null);
  // THE ARCHIVED EXCHANGE, read only when asked for: the read is the conversation's message read, recorded with its reason.
  const [archive, setArchive] = useState<{ exchange: FanOutExchange | null; loading: boolean; error: boolean; asked: boolean }>({ exchange: null, loading: false, error: false, asked: false });
  // ONLY THE LATEST ASK IS SHOWN: picking another fan-out, or asking again, retires every read still in flight, so an
  // answer for a fan-out no longer picked never lands under the one that is.
  const archiveAsk = useRef(0);
  useEffect(() => {
    archiveAsk.current += 1;
    setArchive({ exchange: null, loading: false, error: false, asked: false });
  }, [picked]);
  const openArchive = (channelArn: string) => {
    const ask = ++archiveAsk.current;
    setArchive({ exchange: null, loading: true, error: false, asked: true });
    readFanOutExchange(channelArn, picked)
      .then((exchange) => { if (ask === archiveAsk.current) setArchive({ exchange, loading: false, error: false, asked: true }); })
      .catch(() => { if (ask === archiveAsk.current) setArchive({ exchange: null, loading: false, error: true, asked: true }); });
  };
  const archivedLeaf = (key: string) => archive.exchange?.leaves?.find((x) => x.key === key);

  useEffect(() => { setPicked(fanOutIds[0] ?? ''); }, [fanOutIds]);
  useEffect(() => {
    if (!picked) return undefined;
    let cancelled = false;
    setState({ row: null, loading: true, error: false });
    setOpenLeaf(null);
    const extra: Record<string, string> = { fanOutId: picked };
    if (assistant) extra.agentType = assistant;
    if (classification) extra.conversationClassification = classification;
    Promise.resolve().then(() => queryAnalytics('fan_out_leaves', dateRange, extra))
      .then((res) => {
        if (cancelled) return;
        const row = ((res?.data ?? []) as unknown as FanOutDrillRow[]).find((r) => r.fanOutId === picked) ?? null;
        setState({ row, loading: false, error: false });
      })
      .catch(() => { if (!cancelled) setState({ row: null, loading: false, error: true }); });
    return () => { cancelled = true; };
  }, [picked, dateRange, assistant, classification]);

  const row = state.row;
  const tokens = (l: FanOutDrillLeaf) => (l.inputTokens === null && l.outputTokens === null ? '—' : t('admin.processes.fanOut.tokens', { input: l.inputTokens ?? 0, output: l.outputTokens ?? 0 }));
  // THE MODEL, and how many a fallback moved the leaf across when it was more than one.
  const modelCell = (l: FanOutDrillLeaf) => (
    <>
      {l.modelId ? <code>{l.modelId}</code> : '—'}
      {l.modelsUsed.length > 1 && <span className="admin-process-stage-compute">{t('admin.processes.fanOut.fallback', { count: l.modelsUsed.length })}</span>}
    </>
  );
  const guard = (l: FanOutDrillLeaf) => (l.guardrail.input.length + l.guardrail.output.length > 0
    ? t('admin.processes.fanOut.guardFindings', { count: l.guardrail.input.length + l.guardrail.output.length })
    : t('admin.processes.fanOut.guardClean'));
  return (
    <section className="admin-process-fan-out" aria-labelledby="process-fan-out-title" data-testid="process-fan-out-drill">
      <h5 id="process-fan-out-title">
        {t('admin.processes.fanOut.title')}{' '}
        <button type="button" className="btn-link" data-testid="process-fan-out-close" onClick={onClose}>{t('admin.processes.fanOut.close')}</button>
      </h5>
      <p className="admin-help-text">{t('admin.processes.fanOut.help')}</p>
      {fanOutIds.length > 1 && (
        <div className="admin-process-picks" role="group" aria-label={t('admin.processes.fanOut.pick')}>
          {fanOutIds.map((id) => (
            <button key={id} type="button" className={id === picked ? PICKED : UNPICKED} aria-pressed={id === picked}
              data-testid={`process-fan-out-pick-${id}`} onClick={() => setPicked(id)}><code>{id.slice(0, 8)}</code></button>
          ))}
        </div>
      )}
      {state.loading && <p className="admin-tab-empty">{t('admin.processes.fanOut.loading')}</p>}
      {state.error && <p className="admin-tab-empty" role="alert">{t('admin.processes.fanOut.error')}</p>}
      {!state.loading && !state.error && !row && <p className="admin-tab-empty" data-testid="process-fan-out-none">{t('admin.processes.fanOut.none')}</p>}
      {row && (
        <>
          <dl className="admin-process-fan-out-facts" data-testid="process-fan-out-facts">
            <div><dt>{t('admin.processes.fanOut.wall')}</dt><dd data-testid="process-fan-out-wall">{row.wallMs === null ? '—' : fmtDuration(row.wallMs)}</dd></div>
            <div><dt>{t('admin.processes.fanOut.compute')}</dt><dd data-testid="process-fan-out-compute">{fmtDuration(row.computeMs)}</dd></div>
            <div><dt>{t('admin.processes.fanOut.leafCount')}</dt><dd data-testid="process-fan-out-leaf-count">{row.leafCount}</dd></div>
            <div><dt>{t('admin.processes.fanOut.cost')}</dt><dd data-testid="process-fan-out-cost">{fmtUsd(row.totalUsd)}</dd></div>
            {row.partial && <div><dt>{t('admin.processes.fanOut.collation')}</dt><dd className="admin-process-node-flag" data-testid="process-fan-out-partial">{t('admin.processes.fanOut.partial')}</dd></div>}
          </dl>
          <div className="admin-process-fan-out-scroll">
            <table className="admin-process-stage-table" data-testid="process-fan-out-leaves">
              <thead>
                <tr>
                  <th scope="col">{t('admin.processes.fanOut.column.leaf')}</th>
                  <th scope="col">{t('admin.processes.fanOut.column.status')}</th>
                  <th scope="col">{t('admin.processes.fanOut.column.model')}</th>
                  <th scope="col">{t('admin.processes.fanOut.column.tokens')}</th>
                  <th scope="col">{t('admin.processes.fanOut.column.cost')}</th>
                  <th scope="col">{t('admin.processes.fanOut.column.time')}</th>
                  <th scope="col">{t('admin.processes.fanOut.column.iterations')}</th>
                  <th scope="col">{t('admin.processes.fanOut.column.guardrail')}</th>
                </tr>
              </thead>
              <tbody>
                {row.leaves.map((l) => (
                  <React.Fragment key={l.key}>
                    <tr data-testid={`process-fan-out-leaf-${l.key}`}>
                      <th scope="row">
                        <button type="button" className="btn-link" aria-expanded={openLeaf === l.key} data-testid={`process-fan-out-leaf-open-${l.key}`}
                          onClick={() => setOpenLeaf(openLeaf === l.key ? null : l.key)}><code>{l.key}</code></button>
                      </th>
                      <td data-testid={`process-fan-out-leaf-status-${l.key}`}>{t(`admin.processes.fanOut.status.${l.status === 'completed' || l.status === 'partial' ? l.status : 'failed'}`)}</td>
                      <td>{modelCell(l)}</td>
                      <td>{tokens(l)}</td>
                      <td data-testid={`process-fan-out-leaf-cost-${l.key}`}>{fmtUsd(l.usd)}</td>
                      <td>{fmtDuration(l.modelMs + l.toolMs)}</td>
                      <td data-testid={`process-fan-out-leaf-iterations-${l.key}`}>{l.iterations ?? '—'}</td>
                      <td data-testid={`process-fan-out-leaf-guardrail-${l.key}`}>{guard(l)}</td>
                    </tr>
                    {openLeaf === l.key && (
                      <tr data-testid={`process-fan-out-leaf-detail-${l.key}`}>
                        <td colSpan={8}>
                          {l.summary && <p>{l.summary}</p>}
                          {l.error && <p className="admin-process-node-flag">{l.error}</p>}
                          {l.toolCalls.length ? (
                            <ol className="admin-process-fan-out-tools" aria-label={t('admin.processes.fanOut.toolCalls')}>
                              {l.toolCalls.map((c, i) => (
                                <li key={`${c.tool}-${i}`} data-testid={`process-fan-out-tool-${l.key}-${i}`}>
                                  {t('admin.processes.fanOut.toolCall', { tool: c.tool, outcome: t(`admin.processes.fanOut.outcome.${c.outcome === 'ok' || c.outcome === 'refused' ? c.outcome : 'error'}`), time: fmtDuration(c.ms) })}
                                </li>
                              ))}
                            </ol>
                          ) : <p>{t('admin.processes.fanOut.noTools')}</p>}
                          {row.channelArn && !archive.asked && (
                            <button type="button" className={UNPICKED} data-testid={`process-fan-out-archive-open-${l.key}`}
                              onClick={() => openArchive(row.channelArn as string)}>{t('admin.processes.fanOut.archive.open')}</button>
                          )}
                          {archive.asked && (
                            <div data-testid={`process-fan-out-archive-${l.key}`}>
                              <p className="admin-help-text">{t('admin.processes.fanOut.archive.help')}</p>
                              {archive.loading && <p>{t('admin.processes.fanOut.archive.loading')}</p>}
                              {archive.error && <p role="alert">{t('admin.processes.fanOut.archive.error')}</p>}
                              {!archive.loading && !archive.error && !archivedLeaf(l.key) && <p>{t('admin.processes.fanOut.archive.none')}</p>}
                              {archivedLeaf(l.key) && (() => {
                                const a = archivedLeaf(l.key)!;
                                return (
                                  <>
                                    <h4>{t('admin.processes.fanOut.archive.briefing')}</h4>
                                    {a.briefing?.prompt && <pre className="admin-process-fan-out-archive" data-testid={`process-fan-out-archive-briefing-${l.key}`}>{a.briefing.prompt}</pre>}
                                    {a.briefing?.tools && <p>{t('admin.processes.fanOut.archive.tools', { tools: a.briefing.tools.join(', ') })}</p>}
                                    {a.briefing?.modelId && <p>{t('admin.processes.fanOut.archive.model', { model: a.briefing.modelId })}</p>}
                                    <h4>{t('admin.processes.fanOut.archive.result')}</h4>
                                    {a.result ? (
                                      <div data-testid={`process-fan-out-archive-result-${l.key}`}>
                                        {a.result.summary && <p>{a.result.summary}</p>}
                                        {a.result.draft && <pre className="admin-process-fan-out-archive">{a.result.draft}</pre>}
                                        {a.result.proposals?.length ? <p>{t('admin.processes.fanOut.archive.proposals', { kinds: a.result.proposals.map((p) => p.kind).join(', ') })}</p> : null}
                                        {a.result.error && <p className="admin-process-node-flag">{a.result.error}</p>}
                                      </div>
                                    ) : <p>{t('admin.processes.fanOut.archive.noResult')}</p>}
                                    {archive.exchange?.truncated && <p className="admin-help-text">{t('admin.processes.fanOut.archive.truncated')}</p>}
                                  </>
                                );
                              })()}
                            </div>
                          )}
                          {[...l.guardrail.input, ...l.guardrail.output].length > 0 && (
                            <ul aria-label={t('admin.processes.fanOut.column.guardrail')}>
                              {l.guardrail.input.map((f, i) => <li key={`in-${i}`}>{t('admin.processes.fanOut.guardInput', { finding: f })}</li>)}
                              {l.guardrail.output.map((f, i) => <li key={`out-${i}`}>{t('admin.processes.fanOut.guardOutput', { finding: f })}</li>)}
                            </ul>
                          )}
                        </td>
                      </tr>
                    )}
                  </React.Fragment>
                ))}
              </tbody>
            </table>
          </div>
          <p className="admin-help-text" data-testid="process-fan-out-orchestrator">{t('admin.processes.fanOut.orchestrator', { cost: fmtUsd(row.orchestrator.usd) })}</p>
        </>
      )}
    </section>
  );
};

export default FanOutDrill;
