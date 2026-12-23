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
