/**
 * A TURN ANSWERS THE PERSON'S CURRENT CLEARANCE, AND ONLY THIS SYSTEM DECLARES A TURN'S ATTRIBUTES.
 *
 * A session vended before a downgrade can still post for its remaining life, so the router ends a turn
 * whose sender holds a clearance that does not reach the conversation, and a turn whose sender's clearance cannot be
 * established (a person removed from their pool, or a directory that cannot answer): only a clearance it read answers. And a turn that arrives through Amazon Lex carries none of the
 * `AE.*` attributes the system writes for a turn it dispatched to itself.
 *
 * Asserted against the router SOURCE, like the neighboring claim guards: observing either needs a whole turn.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { routerSource } from '../helpers/router-source';

const router = routerSource();

describe('the clearance a turn reads', () => {
  const start = router.indexOf('if (!scopedByIssuer && !senderReach.includes(channelClassification)) {');
  const check = router.slice(start, router.indexOf('A SENDER WHOSE ISSUER DECIDES ONLY FROM A TOKEN', start));

  it('ends the turn when the clearance does not reach the conversation, and when it cannot be established', () => {
    expect(start).toBeGreaterThan(-1);
    // An unresolved clearance reaches nothing, so it enters this branch; nothing in it lets that turn go on.
    expect(check).not.toContain('if (userClearance !== undefined) {');
    expect(check).toContain("userClearance === undefined ? 'the sender\\'s clearance could not be established'");
    expect(check).toContain('return formatLexSilentResponse(event);');
  });

  it('decides from every classification the sender holds, not the default alone (ADR-073)', () => {
    expect(router).toMatch(/const userHeld = scopedByIssuer \? undefined : resolvedClearance\.held;/);
    expect(router).toMatch(/const senderReach = profiles\.reachOf\(\{ token: userClearance, adminPlane: [^}]*held: userHeld \}\);/);
  });

  it('is reported to the person and an administrator, never silent', () => {
    expect(check).toContain('reportTurnNotStarted(');
    expect(check).toContain("refusedAt: 'sender-reach'");
  });
});

describe('the attributes a Lex turn carries', () => {
  it('drops every AE.* attribute from anything that did not come through the system itself', () => {
    expect(router).toMatch(/\.aeTurn\)\s+: withoutDeclaredTurnAttributes\(rawEvent as LexEvent\);/);
    expect(router).toContain("filter(([k]) => !k.startsWith('AE.'))");
  });
});
