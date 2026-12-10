/**
 * A file on a message: an image shows inline from a short-lived link, and anything else is a chip that opens one.
 * Every failure says so beside the file, and an image that cannot load falls back to the chip.
 */
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { Attachment } from '@ae/shared/types';

function sizeLabel(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function AttachmentChip({ attachment, link }: { attachment: Attachment; link?: (fileKey: string) => Promise<string> }) {
  const { t } = useTranslation();
  const [imageUrl, setImageUrl] = useState<string | null>(null);
  const [imageFailed, setImageFailed] = useState(false);
  const [failed, setFailed] = useState(false);
  const isImage = attachment.type.startsWith('image/') && !imageFailed;

  useEffect(() => {
    if (!isImage || !link) return;
    let cancelled = false;
    link(attachment.fileKey).then(
      (url) => !cancelled && setImageUrl(url),
      () => !cancelled && setImageFailed(true),
    );
    return () => {
      cancelled = true;
    };
  }, [isImage, attachment.fileKey, link]);

  const open = async () => {
    setFailed(false);
    if (!link) {
      setFailed(true);
      return;
    }
    try {
      const url = await link(attachment.fileKey);
      // An anchor click rather than window.open: noopener returns null, which cannot be told from a blocked popup.
      const a = document.createElement('a');
      a.href = url;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.style.display = 'none';
      document.body.appendChild(a);
      a.click();
      a.remove();
    } catch {
      setFailed(true);
    }
  };

  return (
    <div className="aeaw__attachment">
      {isImage && imageUrl ? (
        <button type="button" className="aeaw__attachment-image" onClick={() => void open()} aria-label={t('widget.attachment.open', { name: attachment.name })}>
          <img src={imageUrl} alt={attachment.name} loading="lazy" onError={() => setImageFailed(true)} />
        </button>
      ) : (
        <button type="button" className="aeaw__attachment-chip" onClick={() => void open()} aria-label={t('widget.attachment.open', { name: attachment.name })}>
          <span className="aeaw__attachment-name">{attachment.name}</span>
          <span className="aeaw__attachment-size">{sizeLabel(attachment.size)}</span>
        </button>
      )}
      {failed && <p className="aeaw__field-error" role="alert">{t('widget.attachment.failed')}</p>}
    </div>
  );
}
