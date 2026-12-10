/**
 * WHAT EVERY INGRESSAPI ROUTE READS OF ITS REQUEST, AND HOW IT COUNTS A REFUSAL (ADR-056; `twilio-ingress.ts`, `slack-ingress.ts`,
 * `zoom-ingress.ts`).
 *
 * A route reads its path, a header by name, the source address, the raw body exactly as it arrived (decoded only from API Gateway's
 * base64) and whether a query string came with it. A refusal is counted as a metric by vendor and reason (`IngressRefused`) and
 * logged as an audit line carrying the connector, the kind and the reason alone: never a header value, a body or an address.
 */
import { emitEmfMetric } from './emf-metrics.js';

export interface IngressResult { statusCode: number; headers: Record<string, string>; body: string }

export const answer = (statusCode: number, body = '', type = 'text/plain'): IngressResult => ({ statusCode, headers: { 'Content-Type': type }, body });

export const headerOf = (event: any, name: string): string | undefined => {
  const headers = (event?.headers ?? {}) as Record<string, unknown>;
  const hit = Object.entries(headers).find(([k]) => k.toLowerCase() === name.toLowerCase());
  return typeof hit?.[1] === 'string' ? hit[1] : undefined;
};

export const sourceIpOf = (event: any): string | null => {
  const ip = event?.requestContext?.identity?.sourceIp ?? event?.requestContext?.http?.sourceIp;
  return typeof ip === 'string' && ip ? ip : null;
};

export const pathOf = (event: any): string => String(event?.path ?? event?.rawPath ?? '');

export const methodOf = (event: any): string => String(event?.httpMethod ?? event?.requestContext?.http?.method ?? '').toUpperCase();

/** The body exactly as the vendor sent it: API Gateway's base64 decoded, nothing else changed. */
export const rawBodyOf = (event: any): string =>
  (typeof event?.body === 'string' ? (event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body) : '');

/** Whether any query string came with the request: the URLs a vendor is given carry none. */
export const hasQuery = (event: any): boolean => {
  const query = event?.queryStringParameters ?? event?.rawQueryString;
  return !!query && (typeof query === 'string' ? query.length > 0 : Object.keys(query).length > 0);
};

/** The namespace the ingress counts in. */
export const INGRESS_METRIC_NAMESPACE = 'AgentEchelon/Ingress';

/** Count one refusal, by vendor, connector and reason, and log it without a value the request carried. */
export function countRefusal(vendor: string, connectorId: string, kind: string, reason: string): void {
  emitEmfMetric({
    namespace: INGRESS_METRIC_NAMESPACE,
    metrics: [{ name: 'IngressRefused', unit: 'Count' }],
    dimensionSets: [['Vendor', 'Reason'], ['Vendor', 'Connector']],
    properties: { Vendor: vendor, Connector: connectorId, Reason: reason, Kind: kind, IngressRefused: 1 },
  });
}

/** Count one delivery the route accepted (queued or claimed), by vendor and connector. */
export function countAccepted(vendor: string, connectorId: string, kind: string): void {
  emitEmfMetric({
    namespace: INGRESS_METRIC_NAMESPACE,
    metrics: [{ name: 'IngressAccepted', unit: 'Count' }],
    dimensionSets: [['Vendor', 'Connector']],
    properties: { Vendor: vendor, Connector: connectorId, Kind: kind, IngressAccepted: 1 },
  });
}
