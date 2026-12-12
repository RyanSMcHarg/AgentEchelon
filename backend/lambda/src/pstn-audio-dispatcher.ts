/**
 * THE SIP MEDIA APPLICATION'S ENDPOINT (DESIGN-ASSISTANT-MEETINGS C.2.1, "Placement"): account-wide, and holding no data.
 *
 * A Region has one endpoint per SIP media application, so the endpoint serves every classification's calls. Tenet D12 forbids
 * one principal holding several classifications' data, so the dispatcher holds none: its one grant is the invoke of the phone
 * entries by their fixed names. It hands each event of a call to its classification's entry and returns that entry's answer.
 *
 * Today a deployment takes calls in one classification (`pstnAudio.classification`), so every call goes to that entry. An entry
 * that fails, or answers nothing on a call's arrival, leaves the caller hearing the service's silence, so the dispatcher answers
 * a hang-up the carrier can read; the entry itself speaks the deployment's own apology whenever it can (tenet D5).
 */
import { InvokeCommand, LambdaClient } from '@aws-sdk/client-lambda';

const lambda = new LambdaClient({});

interface SmaEvent { InvocationEventType: string; CallDetails: { Participants: Array<{ CallId: string }> } }

export async function handler(event: SmaEvent): Promise<unknown> {
  const entry = process.env.PSTN_ENTRY_FUNCTION;
  const callId = event.CallDetails?.Participants?.[0]?.CallId;
  try {
    if (!entry) throw new Error('PSTN_ENTRY_FUNCTION is not set');
    const res = await lambda.send(new InvokeCommand({ FunctionName: entry, Payload: Buffer.from(JSON.stringify(event)) }));
    if (res.FunctionError) throw new Error(res.FunctionError);
    return JSON.parse(Buffer.from(res.Payload ?? new Uint8Array()).toString());
  } catch (err) {
    console.log(JSON.stringify({ pstnAudio: 'ENTRY_FAILED', event: event.InvocationEventType, error: (err as Error).name }));
    // A CALL THAT ARRIVED IS NEVER LEFT IN SILENCE: it is ended, and the carrier reports it as unavailable.
    return event.InvocationEventType === 'NEW_INBOUND_CALL' && callId
      ? { SchemaVersion: '1.0', Actions: [{ Type: 'Hangup', Parameters: { CallId: callId, SipResponseCode: '480' } }] }
      : { SchemaVersion: '1.0', Actions: [] };
  }
}
