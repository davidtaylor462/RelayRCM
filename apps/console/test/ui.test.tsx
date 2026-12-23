// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { App } from '../web/App.tsx';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const letter = 'Dear <img src=x onerror=alert(1)> Appeals,\nPlease reprocess.';
const job = { id: 'j1', claimId: 'CLM-1007', state: 'AWAITING_APPROVAL', reason: null, attempts: 0, data: {} };
const approval = { id: 'a1', jobId: 'j1', payload: { type: 'APPEAL', claimId: 'CLM-1007', letter }, payloadHash: 'hash-on-screen', status: 'PENDING' };

function server(state = job.state, decisionStatus = 204) {
  const fetch = vi.fn(async (path: string, init?: RequestInit) => {
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
    if (path === '/api/meta') return json({ mode: 'replay', claimIds: ['CLM-1006', 'CLM-1007'] });
    if (path === '/api/jobs' && !init) return json([{ ...job, state }]);
    if (path === '/api/jobs/j1') return json({ job: { ...job, state }, timeline: [], approval });
    if (path.endsWith('/decision')) return new Response(decisionStatus === 204 ? null : '{}', { status: decisionStatus });
    return new Response('{}', { status: 404 });
  });
  vi.stubGlobal('fetch', fetch);
  return fetch;
}
const approveButton = () => screen.findByRole('button', { name: 'Approve and execute' });

test('shows that answers are recorded, not live', async () => {
  server();
  render(<App />);
  expect(await screen.findByText('Replay: recorded responses')).toBeTruthy();
});

test('approve sends the payloadHash of the proposal on screen, once', async () => {
  const fetch = server();
  render(<App />);
  const button = await approveButton();
  fireEvent.click(button);
  fireEvent.click(button);
  await waitFor(() => expect(fetch.mock.calls.some(([p]) => p.endsWith('/decision'))).toBe(true));
  const calls = fetch.mock.calls.filter(([p]) => p.endsWith('/decision'));
  expect(calls).toHaveLength(1);
  expect(calls[0]![0]).toBe('/api/approvals/a1/decision');
  expect(JSON.parse(calls[0]![1]!.body as string)).toEqual({ decision: 'APPROVED', payloadHash: 'hash-on-screen' });
});

test('reject sends REJECTED', async () => {
  const fetch = server();
  render(<App />);
  fireEvent.click(await screen.findByRole('button', { name: 'Reject' }));
  await waitFor(() => expect(fetch.mock.calls.some(([p, i]) => p.endsWith('/decision') && String(i!.body).includes('REJECTED'))).toBe(true));
});

test('buttons are absent outside AWAITING_APPROVAL', async () => {
  server('COMPLETED');
  render(<App />);
  await screen.findByRole('heading', { name: 'CLM-1007' });
  expect(screen.queryByRole('button', { name: 'Approve and execute' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Reject' })).toBeNull();
});

test('409 shows the reload message', async () => {
  server('AWAITING_APPROVAL', 409);
  render(<App />);
  fireEvent.click(await approveButton());
  expect(await screen.findByText('This proposal changed. Reload and review it again.')).toBeTruthy();
});

test('letter markup renders as text', async () => {
  server();
  const { container } = render(<App />);
  await approveButton();
  expect(container.querySelector('img[src="x"]')).toBeNull();
  expect(container.textContent).toContain('<img src=x onerror=alert(1)>');
});

function writeOffServer() {
  const payload = { type: 'WRITE_OFF', claimId: 'CLM-1010', amountCents: 132000, reasonCode: 'CO-29' };
  const timeline = ['  MAIN MENU\n\n  1. Claim Inquiry', '  CLAIM DETAIL\n\n  BALANCE  : 1320.00'].map((text, i) =>
    ({ id: i + 1, at: '2026-12-23T10:00:00Z', type: 'terminal_screen', data: { text }, screenshotSha256: null }));
  vi.stubGlobal('fetch', vi.fn(async (path: string, init?: RequestInit) => {
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
    if (path === '/api/meta') return json({ mode: 'replay', claimIds: ['CLM-1010'] });
    if (path === '/api/jobs' && !init) return json([{ ...job, claimId: 'CLM-1010' }]);
    return json({ job: { ...job, claimId: 'CLM-1010' }, timeline, approval: { ...approval, payload } });
  }));
  return timeline;
}

test('a write-off shows its amount, reason and its own warning', async () => {
  writeOffServer();
  const { container } = render(<App />);
  await approveButton();
  expect(screen.getByRole('heading', { name: 'Write-off to be posted' })).toBeTruthy();
  expect(container.querySelector('.sheet')!.textContent).toContain('$1,320.00');
  expect(container.querySelector('.sheet')!.textContent).toContain('CO-29');
  expect(screen.getByText('Approving writes off this amount on the clearinghouse. It cannot be withdrawn from here.')).toBeTruthy();
});

test('terminal snapshots render as preformatted text, in order', async () => {
  const timeline = writeOffServer();
  const { container } = render(<App />);
  await approveButton();
  expect([...container.querySelectorAll('pre.terminal')].map((p) => p.textContent)).toEqual(timeline.map((e) => e.data.text));
});

test('the route includes Checking the terminal', async () => {
  server();
  render(<App />);
  await approveButton();
  expect(screen.getByText('Checking the terminal')).toBeTruthy();
});

function repairedServer(repaired: string[]) {
  vi.stubGlobal('fetch', vi.fn(async (path: string, init?: RequestInit) => {
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
    if (path === '/api/meta') return json({ mode: 'replay', claimIds: ['CLM-1007'] });
    if (path === '/api/jobs' && !init) return json([job]);
    return json({ job: { ...job, data: { repaired } }, timeline: [], approval });
  }));
}

test('a repaired read warns the operator and names the values', async () => {
  repairedServer(['billedAmount', 'dob', 'history']);
  render(<App />);
  await approveButton();
  expect(screen.getByText(/Claude located these values/).textContent).toBe(
    "The portal's pages have changed. Claude located these values, so check them on the payer's portal before approving: billed amount, birth date, submission history.");
});

test('an ordinary read shows no warning', async () => {
  repairedServer([]);
  render(<App />);
  await approveButton();
  expect(screen.queryByText(/Claude located/)).toBeNull();
});

function codeServer(codeStatus = 204) {
  const waiting = { ...job, state: 'AWAITING_MFA', reason: 'the portal sent a sign-in code', data: { mfa: { challengeId: 'ch-on-screen', resume: 'QUERY_PORTAL' } } };
  const fetch = vi.fn(async (path: string, init?: RequestInit) => {
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
    if (path === '/api/meta') return json({ mode: 'replay', claimIds: ['CLM-1007'] });
    if (path === '/api/jobs' && !init) return json([waiting]);
    if (path === '/api/jobs/j1') return json({ job: waiting, timeline: [], approval: null });
    return new Response(codeStatus === 204 ? null : '{}', { status: codeStatus });
  });
  vi.stubGlobal('fetch', fetch);
  return fetch;
}
const codeField = async () => (await screen.findByLabelText('Sign-in code')) as HTMLInputElement;
const sendButton = () => screen.getByRole('button', { name: 'Send code' }) as HTMLButtonElement;
const sent = (fetch: ReturnType<typeof codeServer>) => fetch.mock.calls.filter(([p]) => p.endsWith('/code'));

test('a waiting job asks for the code and sends it once with the challenge on screen', async () => {
  const fetch = codeServer();
  render(<App />);
  const field = await codeField();
  expect(screen.getByText('The payer portal sent a sign-in code. Type it here.')).toBeTruthy();
  expect(screen.getAllByText('Waiting for a sign-in code').length).toBeGreaterThan(0);
  expect(field.autocomplete).toBe('one-time-code');
  fireEvent.change(field, { target: { value: ' 482913 ' } });
  fireEvent.click(sendButton());
  fireEvent.click(sendButton());
  await waitFor(() => expect(field.value).toBe(''));
  fireEvent.click(sendButton());
  expect(sent(fetch)).toHaveLength(1);
  expect(sent(fetch)[0]![0]).toBe('/api/jobs/j1/code');
  expect(JSON.parse(sent(fetch)[0]![1]!.body as string)).toEqual({ challengeId: 'ch-on-screen', code: '482913' });
});

test('the button is off until six digits are typed', async () => {
  codeServer();
  render(<App />);
  const field = await codeField();
  fireEvent.change(field, { target: { value: '4829' } });
  expect(sendButton().disabled).toBe(true);
});

test('a code the server no longer expects asks the operator to reload', async () => {
  codeServer(409);
  render(<App />);
  fireEvent.change(await codeField(), { target: { value: '482913' } });
  fireEvent.click(sendButton());
  expect(await screen.findByText('That sign-in is no longer waiting. Reload and look again.')).toBeTruthy();
});

test('the pause takes the place of the step that is waiting, not a step after the end', async () => {
  codeServer();
  render(<App />);
  await codeField();
  const steps = [...screen.getByRole('list', { name: 'Progress' }).children].map((li) => li.textContent);
  expect(steps).toEqual(['Queued', 'Waiting for a sign-in code', 'Checking the terminal', 'Analyzing the denial',
    'Waiting for approval', 'Submitting', 'Completed']);
});

test('an appeal shows the deadline and the page it was read from', async () => {
  const sha = 'b'.repeat(64);
  const withLetter = { ...job, data: { letter: { deadline: '2030-06-30', screenshotSha256: sha } } };
  vi.stubGlobal('fetch', vi.fn(async (path: string, init?: RequestInit) => {
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
    if (path === '/api/meta') return json({ mode: 'replay', claimIds: ['CLM-1007'] });
    if (path === '/api/jobs' && !init) return json([withLetter]);
    return json({ job: withLetter, timeline: [], approval });
  }));
  render(<App />);
  await approveButton();
  expect(screen.getByText(
    'Appeal deadline: 2030-06-30. Claude read this from a picture of the denial letter, so check it against the page.')).toBeTruthy();
  const page = screen.getByRole('img', { name: 'The letter page the deadline was read from' });
  expect(page.getAttribute('src')).toBe(`/api/screenshots/${sha}`);
  expect(page.closest('a')!.getAttribute('href')).toBe(`/api/screenshots/${sha}`);
});
