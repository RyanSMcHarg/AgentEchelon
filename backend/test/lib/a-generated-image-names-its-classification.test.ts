/**
 * A GENERATED IMAGE NAMES ITS CONVERSATION'S CLASSIFICATION (tenet D15), so a turn's grant on its own classification's images
 * is the boundary. Before this, every image-generating classification's acting role held Put and Get on the whole
 * `battle-images/*` family, so a turn in one classification could read or overwrite another's generated images.
 */
import { persistImageGenOutput } from '../../lambda/src/lib/image-gen-output';
import { parseConversationFileKey, generatedImagesPrefix, conversationImagesPrefix } from '../../lambda/src/lib/conversation-files';
import { conversationHoldsHistoryImageKey } from '../../lambda/src/lib/attachment-bytes';
import { turnObjectPrefixes } from '../../lib/stacks/agent-classification-common';

const channelArn = 'arn:aws:chime:us-east-1:1:app-instance/i/channel/c1';
const PNG = Buffer.from('png').toString('base64');

describe('a generated image names its classification', () => {
  it('is written under the conversation\'s classification', async () => {
    const puts: string[] = [];
    const s3 = { send: jest.fn(async (cmd: any) => { puts.push(cmd.input.Key); return {}; }) };
    await persistImageGenOutput({
      images: [PNG], bucket: 'b', channelArn, classification: 'premium', modelId: 'm', s3: s3 as any,
      presign: async () => 'https://signed', now: () => new Date('2026-12-04T00:00:00Z'),
    } as any);
    expect(puts).toEqual([expect.stringMatching(/^battle-images\/premium\/c1\/[A-Za-z0-9-]+-0\.png$/)]);
    expect(parseConversationFileKey(puts[0])).toEqual({ family: 'image', classification: 'premium', conversationId: 'c1' });
  });

  it('DENY: an image is not written without a classification', async () => {
    const s3 = { send: jest.fn() };
    await expect(persistImageGenOutput({ images: [PNG], bucket: 'b', channelArn, classification: '', modelId: 'm', s3: s3 as any } as any))
      .rejects.toThrow(/classification/);
    expect(s3.send).not.toHaveBeenCalled();
  });

  it('DENY: a turn\'s object prefixes reach its own classification\'s images, never the family', () => {
    const prefixes = turnObjectPrefixes('premium');
    expect(prefixes).toContain(generatedImagesPrefix('premium'));
    expect(prefixes).not.toContain('battle-images/');
    expect(prefixes.some((p) => p.startsWith(generatedImagesPrefix('standard')))).toBe(false);
  });

  it('DENY: a key under the earlier layout, or with a path trick, parses as nothing', () => {
    expect(parseConversationFileKey('battle-images/c1/2026-0.png')).toBeNull();
    expect(parseConversationFileKey('battle-images/premium/c1/../x.png')).toBeNull();
    expect(parseConversationFileKey('battle-images/premium/c1/sub/x.png')).toBeNull();
    expect(conversationImagesPrefix('Premium!', 'c1')).toBeNull();
  });

  it('DENY: a history message\'s image key is held only when it names this conversation', () => {
    expect(conversationHoldsHistoryImageKey('battle-images/premium/c1/2026-0.png', channelArn, undefined)).toBe(true);
    expect(conversationHoldsHistoryImageKey('battle-images/premium/c2/2026-0.png', channelArn, undefined)).toBe(false);
    expect(conversationHoldsHistoryImageKey('battle-images/c1/2026-0.png', channelArn, undefined)).toBe(false);
  });
});
