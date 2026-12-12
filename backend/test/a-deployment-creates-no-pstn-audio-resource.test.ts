/**
 * A deployment uses only the PSTN Audio resources its account already holds (DESIGN-ASSISTANT-MEETINGS C.2.1, deny test 8).
 *
 * The deploy matrix runs `pstnResourceViolations` over every configuration. This proves the check refuses each way a template could
 * create or change a PSTN Audio resource, so a configuration that passes it passes for a reason.
 */
import { pstnResourceViolations, type Synthesized } from './deploy-matrix/matrix';

const app = (resources: Record<string, { Type: string; Properties?: Record<string, unknown> }>): Synthesized =>
  ({ templates: { Stack: { Resources: resources } }, dependencies: {} }) as unknown as Synthesized;
const policy = (Action: unknown, Effect = 'Allow') => ({ Type: 'AWS::IAM::Policy', Properties: { PolicyDocument: { Statement: [{ Effect, Action, Resource: '*' }] } } });

describe('a deployment creates no PSTN Audio resource and allows no write to one', () => {
  it.each([
    ['a native SIP media application', { Type: 'AWS::ChimeSDKVoice::SipMediaApplication', Properties: {} }],
    ['a native SIP rule', { Type: 'AWS::ChimeSDKVoice::SipRule', Properties: {} }],
    ['a native Voice Connector', { Type: 'AWS::ChimeSDKVoice::VoiceConnector', Properties: {} }],
    ['a custom resource that creates a SIP media application', { Type: 'Custom::AWS', Properties: { Create: '{"service":"ChimeSDKVoice","action":"createSipMediaApplication"}' } }],
    ['a construct library\'s Voice Connector', { Type: 'Custom::VoiceConnector', Properties: { ServiceToken: 'arn', name: 'vc' } }],
    ['a grant to update a SIP media application', policy('chime:UpdateSipMediaApplication')],
    ['a grant to change a Voice Connector\'s termination', policy(['chime:GetMeeting', 'chime:PutVoiceConnectorTermination'])],
    ['a grant to order a phone number', policy('chime:CreatePhoneNumberOrder')],
    ['every Amazon Chime SDK action', policy('chime:*')],
  ])('DENY: %s', (_why, resource) => {
    expect(pstnResourceViolations(app({ R: resource }))).toHaveLength(1);
  });

  it('reads a permissions boundary as a ceiling, and still refuses a grant inside it', () => {
    const boundary = { Type: 'AWS::IAM::ManagedPolicy', Properties: { PolicyDocument: { Statement: [{ Effect: 'Allow', Action: 'chime:*', Resource: '*' }] } } };
    const role = { Type: 'AWS::IAM::Role', Properties: { PermissionsBoundary: { Ref: 'Boundary' } } };
    expect(pstnResourceViolations(app({ Boundary: boundary, Role: role }))).toEqual([]);
    expect(pstnResourceViolations(app({ Boundary: boundary, Role: role, Grant: policy('chime:UpdateSipRule') }))).toEqual(['Stack/Grant: allows chime:UpdateSipRule']);
  });

  it('admits the meeting and messaging grants a deployment holds, and a deny of the writes', () => {
    expect(pstnResourceViolations(app({
      A: policy(['chime:CreateAttendee', 'chime:GetMeeting', 'chime:SendChannelMessage', 'chime:CreateChannel']),
      B: policy(['chime:CreateSipMediaApplication', 'chime:PutVoiceConnectorTermination'], 'Deny'),
      C: { Type: 'AWS::Lambda::Function', Properties: { Environment: { Variables: { NOTE: 'no voice resource' } } } },
    }))).toEqual([]);
  });
});
