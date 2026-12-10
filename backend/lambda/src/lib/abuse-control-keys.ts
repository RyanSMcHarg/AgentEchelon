/**
 * The keys of the abuse-controls table that name a person, in one place, so the writer
 * (`abuse-controls.ts`) and offboarding (`offboarding.ts`), which removes them by key, cannot drift.
 */

/** A counter row's lifetime: the 1 h window plus slack before it expires. */
export const BUDGET_TTL_SECONDS = 7200;

/** The UTC hour a counter row is keyed on, `YYYY-MM-DDTHH`. */
export const hourKeyAt = (at: Date): string => at.toISOString().slice(0, 13);

/** One person's model-spend counter for one hour. */
export const userBudgetKey = (personId: string, hour: string): string => `${ABUSE_KEY_FAMILIES.budget}user#${personId}#${hour}`;

/**
 * THE KEY FAMILIES OF THE ABUSE-CONTROLS TABLE, each by its leading prefix, named once for the writers here and for the IAM
 * condition (`dynamodb:LeadingKeys`) that keeps each function to the families it writes and reads (`abuseControlsWiring`).
 * None carries a classification: the table is keyed by the person, the correlation or the hour, and the classification is
 * carried on the turn rather than sharded on (tenet D13), so a family is bounded by its prefix and not by a classification.
 */
export const ABUSE_KEY_FAMILIES = {
  /** A delivery's one claim (`claimCorrelation`, `hasCorrelationClaim`), a channel flow delivery's included (`dedup#flow-<id>`). */
  dedup: 'dedup#',
  /** A turn's correlation to its placeholder message (`claimPlaceholderMapping`, `readPlaceholderMapping`). */
  correlation: 'corr#',
  /** The per-person and global model-spend counters (`checkAndConsumeBudget`). */
  budget: 'budget#',
  /** The per-person rate-limit counter (`checkRateLimit`). */
  rateLimit: 'ratelimit#',
  /** A person's link fetches this hour (`checkLinkFetchLimit`, DESIGN-URL-FETCH-TOOL section 9). */
  linkFetch: 'linkfetch#',
  /** An operator notice claimed once (`claimNoticeOnce`): the required fan-out's configuration hold. */
  noticeOnce: 'notice-once#',
  /** A relayed decision's release, which a turn spends once (`spendDecisionRelease`, `STEP_UP_ROW_PREFIXES.release`). */
  stepUpRelease: 'step-up-release#',
} as const;
