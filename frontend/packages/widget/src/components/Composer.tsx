/**
 * The message input. Enter sends, Shift+Enter is a new line, and an IME mid-composition never sends.
 *
 * What is typed is kept per conversation until it is sent (`sessionStorage`: it survives a reload and ends with the
 * tab). Addressing is the chat app's grammar, from the shared parser (`@ae/shared/utils/mentionParser.ts`): `@` opens the
 * member picker and writes `@<Name|id>`, a leading `.` writes the private `.<Name|id>` and only that sets `Target`.
 * A shape Amazon Chime SDK cannot deliver is said in the reader's language and is not sent.
 *
 * The list follows the arrow keys, and the textarea stays a combobox that names the active option.
 */
import { forwardRef, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ChangeEvent, type FormEvent, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import type { Attachment, ChannelMember, StickyMentionTarget } from '@ae/shared/types';
import { canBeAddressedPrivately, mentionTokenFor, parseMentions, privatePrefixDraft, privatePrefixFor, type MentionValidationError } from '@ae/shared/utils/mentionParser.ts';
import { AttachmentRefused, type AttachmentRefusalCode } from '@ae/shared/services/attachments.ts';
import type { SendOptions } from '../messaging/useConversation';
import { MAX_MESSAGE_LENGTH } from '../messaging/chimeApi';

/** The length at which the counter appears, before the limit is close enough to surprise anyone. */
const COUNTER_THRESHOLD = 3000;
const ACCEPTED_FILES = 'image/*,.pdf,.doc,.docx,.txt,.md,.csv,.json,.xls,.xlsx';

const draftKeyOf = (key: string) => `ae-widget:draft:${key}`;

function readDraft(key: string | undefined): string {
  if (!key) return '';
  try {
    return sessionStorage.getItem(draftKeyOf(key)) ?? '';
  } catch {
    return '';
  }
}

function writeDraft(key: string | undefined, value: string): void {
  if (!key) return;
  try {
    if (value) sessionStorage.setItem(draftKeyOf(key), value);
    else sessionStorage.removeItem(draftKeyOf(key));
  } catch {
    /* no storage: the draft lasts as long as the panel */
  }
}

type Picker = { mode: 'mention' | 'private'; query: string; at: number };

/** What the text before the cursor is in the middle of writing, if it is an address. */
function pickerFor(textBefore: string): Picker | null {
  const draft = privatePrefixDraft(textBefore);
  if (draft !== null) return { mode: 'private', query: draft.toLowerCase(), at: textBefore.indexOf('.') };
  const mention = /(?:^|\s)@([^\s@<]*)$/.exec(textBefore);
  return mention ? { mode: 'mention', query: mention[1].toLowerCase(), at: textBefore.lastIndexOf('@') } : null;
}

const EVERYONE: StickyMentionTarget = { userArn: 'all', name: 'all', isBot: false, isAll: true };

export interface ComposerProps {
  onSend: (text: string, options?: SendOptions) => void;
  disabled?: boolean;
  /** The conversation the draft belongs to. */
  draftKey?: string;
  members?: ChannelMember[];
  currentUserArn?: string;
  /** Uploads a file. Absent where this session may not attach. */
  onUpload?: (file: File) => Promise<Attachment>;
  sticky?: StickyMentionTarget | null;
  onStickyChange?: (target: StickyMentionTarget | null) => void;
}

export const Composer = forwardRef<HTMLTextAreaElement, ComposerProps>(function Composer(
  { onSend, disabled, draftKey, members = [], currentUserArn = '', onUpload, sticky = null, onStickyChange },
  ref,
) {
  const { t } = useTranslation();
  const reactId = useId();
  const [value, setValue] = useState(() => readDraft(draftKey));
  const [picker, setPicker] = useState<Picker | null>(null);
  const [active, setActive] = useState(0);
  const [mentionError, setMentionError] = useState<MentionValidationError | null>(null);
  const [staged, setStaged] = useState<File | null>(null);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<AttachmentRefusalCode | null>(null);
  const localRef = useRef<HTMLTextAreaElement | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const cursorAfter = useRef<number | null>(null);

  useEffect(() => {
    setValue(readDraft(draftKey));
    setPicker(null);
    setStaged(null);
  }, [draftKey]);
  useEffect(() => writeDraft(draftKey, value), [draftKey, value]);
  useLayoutEffect(() => {
    if (cursorAfter.current !== null && localRef.current) {
      localRef.current.setSelectionRange(cursorAfter.current, cursorAfter.current);
      cursorAfter.current = null;
    }
  });

  const candidates = useMemo(() => members.filter((m) => m.userArn !== currentUserArn && m.name), [members, currentUserArn]);
  const options = useMemo<StickyMentionTarget[]>(() => {
    if (!picker) return [];
    const q = picker.query;
    if (picker.mode === 'private') {
      return candidates.filter((m) => canBeAddressedPrivately(m.name) && m.name.toLowerCase().includes(q));
    }
    const list: StickyMentionTarget[] = candidates.filter((m) => m.name.toLowerCase().includes(q));
    const people = members.filter((m) => !m.isBot);
    if (people.length >= 2 && 'all'.includes(q)) list.unshift(EVERYONE);
    return list;
  }, [picker, candidates, members]);

  const parsed = useMemo(() => {
    const trimmed = value.trim();
    return trimmed.startsWith('.') ? parseMentions(trimmed, members, currentUserArn) : null;
  }, [value, members, currentUserArn]);

  const submit = async () => {
    const typed = value.trim();
    if (disabled || uploading || (!typed && !staged) || value.length > MAX_MESSAGE_LENGTH) return;
    let text = typed;
    if (sticky && !/^[@./]/.test(text)) {
      const prefix = sticky.isAll ? '@all' : mentionTokenFor(sticky.name, sticky.userArn).trim();
      text = text ? `${prefix} ${text}` : prefix;
    }
    const outgoing = text || (staged ? `[${t('widget.composer.attachedPrefix', { name: staged.name })}]` : '');
    const mentions = parseMentions(outgoing, members, currentUserArn);
    if (mentions.error) {
      setMentionError(mentions.error);
      return;
    }
    let attachment: Attachment | undefined;
    if (staged && onUpload) {
      setUploading(true);
      setUploadError(null);
      try {
        attachment = await onUpload(staged);
      } catch (err) {
        setUploadError(err instanceof AttachmentRefused ? err.code : 'upload_failed');
        return;
      } finally {
        setUploading(false);
      }
    }
    const addressed = mentions.targetArn || mentions.mentionBotArn || mentions.mentionedArns.length > 0;
    const sendOptions: SendOptions | undefined = mentions.isAtAll || !addressed
      ? (attachment ? { attachment } : undefined)
      : {
        targetArn: mentions.targetArn,
        // A `Target` already routes a private message, so it names no one in the attribute as well.
        mentionArns: mentions.privateToArn ? undefined : [...new Set([...(mentions.mentionBotArn ? [mentions.mentionBotArn] : []), ...mentions.mentionedArns])],
        ...(attachment ? { attachment } : {}),
      };
    setValue('');
    setStaged(null);
    setPicker(null);
    setMentionError(null);
    onSend(outgoing, sendOptions);
    if (mentions.isAtAll) onStickyChange?.(EVERYONE);
    else if (mentions.mentionedArns.length > 0 && !mentions.privateToArn) {
      const member = members.find((m) => m.userArn === mentions.mentionedArns[0]);
      if (member) onStickyChange?.(member);
    }
  };

  const insert = (member: StickyMentionTarget) => {
    const el = localRef.current;
    const cursor = el?.selectionStart ?? value.length;
    if (!picker) return;
    if (picker.mode === 'private') {
      const token = privatePrefixFor(member.name, member.userArn);
      const before = value.slice(0, picker.at);
      setValue(before + token + value.slice(cursor));
      cursorAfter.current = before.length + token.length;
    } else {
      const token = member.isAll ? '@all ' : mentionTokenFor(member.name, member.userArn);
      setValue(value.slice(0, picker.at) + token + value.slice(cursor));
      cursorAfter.current = picker.at + token.length;
    }
    setPicker(null);
    el?.focus();
  };

  const onChange = (e: ChangeEvent<HTMLTextAreaElement>) => {
    const text = e.target.value;
    setValue(text);
    setMentionError(null);
    setPicker(pickerFor(text.slice(0, e.target.selectionStart ?? text.length)));
    setActive(0);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (picker && options.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setActive((n) => (n + 1) % options.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setActive((n) => (n - 1 + options.length) % options.length);
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        insert(options[active]);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setPicker(null);
        return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void submit();
    }
  };

  const listboxId = `${reactId}-members`;
  const open = !!picker && options.length > 0;
  const over = value.length > MAX_MESSAGE_LENGTH;

  return (
    <form
      className="aeaw__composer"
      onSubmit={(e: FormEvent) => {
        e.preventDefault();
        void submit();
      }}
    >
      {open && (
        <ul className="aeaw__picker" id={listboxId} role="listbox" aria-label={t('widget.composer.members')}>
          {options.map((m, i) => (
            <li
              key={m.userArn}
              id={`${listboxId}-${i}`}
              role="option"
              aria-selected={i === active}
              className={i === active ? 'aeaw__picker-option aeaw__picker-option--active' : 'aeaw__picker-option'}
              onMouseDown={(e) => {
                e.preventDefault();
                insert(m);
              }}
            >
              <span>{m.isAll ? t('widget.composer.everyone') : m.name}</span>
              {(m.isBot || m.isAll) && <span className="aeaw__badge">{m.isBot ? t('widget.composer.assistantBadge') : t('widget.composer.allBadge')}</span>}
            </li>
          ))}
        </ul>
      )}
      {sticky && (
        <div className="aeaw__sticky">
          <span>{t('widget.composer.replyingTo')}</span>
          <span className="aeaw__sticky-chip">
            {sticky.isAll ? t('widget.composer.everyone') : sticky.name}
            <button type="button" className="aeaw__sticky-clear" aria-label={t('widget.composer.clearReply')} onClick={() => onStickyChange?.(null)}>×</button>
          </span>
        </div>
      )}
      {parsed?.privateToName && <p className="aeaw__private-note">{t('widget.composer.privateTo', { name: parsed.privateToName })}</p>}
      {mentionError && <p className="aeaw__field-error" role="alert" data-code={mentionError}>{t(`widget.composer.mentionError.${mentionError}`)}</p>}
      {uploadError && <p className="aeaw__field-error" role="alert" data-code={uploadError}>{t(`widget.composer.uploadError.${uploadError}`)}</p>}
      {staged && (
        <div className="aeaw__staged">
          <span className="aeaw__attachment-name">{staged.name}</span>
          <button type="button" className="aeaw__sticky-clear" aria-label={t('widget.composer.removeFile', { name: staged.name })} onClick={() => setStaged(null)}>×</button>
        </div>
      )}
      <div className="aeaw__composer-row">
        {onUpload && (
          <>
            <input
              ref={fileRef}
              className="aeaw__visually-hidden"
              type="file"
              accept={ACCEPTED_FILES}
              tabIndex={-1}
              aria-hidden="true"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) {
                  setStaged(file);
                  setUploadError(null);
                }
                e.target.value = '';
              }}
            />
            <button type="button" className="aeaw__icon-btn aeaw__attach" onClick={() => fileRef.current?.click()} disabled={uploading} aria-label={t('widget.composer.attach')} title={t('widget.composer.attach')}>
              <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48" />
              </svg>
            </button>
          </>
        )}
        <label className="aeaw__visually-hidden" htmlFor={`${reactId}-input`}>{t('widget.composer.label')}</label>
        <textarea
          id={`${reactId}-input`}
          ref={(node) => {
            localRef.current = node;
            if (typeof ref === 'function') ref(node);
            else if (ref) ref.current = node;
          }}
          className={`aeaw__input${over ? ' aeaw__input--over' : ''}`}
          rows={1}
          value={value}
          onChange={onChange}
          onKeyDown={onKeyDown}
          placeholder={sticky ? t('widget.composer.placeholderTo', { name: sticky.isAll ? t('widget.composer.everyone') : sticky.name }) : t('widget.composer.placeholder')}
          autoComplete="off"
          disabled={disabled || uploading}
          role="combobox"
          aria-expanded={open}
          aria-controls={open ? listboxId : undefined}
          aria-autocomplete="list"
          aria-activedescendant={open ? `${listboxId}-${active}` : undefined}
        />
        <button className="aeaw__send" type="submit" disabled={disabled || uploading || over || (!value.trim() && !staged)} aria-label={t('widget.composer.send')}>
          <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M22 2 11 13" /><path d="M22 2 15 22l-4-9-9-4Z" />
          </svg>
        </button>
      </div>
      {value.length > COUNTER_THRESHOLD && (
        <div className={`aeaw__counter${over ? ' aeaw__counter--over' : ''}`}>{value.length} / {MAX_MESSAGE_LENGTH}</div>
      )}
    </form>
  );
});
