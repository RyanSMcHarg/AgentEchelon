/**
 * THE IDENTITY PROVIDER'S ACCOUNT LINKER (SPEC-CONNECTORS, "Linking from the identity provider's assignment"): invoked by each
 * provisioning issuer's rule on its partner event bus, whose resource policy admits that rule alone, and by the operator's catch-up
 * (`npm run idp-links -- reconcile`, `npm run idp-links -- unlink`). Everything it decides is `lib/idp-account-linker.ts`; this file wires
 * its effects. A notice it could not tell the admins fails the invocation once everything else is done, so an event is retried and
 * then kept in the dead-letter queue, whose alarm says so, and the operator's call answers an error.
 *
 * Its role (`IdpAccountLinker`, `lib/constructs/idp-account-linker.ts`) reads the provisioning issuers' rows, writes its declared
 * connectors' rows alone, reads its issuers' API client secrets alone, records to the access log and raises `ae.alert` alone, under a
 * boundary that denies every sign-in row, every marker and every other secret.
 */
import { randomBytes } from 'crypto';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { runtimeConnectors } from '../../lib/config/connectors';
import { loadProfileRegistry } from '../../lib/profile-registry';
import { idpApiClientSecretName, runtimeIdpProvisioningOf } from '../../lib/config/idp-provisioning';
import { callerArnFromSts, handleLinkerInput, spendCallerProof, type LinkerDeps, type LinkOutcome } from './lib/idp-account-linker.js';
import { IDP_ADAPTERS } from './lib/idp-provisioning/registry.js';
import type { FetchLike } from './lib/idp-provisioning/adapter.js';
import { recordAccess, recordRefusal } from './lib/access-log.js';
import { postAdminNotice } from './lib/admin-notice.js';
import { invokeTransactionalMail } from './lib/transactional-mail.js';
import { removeUnlinkedAccount } from './lib/client-surface/unlink-removal.js';
import { unlinkRemovalDeps } from './lib/client-surface/unlink-removal-deps.js';
import { readCachedSecret } from './lib/secret-cache.js';

let deps: LinkerDeps | null = null;
/** The linker's own AWS account, from the ARN it was invoked by (its context), which an operator's proof must be signed in. */
let ownAccount = '';

function defaultDeps(): LinkerDeps {
  if (deps) return deps;
  const region = process.env.AWS_REGION || 'us-east-1';
  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({ region }));
  const prefix = process.env.IDP_SECRET_PREFIX || '';
  deps = {
    doc,
    identitiesTable: process.env.IDENTITIES_TABLE || '',
    // THE SAME HOLD A PERSON'S OWN LINK CLAIMS, so the two never both stand.
    stateTable: process.env.LINK_STATE_TABLE || undefined,
    // THE DECLARED PROVISIONING AND ITS CONNECTORS ALONE; unreadable, and there is none (fail closed).
    provisioning: runtimeIdpProvisioningOf(process.env.IDP_PROVISIONING),
    connectors: runtimeConnectors(process.env.CONNECTORS),
    adapters: IDP_ADAPTERS,
    api: (issuerId) => ({
      fetch: globalThis.fetch as unknown as FetchLike,
      // THE ISSUER'S API CLIENT, through the one secret cache every Lambda reads its secrets through.
      secret: async () => JSON.parse(await readCachedSecret({ secretId: idpApiClientSecretName(prefix, issuerId) })),
      now: () => new Date(),
      random: (n) => randomBytes(n),
    }),
    audit: (line) => recordAccess(line, { doc }),
    refusal: (line) => recordRefusal(line, { doc }),
    notice: (n) => postAdminNotice(n),
    // EVERY NEW LINK IS TOLD TO ITS PERSON, as a link the person made is.
    notifyLinked: (person, connector) => invokeTransactionalMail({ mail: 'account-linked', personArn: person.personArn, vendor: connector.vendor }),
    // A REMOVED CLIENT SURFACE ACCOUNT LEAVES THE PERSON'S BOUND CHANNELS AT ONCE, as the person's own unlink does.
    onUnlinked: (person, connector, subject) => removeUnlinkedAccount(person.personArn, connector.id, subject, unlinkRemovalDeps(doc, connector.slack?.classification ?? '')),
    // AN OPERATOR'S ACTION, AS STS PROVES ITS SIGNER: the signed request sent to this region's own STS endpoint, and nowhere else, a
    // principal of this account alone, and each proof spent once in the access log.
    callerArn: (proof, digest) => callerArnFromSts(proof, digest, region, globalThis.fetch as never, ownAccount),
    appInstanceArn: process.env.APP_INSTANCE_ARN || undefined,
    spendProof: (proof) => spendCallerProof(proof, { doc, table: process.env.ACCESS_LOG_TABLE || '' }),
  };
  return deps;
}

export async function handler(input: unknown, context?: { invokedFunctionArn?: string; getRemainingTimeInMillis?: () => number }): Promise<{ outcomes: LinkOutcome[] }> {
  await loadProfileRegistry();
  ownAccount = /^arn:aws[a-z-]*:lambda:[a-z0-9-]+:(\d{12}):function:/.exec(context?.invokedFunctionArn ?? '')?.[1] ?? '';
  // THE INVOCATION'S END: a catch-up stops before it with an outcome that says so, rather than being cut off by the timeout.
  const remaining = context?.getRemainingTimeInMillis?.();
  const outcomes = await handleLinkerInput(input, defaultDeps(), typeof remaining === 'number' ? { deadline: Date.now() + remaining } : {});
  // WHAT HAPPENED, BY RESULT: never a vendor or provider id in the log.
  console.log(JSON.stringify({ _idpLinker: outcomes.map((o) => ({ issuer: o.issuerId, connector: o.connectorId, result: o.result, reason: o.reason, ...(o.failed ? { failed: true } : {}) })) }));
  // A NOTICE THE ADMINS WERE NOT TOLD fails the invocation, after every change it made: an event is retried, then kept and alarmed.
  const untold = outcomes.filter((o) => o.untold).length;
  if (untold) throw new Error(`${untold} admin notice(s) could not be told; the outcomes above stand`);
  return { outcomes };
}
