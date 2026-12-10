/**
 * The handler's new send grant must carry the archived-channel Deny (ADR-025).
 *
 * WHY THIS EXISTS. `classificationChannelScopedAllow` layers
 * `archivedChannelReadOnlyDeny` automatically when the action list contains a message write, so
 * granting the handler `chime:SendChannelMessage` through that helper gets archived-channel
 * read-only enforcement for free. **Protection that arrives as a side effect is exactly what
 * disappears quietly**: someone adds a raw `PolicyStatement` for the send because it is one line
 * shorter, the Deny silently does not come with it, and an archived conversation becomes writable by
 * the assistant with nothing failing.
 *
 * So this pins both halves: that the helper really does layer the Deny for a write, and that the
 * handler role really does go through the helper.
 */

import { stripComments } from './helpers/strip-comments';
import * as fs from 'fs';
import * as path from 'path';
import {
  classificationChannelScopedAllow,
  ARCHIVE_DENIED_ACTIONS,
} from '../lib/stacks/agent-classification-common';

const APP_INSTANCE = 'arn:aws:chime:us-east-1:111122223333:app-instance/abc';

/** The rendered statements, as IAM sees them. */
const render = (actions: string[]) =>
  // A bot bearer, so this renders the ASSISTANT boundary (ADR-042). The archived-channel Deny these
  // cases are about is layered the same way for either actor, so the choice does not affect them.
  classificationChannelScopedAllow('standard', APP_INSTANCE, actions, {
    actor: 'assistant',
    bearerResources: [`${APP_INSTANCE}/bot/*`],
  }).map((s) => s.toStatementJson() as { Effect: string; Action: string | string[] });

const denies = (actions: string[]) => render(actions).filter((s) => s.Effect === 'Deny');

describe('the archived-channel Deny follows a message write', () => {
  it('is absent for a read-only grant', () => {
    // The negative case matters: if the Deny were layered unconditionally this test suite would pass
    // while proving nothing about the write.
    expect(denies(['chime:DescribeChannel', 'chime:ListChannelMessages'])).toHaveLength(0);
  });

  it('is layered when the grant includes SendChannelMessage', () => {
    expect(denies(['chime:DescribeChannel', 'chime:SendChannelMessage'])).toHaveLength(1);
  });

  it('covers the handler role\'s EXACT action list', () => {
    // The list as the stack passes it. If someone drops the send from the helper and grants it
    // separately, this still passes - which is what the source scan below is for.
    const handlerActions = [
      'chime:DescribeChannel',
      'chime:ListChannelMemberships',
      'chime:ListChannelMessages',
      'chime:SendChannelMessage',
    ];
    expect(denies(handlerActions)).toHaveLength(1);
    expect(ARCHIVE_DENIED_ACTIONS.has('chime:SendChannelMessage')).toBe(true);
  });
});

/**
 * The handler can READ the assignment records it sanctions a duel's alt from.
 *
 * FOUND LIVE, not by reasoning, when the alt was named by a roster: `isSanctionedBattleBot` validates a
 * caller-supplied bot identity on a `/battle` turn and fails CLOSED, the grant was missing, and BOTH
 * SIDES OF EVERY DUEL ANSWERED AS THE SAME BOT. The alt is now named by its own assignment record
 * (§3.7), read through the same classification-scoped subtree grant the handler resolves a Lex bot
 * with, so the two cannot drift apart. A permission whose absence degrades silently needs a test.
 */
describe('the handler can read the alt\'s assignment record', () => {
  const src = fs.readFileSync(
    path.join(__dirname, '../lib/stacks/assistant-profile-stack.ts'),
    'utf8',
  );
  const code = stripComments(src);

  it('grants the path read on this classification\'s assignment subtree to the handler', () => {
    const handlerRole = code.slice(code.indexOf('const routerReads = ()'));
    expect(handlerRole).toMatch(/actions: \['ssm:GetParameter', 'ssm:GetParametersByPath'\],\s*resources: \[\s*`arn:aws:ssm:\$\{this\.region\}:\$\{this\.account\}:parameter\$\{SSM_ROOT\}\/assistant-assignments\/\$\{classification\}`,/);
  });

  it('reads no roster', () => {
    expect(code).not.toMatch(/alt-bot-slots|altBotSlotsRoster|ALT_BOT_SLOTS_ROSTER_PARAM/);
  });
});

describe('the handler role grants its send THROUGH the helper', () => {
  const src = fs.readFileSync(
    path.join(__dirname, '../lib/stacks/assistant-profile-stack.ts'),
    'utf8',
  );
  // Ignore comments: the rationale names the action, and prose must not read as a grant.
  //
  // THE `/*` MUST BE PRECEDED BY WHITESPACE OR A LINE START. The obvious
  // `replace(/\/\*[\s\S]*?\*\//g, '')` is WRONG in this file and silently defeated the scan below:
  // an IAM resource glob like `${appInstanceArn}/user/*` ends in `/*`, which that pattern reads as a
  // comment opener, so everything from the first ARN glob to the next `*/` vanished - including a
  // deliberately planted raw grant. Caught by mutation; the mutant survived until this line was fixed.
  const code = stripComments(src);

  it('names SendChannelMessage only inside classificationChannelScopedAllow calls', () => {
    // Every occurrence of the action in code must sit within a helper call. A bare
    // `new iam.PolicyStatement({ actions: ['chime:SendChannelMessage'] ... })` would grant the write
    // with no Deny attached, which is the regression this file exists to catch.
    //
    // ZERO IS A PASS, and the reason is the stronger property: the handler role holds no send at all.
    // Everything the router says goes out on the routed assistant's session, whose acting role carries
    // the archived-channel Deny (asserted below).
    const occurrences = (code.match(/'chime:SendChannelMessage'/g) || []).length;
    const withinHelper = (code.match(/classificationChannelScopedAllow\([^)]*'chime:SendChannelMessage'/gs) || []).length;
    expect(withinHelper).toBe(occurrences);
  });

  it('puts the archived-channel Deny in the boundary of the acting role the assistant posts through', () => {
    const common = stripComments(fs.readFileSync(path.join(__dirname, '../lib/stacks/agent-classification-common.ts'), 'utf8'));
    const acting = common.slice(common.indexOf('export function assistantActingRole('));
    const tagPin = acting.indexOf('const tagPin');
    // In the boundary, a limit over every grant the role holds; and only there, so one place answers it.
    expect(acting.slice(0, tagPin)).toContain('archivedChannelReadOnlyDeny(opts.appInstanceArn)');
    expect(acting.slice(tagPin, acting.indexOf('return { role, boundary }'))).not.toContain('archivedChannelReadOnlyDeny');
  });
});

/**
 * EVERY ROLE ALLOWED TO SEND INTO A CHANNEL CARRIES THE ARCHIVED-CHANNEL DENY (ADR-017, ADR-025), whatever built its grant: an
 * archived conversation is read-only for every chat-plane writer. Synthesized with every capability, a sending and receiving
 * connector, a twilio connector (its relay) and a slack connector (its person vend's posting role), so the next role that sends
 * cannot miss it. A Deny in the role's own policies or in its permissions boundary counts.
 */
describe('every role that may send into a channel holds the archived-channel deny, for every message write it allows', () => {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { synthesizeVariant, SYNTH_CAPABILITIES, SYNTH_CONNECTORS, SYNTH_CALL_CARRIER, SYNTH_WEBHOOK_CONNECTORS } = require('../lib/docs/api-contract');
  type Stmt = { Sid?: string; Effect?: string; Action?: unknown; Resource?: unknown; Condition?: Record<string, Record<string, unknown>> };
  const list = (v: unknown): any[] => (Array.isArray(v) ? v : v === undefined ? [] : [v]);
  const sends = (s: Stmt) => s.Effect === 'Allow' && list(s.Action).some((a: string) => /^chime:(\*|SendChannelMessage|\*ChannelMessage\*?)$/i.test(a))
    && list(s.Resource).some((r) => JSON.stringify(r).includes('/channel/') || r === '*');
  const WRITES = ['chime:SendChannelMessage', 'chime:UpdateChannelMessage', 'chime:RedactChannelMessage'];
  const archiveDeny = (s: Stmt) => s.Effect === 'Deny' && list(s.Action).includes('chime:SendChannelMessage')
    && s.Condition?.StringEquals?.['aws:ResourceTag/archived'] === 'true';

  it('no role sends into a channel without it', () => {
    const templates = synthesizeVariant(path.resolve(__dirname, '..', '..'), {
      id: 'archive-deny-every-sender',
      context: { analyticsMode: 'aurora', capabilities: [...SYNTH_CAPABILITIES], connectors: [...SYNTH_CONNECTORS, SYNTH_CALL_CARRIER, ...SYNTH_WEBHOOK_CONNECTORS], enableLiveDrift: 'true' },
    }) as Record<string, { Resources?: Record<string, { Type: string; Properties?: any }> }>;
    const missing: string[] = [];
    let senders = 0;
    for (const [stack, t] of Object.entries(templates)) {
      const res = t.Resources ?? {};
      for (const [roleId, role] of Object.entries(res).filter(([, r]) => r.Type === 'AWS::IAM::Role')) {
        const attached = list(role.Properties?.ManagedPolicyArns).map((a: any) => a?.Ref).filter(Boolean);
        const own: Stmt[] = [
          ...list(role.Properties?.Policies).flatMap((p: any) => list(p.PolicyDocument?.Statement)),
          ...Object.entries(res).filter(([id, r]) => (r.Type === 'AWS::IAM::Policy' || r.Type === 'AWS::IAM::ManagedPolicy')
            && (list(r.Properties?.Roles).some((x: any) => x?.Ref === roleId) || attached.includes(id)))
            .flatMap(([, r]) => list(r.Properties?.PolicyDocument?.Statement)),
        ];
        const boundaryId = role.Properties?.PermissionsBoundary?.Ref;
        const boundary: Stmt[] = boundaryId ? list(res[boundaryId]?.Properties?.PolicyDocument?.Statement) : [];
        if (!own.some(sends)) continue;
        senders += 1;
        // The deploy-time provider that builds the app instance holds `chime:*` and runs only when CloudFormation does.
        if (/CustomMessagingResourcesCustomResourceProviderRole/.test(roleId)) continue;
        // The service admin plane moderates across conversations, an archived one included; it is not a chat-plane writer.
        if (/^ExchangeRoleAdminPlane[0-9A-F]{8}$/.test(roleId)) continue;
        if (!own.some(archiveDeny) && !boundary.some(archiveDeny)) missing.push(`${stack}/${roleId}`);
        // EVERY MESSAGE WRITE IT ALLOWS on a channel (a send, an update, a redaction) is one its archived deny refuses.
        const allowed = new Set(own.filter((st) => st.Effect === 'Allow' && list(st.Resource).some((r) => JSON.stringify(r).includes('/channel/') || r === '*'))
          .flatMap((st) => list(st.Action)).flatMap((x: string) => WRITES.filter((w) => w === x || new RegExp(`^${String(x).replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`).test(w))));
        const denied = new Set([...own, ...boundary].filter((st) => st.Effect === 'Deny' && st.Condition?.StringEquals?.['aws:ResourceTag/archived'] === 'true').flatMap((st) => list(st.Action)));
        for (const w of allowed) if (!denied.has(w)) missing.push(`${stack}/${roleId} ${w}`);
      }
    }
    expect(senders).toBeGreaterThan(3);
    expect(missing).toEqual([]);
  }, 600_000);
});
