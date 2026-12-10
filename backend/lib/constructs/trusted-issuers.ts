/**
 * THE TRUSTED-ISSUER REGISTRY, AS THE STACKS WIRE IT.
 *
 * `lib/config/issuers.ts` declares and validates the registry; this is where a stack reads it. `Identity` publishes
 * its runtime form once, as a parameter beside the classification rows (`publishIssuerRegistry`), and every function
 * that reads a caller or keys a person reads it from there with those rows (`loadProfileRegistry`), told so by its
 * `TRUSTED_ISSUERS` (`grantIssuerRegistry`, called directly by each handler behind `PersonApi` and by
 * `grantDirectoryRead`). The edge authorizer verifies every token against the same registry, which it carries with
 * each issuer's checks (`lib/constructs/edge-authorizer.ts`). So adding an issuer is one registry entry, no stack reads
 * a pool id of its own, and no function's environment grows with the registry: carried by value, four issuers put the
 * routers and the credential exchange past Lambda's 4 KB.
 *
 * Validated in full at synth by `bin/backend.ts`, which also checks it against the declared
 * capabilities (L18); here it is read again, without the capability check, by each stack that wires it.
 */
import { createHash } from 'crypto';
import * as cdk from 'aws-cdk-lib';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as ssm from 'aws-cdk-lib/aws-ssm';
import type { Construct } from 'constructs';
import { compactIssuers, issuerRegistry, ISSUER_REGISTRY_FROM_PARAMETER, runtimeIssuers, type IssuerRegistry } from '../config/issuers';
import { issuerRegistryKeyOf, registryPathOf, STANDARD_PARAMETER_LIMIT } from '../config/profiles';
import { defaultProfileRegistry as profiles } from '../profile-registry';
import { trustedIssuerEntries } from '../config/test-issuers';
import { environmentOf } from '../config/environment';
import { INSTANCE_NAME, SSM_ROOT } from '../stacks/agent-classification-common';

/**
 * The deployment's registry, from the `issuers` context (absent: its own pool alone). A test-fixture
 * entry that does not name its pool yet is left out, as `bin/backend.ts` leaves it out
 * (`lib/config/test-issuers.ts`).
 */
export function issuersOf(scope: Construct): IssuerRegistry {
  return issuerRegistry(trustedIssuerEntries(scope.node.tryGetContext('issuers'), scope.node.tryGetContext('environment')), profiles, { environment: environmentOf(scope) });
}

/** The issuer registry's parameter: beside the classification rows, so every function's existing read reaches it. */
export const ISSUER_REGISTRY_KEY = issuerRegistryKeyOf(registryPathOf(SSM_ROOT));

/**
 * THE MOST THE PARAMETER MAY HOLD: an advanced parameter's 8 KB. The registry's real length is known only at deploy
 * (a pool id is a token), so this is checked against its synth form, with room for the longest pool id.
 */
const ISSUER_REGISTRY_MAX_BYTES = 8192;

/** The registry's travelling form (`compactIssuers`): the parameter's value. */
export function trustedIssuersJson(stack: cdk.Stack, selfPoolId: string): string {
  return stack.toJsonString(compactIssuers(runtimeIssuers(issuersOf(stack), selfPoolId, stack.region, INSTANCE_NAME)));
}

/**
 * WHAT A FUNCTION IS TOLD: `parameter:` and a hash of the registry, the deployment's own pool written as `self`. Every
 * function gets the same value, and a registry that changes changes it, so the deploy that publishes the change also
 * replaces every warm container's environment and none keeps answering from the registry it read before.
 */
export function issuerRegistryMarker(stack: cdk.Stack): string {
  const region = cdk.Token.isUnresolved(stack.region) ? 'region' : stack.region;
  const synthForm = JSON.stringify(compactIssuers(runtimeIssuers(issuersOf(stack), 'self', region, INSTANCE_NAME)));
  return `${ISSUER_REGISTRY_FROM_PARAMETER}${createHash('sha256').update(synthForm).digest('hex').slice(0, 16)}`;
}

/**
 * PUBLISH THE REGISTRY, once per deployment, by `Identity`, which deploys before every stack whose functions read it.
 * Every role the app builds reads it and none may write it, with the classification rows
 * (`lib/constructs/profile-registry-readers.ts`). It holds no secret: issuer addresses, pool ids and group names.
 */
export function publishIssuerRegistry(stack: cdk.Stack, selfPoolId: string): ssm.StringParameter {
  const synthLength = JSON.stringify(compactIssuers(runtimeIssuers(issuersOf(stack), 'us-east-1_0123456789012345678901234567890', stack.region, INSTANCE_NAME))).length;
  if (synthLength > ISSUER_REGISTRY_MAX_BYTES) {
    throw new Error(`the trusted-issuer registry is ${synthLength} bytes, over the ${ISSUER_REGISTRY_MAX_BYTES} its parameter can hold`);
  }
  return new ssm.StringParameter(stack, 'TrustedIssuerRegistry', {
    parameterName: ISSUER_REGISTRY_KEY,
    stringValue: trustedIssuersJson(stack, selfPoolId),
    tier: synthLength > STANDARD_PARAMETER_LIMIT ? ssm.ParameterTier.ADVANCED : ssm.ParameterTier.STANDARD,
    description: 'The trusted-issuer registry, read with the classification rows by every function that keys a person',
  });
}

/** Tell a function to read the registry from its parameter (`issuerRegistryMarker`). */
export function grantIssuerRegistry(fn: lambda.Function): void {
  fn.addEnvironment('TRUSTED_ISSUERS', issuerRegistryMarker(cdk.Stack.of(fn)));
}

/**
 * The person-facing routes a guest (the guest issuer's token) calls with that token: the credential
 * exchange, which vends their one conversation, path B's registration (`guest-upgrade.ts`), which
 * records the visitor's registration for the conversation the token names, and a rating of an assistant's
 * reply in their own conversation (`user-feedback.ts`), so a visitor's turns are measured like anyone's. Guest start and guest refresh
 * take no token (`auth: 'none'`, with their own abuse controls), so they are not on this list. The edge
 * allows a guest token here alone, and every handler but these three resolves nobody for a guest
 * (`callerPerson`, lambda/src/lib/auth.ts): two layers before IAM.
 */
export const GUEST_ROUTES: readonly string[] = ['POST /exchange-credentials', 'POST /guest/register', 'POST /feedback'];
