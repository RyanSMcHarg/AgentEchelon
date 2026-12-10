/**
 * What a turn's exits do beyond the reply: the platform exit's ask for a person, and the runs a person's stop ends.
 */
import { InvokeCommand, InvocationType } from '@aws-sdk/client-lambda';
import { ROLE_ADD_ALIAS } from '../creator-callers.js';
import { STATIC_CLASSIFICATION, lambdaClient } from './router-env.js';
import { startEscalationTask } from '../telephony/call-tasks.js';


import { endStoppedRuns } from './stopped-runs.js';
export { endStoppedRuns };
/**
 * THE PLATFORM EXIT'S ASK (WT28): this classification's creator adds the type's escalation role's admitted holders to this
 * conversation, and tells the room through this assistant if nobody could be added; where a contact center is declared for
 * this classification, a task pointing at the conversation is started there as well. False when nothing could be asked.
 */
export async function askForAPerson(args: { channelArn: string; role: string; botArn: string }): Promise<boolean> {
  const creator = process.env.TYPED_CREATOR_NAME;
  if (!creator) return false;
  try {
    await lambdaClient.send(new InvokeCommand({
      FunctionName: creator,
      Qualifier: ROLE_ADD_ALIAS,
      InvocationType: InvocationType.Event,
      Payload: Buffer.from(JSON.stringify({ aeRoleAdd: { channelArn: args.channelArn, role: args.role, tellRoomBy: args.botArn } })),
    }));
  } catch (err) {
    console.warn('[Router][person] the person could not be asked for', { name: (err as Error)?.name });
    return false;
  }
  await startEscalationTask(args.channelArn).catch((err) => console.warn('[Router][person] the contact-center task could not be started; the people on duty were still asked', { name: (err as Error)?.name }));
  console.log(JSON.stringify({ _auditEvent: 'person_requested', role: args.role, classification: STATIC_CLASSIFICATION }));
  return true;
}


