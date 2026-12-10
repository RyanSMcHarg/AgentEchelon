/**
 * AN OPTIONAL CHANNEL'S VIEW (SPEC-ADMIN-CONSOLE FR61): what email or SMS sent, and what came back, over the range.
 *
 * Shown only where the deployment carries the channel (`channelCarried`), so a deployment without SMS has no SMS view rather
 * than an empty one. A count with nothing recorded in the range renders as a dash, never a zero, and a failed read is an
 * error rather than a table of zeroes: either misreading would make a broken channel look like a quiet one.
 */
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { AnalyticsDateRange } from '@ae/shared';
import DataTable from './DataTable';
import { InfoTooltip } from './AdminHelp';
import { fetchChannelHealth, type ChannelHealthRow, type OptionalChannel } from '../../services/analyticsService';

interface Props {
  channel: OptionalChannel;
  dateRange: AnalyticsDateRange;
}

/** Rows that are a failure when above zero, marked for the reader's eye. */
const ALARMING = new Set(['failed', 'repliesFailed']);

export default function ChannelsTab({ channel, dateRange }: Props) {
  const { t } = useTranslation();
  const [rows, setRows] = useState<ChannelHealthRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [failed, setFailed] = useState(false);

  // ONE READ PER CHANNEL AND RANGE, and only the latest is shown: an answer for a range no longer chosen is dropped, so the
  // view never shows one range's counts under another's. A failure is said in the locale file's words, never the error's own.
  useEffect(() => {
    let current = true;
    setLoading(true);
    setFailed(false);
    fetchChannelHealth(channel, dateRange).then(
      (next) => { if (current) { setRows(next); setLoading(false); } },
      () => { if (current) { setFailed(true); setRows([]); setLoading(false); } },
    );
    return () => { current = false; };
  }, [channel, dateRange]);

  const display = rows.map((r) => ({
    metric: t(`admin.channels.rows.${r.key}`),
    value: r.value === null ? '—' : r.value,
    _alarming: ALARMING.has(r.key) && typeof r.value === 'number' && r.value > 0,
  }));

  return (
    <section className="admin-panel" data-testid={`channel-${channel}`}>
      <h2>
        {t(channel === 'email' ? 'admin.channels.emailTitle' : 'admin.channels.smsTitle')}
        <InfoTooltip content={t('admin.channels.about')} />
      </h2>
      {failed && (
        <p className="admin-error" role="alert">
          {t('admin.channels.couldNotRead')}. {t('admin.channels.failedNotZero')}
        </p>
      )}
      {!failed && loading && <p className="admin-muted">{t('admin.channels.reading')}</p>}
      {!failed && !loading && (
        <DataTable
          data={display}
          columns={[
            { key: 'metric', label: t('admin.channels.metric') },
            { key: 'value', label: t('admin.channels.value') },
          ]}
        />
      )}
    </section>
  );
}
