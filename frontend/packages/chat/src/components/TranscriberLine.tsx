import { useTranslation } from 'react-i18next';
import { initialsOf } from '@ae/shared/meeting/components/meeting/videoLayout.ts';
import { personIdOfArn } from '../utils/battleSideReply';
import { shownRelayedLine, shownTranscriptLine, type RelayedLineOf, type TranscriptLineOf } from '../utils/transcriptLine';

/**
 * A MEETING'S TRANSCRIPT LINE'S HEADER (DESIGN-ASSISTANT-MEETINGS C.9.1): the speaker's avatar and name, as the conversation's
 * members list them, and the "transcribed" mark, so a line reads as its speaker's words as the meeting heard them and never
 * as a message the speaker sent. Rendered only for a line `shownTranscriptLine` accepts: the transcriber of this
 * conversation's own classification, with the platform's marker. Null for any other message, which keeps its own header.
 */
export function TranscriberLineHeader({ message, classification, members, time }: {
  message: { transcriptLine?: TranscriptLineOf };
  classification: string | undefined;
  members: ReadonlyArray<{ userArn: string; name: string; isBot?: boolean }>;
  time?: string;
}) {
  const { t } = useTranslation();
  const speaker = shownTranscriptLine(message, classification);
  if (!speaker) return null;
  const name = members.find((m) => !m.isBot && personIdOfArn(m.userArn) === speaker)?.name || t('meeting.transcriberLine.unknownSpeaker');
  return (
    <div className="message-header transcriber-line-header" data-testid="transcriber-line">
      <span className="transcriber-line-avatar" aria-hidden="true">{initialsOf(name)}</span>
      <span className="message-role">{name}</span>
      <span className="transcriber-line-mark">{t('meeting.transcriberLine.transcribed')}</span>
      {time && <span className="message-timestamp">{time}</span>}
    </div>
  );
}

/**
 * A RELAYED MESSAGE'S HEADER (tenet D1): the member's avatar and name, as the conversation's members list them, and a small mark of
 * how it arrived ("via text", "via email", "via call", or "via <transport>" for a transport with no label of its own), so a relayed line reads as the member's words
 * delivered by the platform. Rendered only for a message `shownRelayedLine` accepts: the relay of this conversation's own
 * classification, with the platform's marker. Null for any other message, which keeps its own header.
 */
export function RelayedLineHeader({ message, classification, members, time }: {
  message: { relayedLine?: RelayedLineOf };
  classification: string | undefined;
  members: ReadonlyArray<{ userArn: string; name: string; isBot?: boolean }>;
  time?: string;
}) {
  const { t } = useTranslation();
  const line = shownRelayedLine(message, classification);
  if (!line) return null;
  const name = members.find((m) => !m.isBot && personIdOfArn(m.userArn) === line.speaker)?.name || t('conversation.relayedLine.unknownMember');
  const mark = t(`conversation.relayedLine.via.${line.via}`, { defaultValue: t('conversation.relayedLine.viaOther', { via: line.via }) });
  return (
    <div className="message-header transcriber-line-header" data-testid="relayed-line">
      <span className="transcriber-line-avatar" aria-hidden="true">{initialsOf(name)}</span>
      <span className="message-role">{name}</span>
      <span className="transcriber-line-mark">{mark}</span>
      {time && <span className="message-timestamp">{time}</span>}
    </div>
  );
}
