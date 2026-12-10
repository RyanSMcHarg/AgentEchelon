/**
 * THE SESSION POLICY OF ONE ACT (tenet D4: delegate by narrowing a vended, recorded grant). A session minted for one act carries this
 * policy, which allows only the named actions on only the named resources: the role's own grants and boundary still bind, and the
 * session's reach is their intersection with this. The one builder every caller that narrows a session this way uses (the person vend's
 * change as a person, the email reply's post as the relay), so tightening its shape tightens them all.
 */
export interface OneActSessionPolicy {
  Version: '2012-10-17';
  Statement: Array<{ Sid: 'TheOneAct'; Effect: 'Allow'; Action: string[]; Resource: string[] }>;
}

export function oneActSessionPolicy(actions: readonly string[], resources: readonly string[]): OneActSessionPolicy {
  return { Version: '2012-10-17', Statement: [{ Sid: 'TheOneAct', Effect: 'Allow', Action: [...actions], Resource: [...resources] }] };
}
