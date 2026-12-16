import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { ApiError } from '@aramo/fe-foundation';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { SenderContext } from '../api';
import type { FormTemplateChoice, SignForm } from '../forms-api';

// Aramo-Sign-Forms-1-Directive-v1_0-LOCKED R-8 — the Forms pages: the list (name, template, status,
// responses of limit, expiry, copy link), the create flow from a template (presets for the other
// roles, the sender's values, settings) and the detail page (settings, responses, pause / resume /
// close / new link / new template version). The server decides every rule; the pages display.

const api = vi.hoisted(() => ({
  list: vi.fn(),
  templates: vi.fn(),
  create: vi.fn(),
  get: vi.fn(),
  update: vi.fn(),
  pause: vi.fn(),
  resume: vi.fn(),
  close: vi.fn(),
  newLink: vi.fn(),
  updateVersion: vi.fn(),
}));
vi.mock('../forms-api', async (orig) => {
  const mod = await orig<typeof import('../forms-api')>();
  return { ...mod, formsApi: api };
});
const toast = vi.hoisted(() => vi.fn());
let ctx: SenderContext;
vi.mock('../workspace', () => ({ useWorkspace: () => ({ base: '/sign', toast, ctx }) }));

import { FormsPage, endOfLocalDay } from './Forms';

const CTX: SenderContext = {
  user: { id: 'u1', email: 'a@org.test', display_name: 'Ada' },
  tenant: { id: 't1', name: 'Org', kind: 'BUSINESS' },
  workspace: 'sign',
  permissions: { read: true, create: true, send: true },
  features: { templates: true, forms: true },
  can_send: true,
  personal_sending_enabled: false,
  organization_url: null,
  app_home_url: null,
} as SenderContext;

const FORM: SignForm = {
  id: 'f1',
  name: 'Volunteer waiver',
  template_id: 't-1',
  template_name: 'Waiver',
  template_version_id: 'v1',
  newer_template_version: false,
  respondent_role_key: 'participant',
  recipients: [{ role_key: 'coordinator', name: 'Cora', email: 'cora@org.test' }],
  cc: [],
  values: {},
  routing_mode: 'SEQUENTIAL',
  max_responses: 100,
  responses_used: 3,
  valid_until: null,
  duplicate_window_days: 7,
  status: 'ACTIVE',
  pause_reason: null,
  link_url: 'https://sign.aramo.test/f/abc',
  owner_user_id: 'u1',
  mine: true,
  created_at: '2026-12-16T10:00:00Z',
  updated_at: '2026-12-16T10:00:00Z',
};

const CHOICES: FormTemplateChoice[] = [
  {
    template_id: 't-1',
    name: 'Waiver',
    template_kind: 'EDITABLE',
    roles: [
      { role_key: 'participant', label: 'Participant', kind: 'SIGNER', order: 1 },
      { role_key: 'coordinator', label: 'Coordinator', kind: 'SIGNER', order: 2 },
      { role_key: 'records', label: 'Records', kind: 'CC', order: 3 },
    ],
    respondent_role_key: 'participant',
    sender_variables: [{ key: 'event', label: 'Event name' }],
    eligible: true,
    reason: null,
    reason_text: null,
  },
  {
    template_id: 't-2',
    name: 'Offer letter',
    template_kind: 'EDITABLE',
    roles: [],
    respondent_role_key: null,
    sender_variables: [],
    eligible: false,
    reason: 'template_has_no_roles',
    reason_text: 'This template has no signing roles. Add roles to it in the template editor first.',
  },
];

function show(path: string) {
  render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/sign/forms/*" element={<FormsPage />} />
        <Route path="/sign/envelopes/:id" element={<p>envelope page</p>} />
      </Routes>
    </MemoryRouter>,
  );
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  ctx = CTX;
});
ctx = CTX;

describe('Forms — list', () => {
  it('shows name, template, status, responses of the limit, expiry and copies the link', async () => {
    api.list.mockResolvedValue({ items: [FORM, { ...FORM, id: 'f2', name: 'Paused one', status: 'PAUSED', pause_reason: 'template_changed', link_url: null }] });
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    show('/sign/forms');
    expect(await screen.findByRole('link', { name: 'Volunteer waiver' })).toHaveAttribute('href', '/sign/forms/f1');
    expect(screen.getByTestId('form-count-f1')).toHaveTextContent('3 of 100');
    expect(screen.getByTestId('form-status-f1')).toHaveTextContent('Accepting responses');
    expect(screen.getByTestId('form-status-f2')).toHaveTextContent('Paused');
    expect(screen.queryByTestId('form-copy-f2')).toBeNull();
    fireEvent.click(screen.getByTestId('form-copy-f1'));
    expect(writeText).toHaveBeenCalledWith('https://sign.aramo.test/f/abc');
    await waitFor(() => expect(toast).toHaveBeenCalledWith('Link copied'));
  });

  it('without features.forms: the unavailable page, no request', () => {
    ctx = { ...CTX, features: { templates: true } };
    show('/sign/forms');
    expect(screen.getByText('Forms aren’t available')).toBeInTheDocument();
    expect(api.list).not.toHaveBeenCalled();
  });
});

describe('Forms — create', () => {
  it('a template that cannot become a form says why and cannot be published', async () => {
    api.templates.mockResolvedValue({ items: CHOICES });
    show('/sign/forms/new?template=t-2');
    expect(await screen.findByTestId('form-template-reason')).toHaveTextContent('no signing roles');
    expect(screen.getByTestId('form-publish')).toBeDisabled();
  });

  it('from a template: the respondent role is named, the other roles and values are required, then it publishes', async () => {
    api.templates.mockResolvedValue({ items: CHOICES });
    api.create.mockResolvedValue({ ...FORM, id: 'f9' });
    api.get.mockResolvedValue({ form: { ...FORM, id: 'f9' }, responses: [] });
    show('/sign/forms/new?template=t-1');
    expect(await screen.findByTestId('form-respondent')).toHaveTextContent('signs as Participant');
    expect(screen.getByTestId('form-name')).toHaveValue('Waiver');
    const publish = screen.getByTestId('form-publish');
    expect(publish).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Name', { selector: '#p-coordinator-name' }), { target: { value: 'Cora' } });
    fireEvent.change(screen.getByLabelText('Email', { selector: '#p-coordinator-email' }), { target: { value: 'cora@org.test' } });
    expect(publish).toBeDisabled();
    fireEvent.change(screen.getByTestId('form-value-event'), { target: { value: 'Spring cleanup' } });
    fireEvent.change(screen.getByTestId('form-max'), { target: { value: '250' } });
    expect(publish).toBeEnabled();
    fireEvent.click(publish);
    await waitFor(() => expect(api.create).toHaveBeenCalledTimes(1));
    expect(api.create.mock.calls[0]?.[0]).toEqual({
      name: 'Waiver',
      template_id: 't-1',
      recipients: [{ role_key: 'coordinator', name: 'Cora', email: 'cora@org.test' }],
      cc: [],
      values: { event: 'Spring cleanup' },
      routing_mode: 'SEQUENTIAL',
      max_responses: 250,
      valid_until: null,
      duplicate_window_days: 7,
    });
    // Published: the new form's page opens.
    expect(await screen.findByTestId('form-detail')).toBeInTheDocument();
    expect(api.get).toHaveBeenCalledWith('f9');
  });

  it("shows the server's refusal", async () => {
    api.templates.mockResolvedValue({ items: CHOICES.map((c) => ({ ...c, sender_variables: [] })) });
    api.create.mockRejectedValue(new ApiError(422, 'Every signing role needs at least one field.', 'VALIDATION_ERROR', { reason: 'form_template_not_eligible' }));
    show('/sign/forms/new?template=t-1');
    fireEvent.change(await screen.findByLabelText('Name', { selector: '#p-coordinator-name' }), { target: { value: 'Cora' } });
    fireEvent.change(screen.getByLabelText('Email', { selector: '#p-coordinator-email' }), { target: { value: 'cora@org.test' } });
    fireEvent.click(screen.getByTestId('form-publish'));
    expect(await screen.findByText('Every signing role needs at least one field.')).toBeInTheDocument();
  });

  it('a chosen expiry date runs to the end of that local day', () => {
    const iso = endOfLocalDay('2027-01-31') as string;
    const d = new Date(iso);
    expect([d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes()]).toEqual([2027, 0, 31, 23, 59]);
    expect(endOfLocalDay('')).toBeNull();
  });
});

describe('Forms — detail', () => {
  it('shows the link, settings and responses (each links to its envelope)', async () => {
    api.get.mockResolvedValue({
      form: FORM,
      responses: [{ id: 'r1', envelope_id: 'e1', state: 'SIGNING', envelope_status: 'SENT', created_at: '2026-12-16T11:00:00Z' }],
    });
    show('/sign/forms/f1');
    expect(await screen.findByTestId('form-link')).toHaveTextContent('https://sign.aramo.test/f/abc');
    expect(screen.getByTestId('form-settings')).toHaveTextContent('3 of 100');
    expect(screen.getByTestId('form-settings')).toHaveTextContent('Cora <cora@org.test> (signs)');
    const responses = screen.getByTestId('form-responses');
    expect(responses).toHaveTextContent('Signing');
    fireEvent.click(screen.getByRole('link', { name: /Sent/ }));
    expect(await screen.findByText('envelope page')).toBeInTheDocument();
  });

  it('pause, then a paused form explains why and resumes', async () => {
    api.get.mockResolvedValueOnce({ form: FORM, responses: [] }).mockResolvedValue({ form: { ...FORM, status: 'PAUSED', pause_reason: 'manual' }, responses: [] });
    api.pause.mockResolvedValue({ ...FORM, status: 'PAUSED' });
    show('/sign/forms/f1');
    fireEvent.click(await screen.findByTestId('form-pause'));
    await waitFor(() => expect(api.pause).toHaveBeenCalledWith('f1'));
    expect(await screen.findByTestId('form-pause-reason')).toHaveTextContent('You paused this form.');
    expect(screen.getByTestId('form-resume')).toBeEnabled();
  });

  it('a template that changed: resume waits for "Use the new template version"', async () => {
    api.get.mockResolvedValue({ form: { ...FORM, status: 'PAUSED', pause_reason: 'template_changed', newer_template_version: true }, responses: [] });
    api.updateVersion.mockResolvedValue(FORM);
    show('/sign/forms/f1');
    expect(await screen.findByTestId('form-resume')).toBeDisabled();
    fireEvent.click(screen.getByTestId('form-update-version'));
    await waitFor(() => expect(api.updateVersion).toHaveBeenCalledWith('f1'));
  });

  it('new link and close ask first; a closed form has no link and no actions', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    api.get.mockResolvedValueOnce({ form: FORM, responses: [] }).mockResolvedValueOnce({ form: FORM, responses: [] }).mockResolvedValue({ form: { ...FORM, status: 'CLOSED', link_url: null }, responses: [] });
    api.newLink.mockResolvedValue(FORM);
    api.close.mockResolvedValue({ ...FORM, status: 'CLOSED' });
    show('/sign/forms/f1');
    fireEvent.click(await screen.findByTestId('form-new-link'));
    await waitFor(() => expect(api.newLink).toHaveBeenCalledWith('f1'));
    fireEvent.click(await screen.findByTestId('form-close'));
    await waitFor(() => expect(api.close).toHaveBeenCalledWith('f1'));
    expect(await screen.findByText('This form is closed. Its link no longer works.')).toBeInTheDocument();
    expect(screen.queryByTestId('form-actions')).toBeNull();
    expect(confirm).toHaveBeenCalledTimes(2);
    confirm.mockRestore();
  });

  it('edits the settings only', async () => {
    api.get.mockResolvedValue({ form: FORM, responses: [] });
    api.update.mockResolvedValue(FORM);
    show('/sign/forms/f1');
    fireEvent.click(await screen.findByTestId('form-edit'));
    fireEvent.change(screen.getByTestId('form-max'), { target: { value: '500' } });
    fireEvent.click(screen.getByTestId('form-save'));
    await waitFor(() => expect(api.update).toHaveBeenCalledWith('f1', { name: 'Volunteer waiver', max_responses: 500, duplicate_window_days: 7, valid_until: null }));
  });
});
