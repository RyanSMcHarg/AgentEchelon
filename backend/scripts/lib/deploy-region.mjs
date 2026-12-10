/**
 * THE ONE REGION A DEPLOY RUNS IN, resolved the way the CDK CLI resolves it and then pinned for every
 * step that follows.
 *
 * The CDK CLI takes `AWS_REGION`, then `AWS_DEFAULT_REGION`, then the profile's configured region, then
 * `us-east-1`. A script that read `AWS_REGION` alone would send the stacks to the profile's region and
 * look up their outputs, sync context and publish the frontend in `us-east-1`. So each deploy script
 * resolves the region in the CLI's order and writes it to `AWS_REGION`, which the CDK CLI and every child
 * step then read: one region, named once.
 */

/** The configured region of the active profile, as the AWS SDK reads it (`AWS_PROFILE`, else `default`). */
async function profileRegion() {
  const { CloudFormationClient } = await import('@aws-sdk/client-cloudformation');
  return new CloudFormationClient({}).config.region();
}

export async function resolveDeployRegion(env = process.env, readProfileRegion = profileRegion) {
  const fromEnv = env.AWS_REGION || env.AWS_DEFAULT_REGION;
  if (fromEnv) return fromEnv;
  try {
    const fromProfile = await readProfileRegion();
    if (fromProfile) return fromProfile;
  } catch {
    // No region configured for the profile: the CDK CLI's own default follows.
  }
  return 'us-east-1';
}

/** Resolve the region and write it to `env.AWS_REGION`, so the CDK CLI and every child step use it. */
export async function pinDeployRegion(env = process.env, readProfileRegion = profileRegion) {
  const region = await resolveDeployRegion(env, readProfileRegion);
  env.AWS_REGION = region;
  return region;
}
