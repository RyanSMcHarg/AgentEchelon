/**
 * WHICH CALLER SENDS WHICH MAIL: one alias of the transactional mail function per kind of caller, each caller granted the invoke of
 * its own alias alone, and the function sending only the kinds the alias it was invoked through names. So a function that issues
 * claim links cannot send an invitation, and none can send a meeting invitation but the meeting scheduler (tenet D3: the grant is
 * one layer, the function's own check of its alias the second). An invoke through no alias is refused.
 *
 * No SDK import: the stacks read this map to grant each alias, and the function reads it to admit a kind.
 */
export const TRANSACTIONAL_MAIL_ALIASES = {
  /** An invitation's link and the reminder of one (`invitations.ts`). */
  invitation: ['invitation', 'nudge'],
  /** A registration's claim link (`guest-upgrade.ts`). */
  claim: ['claim'],
  /** A vendor account linked to the person (the identity provider's account linker, and a surface's vendor link). */
  'account-linked': ['account-linked'],
  /** An accepted meeting's invitation, and its cancellation (the meeting scheduler). */
  meeting: ['meeting-invitation', 'meeting-cancellation'],
} as const;

export type TransactionalMailAlias = keyof typeof TRANSACTIONAL_MAIL_ALIASES;
export type TransactionalMailKind = (typeof TRANSACTIONAL_MAIL_ALIASES)[TransactionalMailAlias][number];

/** The alias a kind is sent through. */
export function transactionalMailAliasOf(kind: TransactionalMailKind): TransactionalMailAlias {
  for (const [alias, kinds] of Object.entries(TRANSACTIONAL_MAIL_ALIASES)) {
    if ((kinds as readonly string[]).includes(kind)) return alias as TransactionalMailAlias;
  }
  throw new Error(`no alias sends ${kind}`);
}

/** Whether the function, invoked as `invokedArn`, may send `kind`: only through an alias that names it. */
export function aliasAdmits(invokedArn: string | undefined, kind: string): boolean {
  const parts = String(invokedArn || '').split(':');
  // arn:aws:lambda:<region>:<account>:function:<name>:<alias>
  const alias = parts.length === 8 ? parts[7] : '';
  const kinds = (TRANSACTIONAL_MAIL_ALIASES as Record<string, readonly string[]>)[alias];
  return !!kinds && kinds.includes(kind);
}
