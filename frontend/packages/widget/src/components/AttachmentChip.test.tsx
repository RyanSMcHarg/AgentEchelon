/**
 * An image attachment previews inline from its presigned link, and falls back to the file chip when it cannot load.
 *
 * The link comes only from the attachments read path on the person's own credential (`attachmentLink`); the frame's
 * `img-src` names the attachments bucket origin so the preview can load (`backend/lib/stacks/widget-stack.ts`).
 */
import { describe, it, expect, vi } from 'vitest';
import { fireEvent, screen, waitFor } from '@testing-library/react';
import type { Attachment } from '@ae/shared/types';
import { AttachmentChip } from './AttachmentChip';
import { renderWidget } from '../test/render';

const PRESIGNED = 'https://ae-attachments-abc123.s3.us-east-1.amazonaws.com/attachments/standard/c1/u1/photo.png?X-Amz-Signature=abc';

const image = { fileKey: 'attachments/standard/c1/u1/photo.png', name: 'photo.png', type: 'image/png', size: 2048 } as Attachment;
const pdf = { fileKey: 'attachments/standard/c1/u1/brief.pdf', name: 'brief.pdf', type: 'application/pdf', size: 4096 } as Attachment;

describe('an image attachment', () => {
  it('shows as an image from the presigned link the attachments read path returns', async () => {
    const link = vi.fn(async () => PRESIGNED);
    renderWidget(<AttachmentChip attachment={image} link={link} />);
    const img = await screen.findByRole('img', { name: 'photo.png' });
    expect(img).toHaveAttribute('src', PRESIGNED);
    expect(link).toHaveBeenCalledWith(image.fileKey);
    expect(screen.queryByText('2.0 KB')).toBeNull();
  });

  it('shows the file chip when the preview fails to load', async () => {
    renderWidget(<AttachmentChip attachment={image} link={async () => PRESIGNED} />);
    const img = await screen.findByRole('img', { name: 'photo.png' });
    fireEvent.error(img);
    await waitFor(() => expect(screen.queryByRole('img')).toBeNull());
    expect(screen.getByText('photo.png')).toBeInTheDocument();
    expect(screen.getByText('2.0 KB')).toBeInTheDocument();
  });

  it('shows the file chip when no link can be obtained', async () => {
    renderWidget(<AttachmentChip attachment={image} link={async () => { throw new Error('denied'); }} />);
    await waitFor(() => expect(screen.getByText('2.0 KB')).toBeInTheDocument());
    expect(screen.queryByRole('img')).toBeNull();
  });

  it('shows the file chip, loading nothing, for a session with no attachments read path', () => {
    renderWidget(<AttachmentChip attachment={image} />);
    expect(screen.getByText('photo.png')).toBeInTheDocument();
    expect(screen.queryByRole('img')).toBeNull();
  });
});

describe('any other attachment', () => {
  it('is a file chip and asks for no link until it is opened', () => {
    const link = vi.fn(async () => PRESIGNED);
    renderWidget(<AttachmentChip attachment={pdf} link={link} />);
    expect(screen.getByText('brief.pdf')).toBeInTheDocument();
    expect(screen.getByText('4.0 KB')).toBeInTheDocument();
    expect(link).not.toHaveBeenCalled();
  });
});
