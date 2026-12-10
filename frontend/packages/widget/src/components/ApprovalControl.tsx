/**
 * The Approve control on an assistant's message: the action is data the platform wrote (`approvalAction`), and the
 * button's outcome is what `session/approval.ts` says it was.
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { ApprovalAction } from '@ae/shared/utils/messageParser.ts';
import type { ApprovalOutcome } from '../session/approval';

export function ApprovalControl({ action, onApprove }: { action: ApprovalAction; onApprove: (a: ApprovalAction) => Promise<ApprovalOutcome> }) {
  const { t } = useTranslation();
  const [state, setState] = useState<'idle' | 'busy' | ApprovalOutcome>('idle');
  if (state === 'approved') return <p className="aeaw__approval-done" role="status">{t('widget.approval.done')}</p>;
  return (
    <div className="aeaw__approval">
      <button
        type="button"
        className="aeaw__action"
        disabled={state === 'busy'}
        aria-busy={state === 'busy'}
        onClick={() => {
          setState('busy');
          void onApprove(action).then(setState, () => setState('unavailable'));
        }}
      >
        {state === 'busy' ? t('widget.approval.busy') : t('widget.approval.approve')}
      </button>
      {state === 'unavailable' && <p className="aeaw__field-error" role="alert">{t('widget.approval.unavailable')}</p>}
    </div>
  );
}
