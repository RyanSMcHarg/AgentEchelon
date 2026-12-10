/**
 * The welcome orientation and onboarding intake the router opens a conversation with.
 *
 * Read from the serving version of the turn's assistant, else from the deployment's SSM parameter, and
 * cached only once a load succeeds, so a welcome that fires before its parameter is written does not
 * pin the generic greeting for the container's life.
 */
import { defaultProfileRegistry as profiles } from '../../../../lib/profile-registry';
import { deploymentCopyAppliesTo, deploymentCopySkipped } from '../deployment-copy-scope.js';
import { resolveEnrollment } from '../experiment-manager.js';
import { enrollmentMayApply, enrollmentOf } from '../experiment-enrollment.js';
import { getModelCatalog } from '../../../../lib/config/model-strategy';
import { resolveActiveProfile, resolveFromDefinition } from '../active-profile.js';
import { welcomeWorkflowOf, welcomePlan, type WelcomePlan, type EventWorkflow } from '../event-workflow.js';
import type { ProfileDefinition } from '../active-profile.js';
import { parseWelcomeOrientationDetailed, selectOpening, withDeploymentOpening, type WelcomeOrientation } from '../welcome-orientation.js';
import { loadIntakeConfig, type IntakeConfig } from '../onboarding-intake.js';
import { hydrateBodies } from '../profile-bodies.js';
import { AWS_REGION, SSM_ROOT, STATIC_CLASSIFICATION, ssmClient, getSsmParam, readSsmParam } from './router-env.js';

/**
 * The onboarding intake in force for the turn's assistant: its SERVING VERSION's, else the deployment's.
 *
 * ONE RESOLUTION, TWO CALL SITES. The welcome starts an intake and a later turn reads an answer
 * against it. Both pass the turn's assistant profile (`turnAssistantProfile`), so both resolve the same
 * assistant; if they resolved differently the person would be asked one assistant's questions and
 * have their answers checked against another's field list, which `intakeAsStarted` refuses - it would
 * strand them mid-intake with a warning in the log and no way forward.
 *
 * Resolved through the same 30-second profile cache as the pack and the classifier model, so on any
 * turn that has already resolved the profile this costs nothing, and an activation converges without a
 * redeploy. Fails to the deployment seam rather than to no onboarding: an unreadable version must not
 * silently stop introducing the assistant to people who have not met it.
 *
 * THE DEPLOYMENT SEAM IS THE PRIMARY'S. `ONBOARDING_INTAKE` / `ONBOARDING_INTAKE_PARAM` is one config
 * per classification, seeded for the assistant the classification names, so a second assistant whose
 * version carries no intake gets none rather than the primary's questions (`deploymentCopyAppliesTo`,
 * the rule the persona and the welcome follow).
 */
export async function intakeForAssistant(profileName: string, classification: string): Promise<IntakeConfig | null> {
  try {
    const active = await resolveActiveProfile(profileName, { ssm: ssmClient, ssmRoot: SSM_ROOT });
    if (active?.onboarding) return active.onboarding;
  } catch (error) {
    console.error('[Router][Onboarding] profile intake resolution failed (using the deployment seam):', error);
  }
  const primaryName = profiles.profileFor(classification)?.name;
  if (primaryName && !deploymentCopyAppliesTo(profileName, primaryName)) {
    console.log(deploymentCopySkipped('onboarding intake', profileName, primaryName));
    return null;
  }
  return loadIntakeConfig(getSsmParam);
}

// Welcome orientation is CONFIG-DRIVEN (SPEC: config not code). A deployment may point
// ASSISTANT_WELCOME_PARAM at an SSM param holding per-assistant orientation JSON (company, access
// blurb, example prompts, platform note) that the demo seeds; absent it, the welcome is the generic
// platform greeting. Hydrated once per container (the welcome path stays instant) — a fetch failure
// falls back to generic rather than erroring the greeting.
export const WELCOME_PARAM = process.env.ASSISTANT_WELCOME_PARAM || '';

// Cache only a SUCCESSFUL load — never pin an absent/null result, so a welcome that fires before the
// param is written doesn't lock the container into the generic greeting for its whole lifetime.
let welcomeOrientationCache: WelcomeOrientation | null = null;

interface WelcomeOrientationLoad {
  orientation: WelcomeOrientation | null;
  /** True when this deployment declares a welcome parameter, so config was EXPECTED to be there. */
  expected: boolean;
  /** Everything wrong with the configured value: read failures plus per-field parse rejections. */
  issues: string[];
  /**
   * The assistant's own opening text for THIS kind of room, when its welcome's opening step carries one.
   *
   * Resolved here rather than at the call site because this function is already the one place that
   * reads the answering assistant's profile, and a second reader would be a second chance for the two
   * to disagree about which assistant is speaking.
   */
  template?: string;
  /**
   * THE WELCOME `WelcomeIntent` STARTS in this kind of room (W1): the version's `assistant-joined` workflow its type
   * selects, else the platform's `welcome`, read from the same profile read, so knowing it costs the welcome no read of
   * its own. The platform's when the profile cannot be read.
   */
  welcome: { name: string; workflow: EventWorkflow; declared: boolean };
  /** How that welcome is said (`welcomePlan`): by the intent's reply, or by a run. */
  plan: WelcomePlan;
  /** The version the welcome is served from, and the experiment arm's definition when an arm serves it. */
  served?: ServedWelcomeVersion;
}

export interface ServedWelcomeVersion {
  version: Awaited<ReturnType<typeof resolveActiveProfile>>;
  /** Present when the conversation's experiment arm serves the version, for the processor to serve it too. */
  variantProfile?: import('../active-profile.js').ProfileDefinition;
}

/**
 * THE VERSION A WELCOME IS SERVED FROM: the conversation's experiment arm when it is enrolled, as an ordinary turn
 * is served (DESIGN-EXPERIMENTS-BATTLE-DECISION-LOOP section 3.5), else the active version.
 *
 * THE ENROLLMENT IS READ ONLY WHEN IT CAN MATTER (SPEC-WELCOME-AND-CONTEXT FR2). The container's cached list of
 * enrollable experiments decides it with no read (`enrollmentMayApply`): when no conversation-scoped experiment is
 * live for this classification, the welcome reads only the active version, as it always did. When one is, or this
 * container holds no fresh list yet, the enrollment is read beside the active version, never after it.
 */
export async function servedWelcomeVersion(profileName: string, channelArn: string | undefined): Promise<ServedWelcomeVersion> {
  const classification = STATIC_CLASSIFICATION as Parameters<typeof enrollmentOf>[1];
  const mayEnroll = !!channelArn && !!STATIC_CLASSIFICATION && !profiles.roleOfAlt(profileName)
    && enrollmentMayApply(classification) !== false;
  if (!mayEnroll) return { version: await resolveActiveProfile(profileName, { ssm: ssmClient, ssmRoot: SSM_ROOT }) };
  const armRead = enrollmentOf(channelArn!, classification)
    .then((e) => (e ? resolveEnrollment(e, classification, channelArn!, getModelCatalog(AWS_REGION, process.env.AWS_ACCOUNT_ID || '')) : null))
    .catch(() => null);
  const [active, arm] = await Promise.all([resolveActiveProfile(profileName, { ssm: ssmClient, ssmRoot: SSM_ROOT }), armRead]);
  if (arm?.variantProfile) {
    try {
      return { version: resolveFromDefinition(await hydrateBodies(arm.variantProfile), profileName), variantProfile: arm.variantProfile };
    } catch (err) {
      console.warn('[Router] the conversation\'s experiment version could not be read for its welcome; the active version serves it', { err: (err as Error)?.name });
    }
  }
  return { version: active };
}

/**
 * THE ASSISTANT'S OWN WELCOME FIRST, THE CLASSIFICATION'S ONLY AS A FALLBACK.
 *
 * The welcome is an INTENT, so it belongs to the assistant that answers it rather than to the room it
 * happens in. It was read from a per-classification SSM parameter and cached on the module, so two
 * assistants in one classification introduced themselves identically - the ops assistant opened by
 * describing itself as the business advisor and offering to compile ARR reports.
 *
 * A version's welcome workflow therefore wins (W1), which also makes the opening line something a product
 * manager edits, validates, activates and rolls back like any other behavior. A version that declares none
 * runs the platform's `welcome`, whose opening step falls through to the deployment's configured
 * orientation, which is every single-assistant classification unchanged.
 *
 * NOT CACHED PER CONTAINER when it comes from a profile: `resolveActiveProfile` has its own 30-second
 * cache keyed by profile name, which is the right grain. The module-level cache below is kept for the
 * classification parameter only, and caching a per-assistant value there is exactly the bug being
 * fixed, one layer down.
 */
export async function loadWelcomeFor(
  profileName: string | undefined,
  /**
   * The ROOM's classification, which is also the assistant's: an assistant acts in exactly one (ADR-042).
   *
   * PASSED IN RATHER THAN DERIVED FROM `profileName`, and the difference is the whole fix. The obvious
   * version asked `profiles.classificationFor(assistant)`, which finds the classification whose `profile`
   * field NAMES that assistant - so it answers `premium` for `advisor` and **undefined** for
   * `ops-premium`, because an additional role's assistant is declared as a profile and is named by no
   * classification. The gate below would then have read "primary unknown, allow the copy" for exactly
   * the assistant it exists to refuse, and the defect would have survived the fix that was written for it.
   */
  classification: string | undefined,
  /** The kind of room this is, so the assistant can open differently in an alert room. */
  conversationType: string | undefined,
  /** The conversation, whose experiment arm decides which version is served. */
  channelArn?: string,
): Promise<WelcomeOrientationLoad> {
  let welcome = welcomeWorkflowOf(undefined, conversationType);
  let plan = welcomePlan(welcome.workflow);
  let served: ServedWelcomeVersion | undefined;
  let own: ReturnType<typeof selectOpening> = null;
  if (profileName) {
    try {
      served = await servedWelcomeVersion(profileName, channelArn);
      const active = served.version;
      // THE WELCOME IS THE VERSION'S `assistant-joined` WORKFLOW (W1), selected by the room's conversation type.
      welcome = welcomeWorkflowOf(active.eventWorkflows, conversationType);
      plan = welcomePlan(welcome.workflow);
      // ── THROUGH THE SAME PARSER THE DEPLOYMENT PARAMETER GOES THROUGH ────────────────────────────
      //
      // The parser rejects the PER-CONVERSATION fields (`topic`, `priorSubject`, `parentRef`,
      // `quotedMessage`) because those carry member trust and a version must not be able to set them;
      // and it type-checks and caps `examples`, so a string or a number there never reaches
      // `composeWelcome`.
      //
      // A version is edited at runtime by whoever holds `manage-profiles`, so it is the LESS trusted
      // of the two sources, not the more. Parsing a JSON round-trip rather than the object keeps one
      // implementation of that contract.
      // THE ASSISTANT'S OPENING FOR THIS KIND OF ROOM: the template step of the welcome its type selects. An opening
      // step with no field of its own falls through to the deployment copy. The console's preview reads an opening
      // through the same function, so it shows what this posts.
      own = selectOpening(plan.opening);
      if (own?.issues.length) {
        console.warn('[Router] the assistant\'s own welcome carries fields it may not set; they are '
          + 'ignored and the rest is used', { profileName, issues: own.issues });
      }
    } catch (err) {
      // Falls through to the classification's copy rather than failing the greeting: a welcome that
      // cannot be resolved must still be a welcome, and the deployment's own is the honest default.
      console.warn('[Router] could not read the assistant\'s own welcome; using the classification copy',
        { profileName, err: err instanceof Error ? err.message : String(err) });
    }
  }
  // ── THE CLASSIFICATION'S COPY BELONGS TO THE ASSISTANT THE CLASSIFICATION NAMES ────────────────
  //
  // The comment above says a profile declaring no welcome "falls through to the deployment's
  // configured orientation, which is every single-assistant classification unchanged" - and that was
  // the whole fix while a classification held one assistant. It does not hold for two. Measured on
  // this deployment: NEITHER premium assistant's active version carries a `welcome`, so both fall
  // through to `assistant/premium/welcome-orientation` and both introduce themselves as the advisor.
  // The per-assistant cache one layer down is correct and simply has nothing to cache.
  //
  // So the fallback is scoped to the primary. A second assistant with no welcome of its own gets the
  // platform default, which says nothing specific rather than something specific and false.
  // `profileFor`, not `requireProfileFor`: the latter THROWS on a classification the config does not
  // declare, and the channel tag is an outside value, so the absence is a real answer here. A throw
  // would kill a welcome over a question that has a perfectly good "unknown".
  const classificationPrimary = classification ? profiles.profileFor(classification)?.name : undefined;
  const primary = !(profileName && classificationPrimary && !deploymentCopyAppliesTo(profileName, classificationPrimary));
  if (!primary) console.log(deploymentCopySkipped('welcome orientation', profileName!, classificationPrimary!));
  // THE OPENING'S OWN FIELDS LAYER OVER THE DEPLOYMENT'S, field by field (`withDeploymentOpening`): an opening that sets
  // only its suggested prompts keeps the deployment's company, access line and note, and a field it leaves blank is the
  // deployment's. The console's preview composes through the same function, so it shows what this posts.
  if (own?.template || own?.orientation) {
    const deployment = primary ? await loadWelcomeOrientation() : undefined;
    return {
      orientation: withDeploymentOpening(own.orientation, deployment?.orientation),
      expected: true,
      issues: [...own.issues, ...(deployment?.issues ?? [])],
      ...(own.template ? { template: own.template } : {}),
      welcome, plan, served,
    };
  }
  if (!primary) return { orientation: null, expected: false, issues: [], welcome, plan, served };
  return { ...(await loadWelcomeOrientation()), welcome, plan, served };
}

async function loadWelcomeOrientation(): Promise<Omit<WelcomeOrientationLoad, 'welcome' | 'plan'>> {
  if (welcomeOrientationCache) return { orientation: welcomeOrientationCache, expected: true, issues: [] };
  // No parameter declared at all: the platform default. Not a misconfiguration.
  if (!WELCOME_PARAM) return { orientation: null, expected: false, issues: [] };

  const read = await readSsmParam(WELCOME_PARAM);
  if (read.notFound) {
    // DECLARED BUT NEVER SEEDED - the ordinary state of any deployment that has not run the demo
    // seeder, which is the only thing that writes this parameter. The stack always sets the env var,
    // so "the deployment names a parameter" says nothing about whether an operator chose to configure
    // one. Treating that as a config defect made every WelcomeIntent on a stock deployment log an
    // error and emit `welcome_orientation_unusable` - contradicting this module's own contract that
    // un-configured deployments are unaffected, turning the alerting metric into permanent noise, and
    // tripping the e2e handler-error gate. Same treatment as a blank value: serve the generic welcome.
    return { orientation: null, expected: false, issues: [] };
  }
  if (read.error) {
    // A DENIED read is the dangerous one, and is still a defect: it looks exactly like "not
    // configured" at runtime, and the stack DOES grant this parameter, so a denial means the grant or
    // the parameter name has drifted.
    return {
      orientation: null,
      expected: true,
      issues: [`${WELCOME_PARAM} could not be read (${read.error})`],
    };
  }

  const parsed = parseWelcomeOrientationDetailed(read.value);
  if (parsed.orientation) welcomeOrientationCache = parsed.orientation;
  return { orientation: parsed.orientation, expected: true, issues: parsed.issues };
}
