/**
 * Custom-resource Lambda: the TRANSCRIBER of one classification (DESIGN-ASSISTANT-MEETINGS C.9.1), an AppInstanceUser that
 * only ever posts a meeting's transcript lines into that classification's transcript conversations.
 *
 * Provisioned the way the service admin is (`create-app-instance-admin.ts`): a fixed id (`ae-transcriber-<classification>`),
 * created once and kept. It is NOT an app-instance admin and is given no credential here: the one role that may bear it holds
 * only `chime:SendChannelMessage` on that classification's transcript conversations (`MeetingsStack`).
 *
 * Idempotent: a create that finds it already there returns its ARN. A no-op on Delete, so the lines it posted keep their
 * sender; the app instance's teardown removes it.
 */
import { CreateAppInstanceUserCommand } from '@aws-sdk/client-chime-sdk-identity';
import type { CloudFormationCustomResourceEvent } from 'aws-lambda';
import { chimeIdentityClient } from './lib/chime/clients.js';
import { transcriberArnFor, transcriberIdFor } from './lib/meeting-transcriber.js';

const identity = chimeIdentityClient({ region: process.env.AWS_REGION || 'us-east-1' });

export const handler = async (event: CloudFormationCustomResourceEvent) => {
  const appInstanceArn = process.env.APP_INSTANCE_ARN || '';
  const classification = String((event.ResourceProperties as { Classification?: unknown })?.Classification ?? '');
  if (!appInstanceArn) throw new Error('APP_INSTANCE_ARN env is required');
  const arn = transcriberArnFor(appInstanceArn, classification);
  if (event.RequestType === 'Delete') return { PhysicalResourceId: arn, Data: { TranscriberArn: arn } };
  try {
    await identity.send(new CreateAppInstanceUserCommand({
      AppInstanceArn: appInstanceArn,
      AppInstanceUserId: transcriberIdFor(classification),
      Name: 'Transcript',
      // The classification alone. A relay is known by its id (`ae-transcriber-<classification>`, `person-arn.ts`), never by a tag,
      // and every tagging grant refuses the ownership and role keys (`every-tag-grant-excludes-ownership`), so a `role` tag here is refused.
      Tags: [{ Key: 'classification', Value: classification }],
    }));
  } catch (err) {
    if ((err as { name?: string }).name !== 'ConflictException') throw err;
  }
  console.log('[CreateTranscriberIdentity] ready', { classification });
  return { PhysicalResourceId: arn, Data: { TranscriberArn: arn } };
};
