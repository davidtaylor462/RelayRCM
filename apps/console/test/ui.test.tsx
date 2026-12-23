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
