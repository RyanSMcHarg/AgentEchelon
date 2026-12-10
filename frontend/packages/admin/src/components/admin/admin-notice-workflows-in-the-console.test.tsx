/**
 * THE ADMIN ASSISTANT'S NOTICE WORKFLOWS IN THE CONSOLE (DESIGN-EVENT-TARGETS 13.6): one "Admin notices" group with each notice
 * type's workflow, a security one fixed (the platform badge and no Copy), each with one trigger line that says the notice, where
 * it runs and Always on or an On/Off switch on the existing switch route, read once and never on a timer; and the Alerts tab
 * holds no notices panel of its own.
 */
import * as fs from 'fs';
import * as path from 'path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ADMIN_NOTICE_TYPES } from '../../../../../../backend/lambda/src/lib/admin-notice-types.ts';
import { SHIPPED_ADMIN_NOTICE_WORKFLOWS } from '../../../../../../backend/lambda/src/lib/admin-notice-workflows.ts';
import type { EventWorkflow } from '../../../../../../backend/lambda/src/lib/event-workflow.ts';
import { ApiError } from '@ae/shared';
import { CapabilityTestProvider } from '../../capabilities';
import type { ProfileDefinitionBody } from '../../services/profileService';
import AdminNoticeWorkflows from './AdminNoticeWorkflows';
import WorkflowTriggers from './EventTriggerPanel';
import { adminNoticeWorkflowRows, withAdminNoticeCopy, workflowsByRoomType } from './assistantSections';

const svc = vi.hoisted(() => ({
  listAdminNotices: vi.fn(), switchAdminNotice: vi.fn(),
  listEventTriggers: vi.fn(), attachEventTrigger: vi.fn(), removeEventTrigger: vi.fn(),
  listAccountAlarms: vi.fn(), listAccountRules: vi.fn(), readEventPolicy: vi.fn(), listDeclaredHandoffs: vi.fn(),
}));
vi.mock('../../services/eventTriggerService', () => svc);
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (k: string) => k }) }));

const SECURITY = ADMIN_NOTICE_TYPES.filter((n) => n.security).map((n) => n.key);
const OPERATIONAL = ADMIN_NOTICE_TYPES.filter((n) => !n.security).map((n) => n.key);
const ownAlarm: EventWorkflow = {
  on: 'admin-notice', notice: 'alarm', initial: 'tell',
  states: { tell: { send: { to: 'room', template: 'cloudwatch-alarm' }, onSuccess: 'told', onFailure: 'untold' }, told: { disposition: 'success' }, untold: { disposition: 'failure' } },
} as unknown as EventWorkflow;
const body = (eventWorkflows: Record<string, EventWorkflow> = {}): Partial<ProfileDefinitionBody> => ({ modelKey: 'haiku', eventWorkflows } as Partial<ProfileDefinitionBody>);

function renderGroup(opts: { body?: Partial<ProfileDefinitionBody>; editing?: boolean; capabilities?: string[] } = {}) {
  const onCopy = vi.fn();
  const onEdit = vi.fn();
  const ui = <AdminNoticeWorkflows body={opts.body ?? body()} name="Admin" editing={opts.editing ?? false} canEdit canOpenDraft busy={false} onCopy={onCopy} onEdit={onEdit} />;
  render(opts.capabilities ? <CapabilityTestProvider capabilities={opts.capabilities}>{ui}</CapabilityTestProvider> : ui);
  return { onCopy, onEdit };
}

beforeEach(() => {
  vi.clearAllMocks();
  svc.listAdminNotices.mockResolvedValue(ADMIN_NOTICE_TYPES.map((n) => ({ key: n.key, messageType: n.messageType, security: n.security, enabled: n.security ? true : n.key !== 'telephony-call-limit' })));
});

describe('the workflow each notice runs', () => {
  it('lists one row per notice type, the shipped notice-<key> where the version declares none', () => {
    const rows = adminNoticeWorkflowRows(body());
    expect(rows.map((r) => r.key)).toEqual(ADMIN_NOTICE_TYPES.map((n) => n.key));
    for (const r of rows) {
      expect(r.name).toBe(`notice-${r.key}`);
      expect(r.own).toBe(false);
      expect(r.fixed).toBe(SECURITY.includes(r.key));
    }
  });

  it("runs the version's own workflow for an operational notice, and never for a security one", () => {
    const ownAudit = { ...ownAlarm, notice: 'membership-audit' } as unknown as EventWorkflow;
    const rows = adminNoticeWorkflowRows(body({ 'my-alarm': ownAlarm, 'my-audit': ownAudit }));
    expect(rows.find((r) => r.key === 'alarm')).toMatchObject({ name: 'my-alarm', own: true, fixed: false });
    expect(rows.find((r) => r.key === 'membership-audit')).toMatchObject({ name: 'notice-membership-audit', own: false, fixed: true });
  });

  it('copies an operational notice under a free name, and never a security one', () => {
    const copied = withAdminNoticeCopy({ 'notice-alarm': ownAlarm }, 'alarm');
    expect(copied?.name).toBe('notice-alarm-2');
    expect(copied?.workflows['notice-alarm-2']).toEqual(SHIPPED_ADMIN_NOTICE_WORKFLOWS.alarm.workflow);
    expect(withAdminNoticeCopy({}, 'membership-audit')).toBeUndefined();
  });

  it('never lists a notice workflow among the rooms of any conversation type', () => {
    const rooms = workflowsByRoomType({ 'my-alarm': ownAlarm });
    expect(rooms.flatMap((r) => r.workflows.map((w) => w.name))).not.toContain('my-alarm');
  });
});

describe('the Admin notices group', () => {
  it('shows a fixed workflow with the platform badge and no Copy, and an operational one with Copy in a draft', async () => {
    renderGroup({ editing: true });
    expect(screen.getByTestId('workflows-group-admin-notices').textContent).toContain('admin.adminNotices.title');
    for (const key of SECURITY) {
      expect(screen.getByTestId(`admin-notice-workflow-${key}-platform`).textContent).toBe('admin.assistantPage.platform.badge');
      expect(screen.queryByTestId(`admin-notice-workflow-${key}-copy`)).toBeNull();
    }
    for (const key of OPERATIONAL) {
      expect(screen.queryByTestId(`admin-notice-workflow-${key}-platform`)).toBeNull();
      expect(screen.getByTestId(`admin-notice-workflow-${key}-copy`)).toBeTruthy();
    }
    await waitFor(() => expect(svc.listAdminNotices).toHaveBeenCalledTimes(1));
  });

  it('copies the shipped operational workflow in when Copy is pressed', () => {
    const { onCopy } = renderGroup({ editing: true });
    fireEvent.click(screen.getByTestId('admin-notice-workflow-alarm-copy'));
    expect(onCopy).toHaveBeenCalledWith('alarm');
  });

  it("offers Edit on the version's own workflow, and no Copy outside a draft", () => {
    const { onEdit } = renderGroup({ body: body({ 'my-alarm': ownAlarm }) });
    expect(screen.queryByTestId('admin-notice-workflow-alarm-copy')).toBeNull();
    fireEvent.click(screen.getByTestId('admin-notice-workflow-alarm-edit'));
    expect(onEdit).toHaveBeenCalledWith('my-alarm');
  });

  it("says each line's notice, where it runs, and Always on for a security notice with no switch", async () => {
    renderGroup();
    const line = screen.getByTestId('admin-notice-trigger-membership-audit');
    expect(within(line).getByTestId('admin-notice-trigger-membership-audit-name').textContent).toBe('admin.adminNotices.name.membership-audit');
    expect(within(line).getByTestId('admin-notice-trigger-membership-audit-runs-in').textContent).toBe('admin.adminNotices.runsIn');
    expect(within(line).getByTestId('admin-notice-trigger-membership-audit-always-on').textContent).toBe('admin.adminNotices.alwaysOn');
    await screen.findByTestId('admin-notice-trigger-alarm-switch');
    expect(screen.queryByTestId('admin-notice-trigger-membership-audit-switch')).toBeNull();
  });

  it('switches an operational notice on the switch route and shows the state it answered, with no re-read', async () => {
    svc.switchAdminNotice.mockResolvedValue({ key: 'alarm', messageType: 'cloudwatch_alarm', security: false, enabled: false });
    renderGroup();
    await waitFor(() => expect(screen.getByTestId('admin-notice-trigger-alarm-state').textContent).toBe('admin.adminNotices.on'));
    fireEvent.click(screen.getByTestId('admin-notice-trigger-alarm-switch'));
    await waitFor(() => expect(svc.switchAdminNotice).toHaveBeenCalledWith('alarm', false));
    await waitFor(() => expect(screen.getByTestId('admin-notice-trigger-alarm-state').textContent).toBe('admin.adminNotices.off'));
    expect(screen.getByTestId('admin-notice-trigger-telephony-call-limit-state').textContent).toBe('admin.adminNotices.off');
    expect(svc.listAdminNotices).toHaveBeenCalledTimes(1);
  });

  it("says why a switch was refused, in the locale file's words and never the failure's own", async () => {
    svc.switchAdminNotice.mockRejectedValue(new Error('Failed to fetch'));
    renderGroup();
    fireEvent.click(await screen.findByTestId('admin-notice-trigger-alarm-switch'));
    expect((await screen.findByTestId('admin-notices-error')).textContent).toBe('admin.adminNotices.switchFailed');
  });

  it('says a refusal the trigger service answered as the trigger panel says it', async () => {
    svc.switchAdminNotice.mockRejectedValue(new ApiError(500, 'Internal Server Error', { message: 'boom' }));
    renderGroup();
    fireEvent.click(await screen.findByTestId('admin-notice-trigger-alarm-switch'));
    expect((await screen.findByTestId('admin-notices-error')).textContent).toBe('admin.eventTrigger.errors.unknown');
  });

  it("says a failed read of the notices in the locale file's words", async () => {
    svc.listAdminNotices.mockRejectedValue(new Error('NetworkError when attempting to fetch resource.'));
    renderGroup();
    expect((await screen.findByTestId('admin-notices-error')).textContent).toBe('admin.adminNotices.readFailed');
  });

  it('reads and switches nothing for a session without manage-event-triggers', () => {
    renderGroup({ capabilities: ['view-event-triggers'] });
    expect(svc.listAdminNotices).not.toHaveBeenCalled();
    expect(screen.getByTestId('admin-notice-trigger-alarm-state').textContent).toBe('admin.adminNotices.unknown');
    expect(screen.queryByTestId('admin-notice-trigger-alarm-switch')).toBeNull();
    expect(screen.getByTestId('admin-notice-trigger-membership-audit-always-on')).toBeTruthy();
  });
});

describe("a notice workflow's trigger section in the editor", () => {
  it('is its one stack-owned line, with no Add, Edit or Remove', async () => {
    render(<WorkflowTriggers name="my-alarm" wf={ownAlarm} onPut={vi.fn()} classification="admin" assistant="admin-agent" typesFor={() => []} />);
    const lines = screen.getByTestId('trigger-lines');
    expect(within(lines).getAllByRole('listitem')).toHaveLength(1);
    expect(within(lines).getByTestId('admin-notice-trigger-alarm-runs-in').textContent).toBe('admin.adminNotices.runsIn');
    await screen.findByTestId('admin-notice-trigger-alarm-switch');
    expect(screen.queryByTestId('trigger-add')).toBeNull();
    expect(screen.queryByTestId('trigger-form')).toBeNull();
    expect(screen.queryByRole('button', { name: /edit|remove/i })).toBeNull();
    expect(svc.listEventTriggers).not.toHaveBeenCalled();
  });
});

describe('the Alerts tab', () => {
  it('renders no admin notices panel, and keeps the event policy', () => {
    const here = __dirname;
    expect(fs.existsSync(path.join(here, 'AdminNoticesPanel.tsx'))).toBe(false);
    const dashboard = fs.readFileSync(path.join(here, 'AdminDashboard.tsx'), 'utf8');
    expect(dashboard).not.toMatch(/AdminNoticesPanel|listAdminNotices/);
    expect(dashboard).toMatch(/shownTab === 'alerts' && can\('manage-event-policy'\) && <EventPolicyPanel \/>/);
  });
});
