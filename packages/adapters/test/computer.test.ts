import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type Anthropic from '@anthropic-ai/sdk';
import { expect, test, vi } from 'vitest';
import { buildPortal, loadSeed } from '../../../apps/mock-payer-portal/src/index.ts';
import { readDeadline } from '../src/deadline.ts';
import type { ViewerModel } from '../src/model/computer.ts';
import { createLiveClient } from '../src/model/live.ts';
import { createReplayClient, MissingRecordingError } from '../src/model/replay.ts';
import { createPortalAdapter } from '../src/portal.ts';
import type { Viewer } from '../src/viewer.ts';

const fixtures = fileURLToPath(new URL('../fixtures/replay', import.meta.url));
const claim = loadSeed().claims.find((c) => c.claimId === 'CLM-1007')!;
const report = { claimId: 'CLM-1007', appealDeadline: '2030-06-30' };

const use = (id: string, name: string, input: unknown = {}) =>
  ({ type: 'tool_use', id, name, input, toolset_name: 'computer' });
const reportUse = (input: unknown = report) => ({ type: 'tool_use', id: 'r', name: 'report_letter', input });
const turn = (content: unknown[], stop_reason = 'tool_use') => ({ content, stop_reason, model: 'claude-sonnet-5-6' });

/** A scripted SDK. Keeps each request as it was when it was made. */
function scripted(...responses: ReturnType<typeof turn>[]) {
  const sent: any[] = [];
  const create = vi.fn(async (request: unknown) => {
    sent.push(structuredClone(request));
    return responses[Math.min(sent.length, responses.length) - 1];
  });
  return { sent, client: createLiveClient({ beta: { messages: { create } } } as unknown as Anthropic) };
}
function fakeViewer(looked = true, asked = ['screenshot']): Viewer & { performed: string[] } {
  const performed: string[] = [];
  return {
    performed,
    log: asked.map((name) => ({ name, input: {} })),
    async perform(name) {
      performed.push(name);
      if (name === 'type') return { ok: false, problem: 'type is not allowed here' };
      return name === 'screenshot' ? { ok: true, png: Buffer.from('png') } : { ok: true };
    },
    lastScreenshot: async () => (looked ? 'a'.repeat(64) : null),
    close: async () => {},
  };
}

test('the request holds the toolset with only three members on', async () => {
  const { sent, client } = scripted(turn([reportUse()]));
  expect(await client.readLetter('CLM-1007', fakeViewer())).toMatchObject({ ok: true, output: report });
  expect(sent[0]).toMatchObject({
    model: 'claude-sonnet-5-6', output_config: { effort: 'medium' }, fallbacks: 'default',
    tool_choice: { type: 'auto', disable_parallel_tool_use: true },
  });
  const [toolset, tool] = sent[0].tools;
  expect(toolset.type).toBe('computer_toolset_20260801');
  const off = Object.entries(toolset.configs).filter(([, c]) => (c as { enabled: boolean }).enabled === false);
  expect(off.map(([name]) => name).sort()).toEqual(['cursor_position', 'double_click', 'hold_key', 'key', 'left_click_drag',
    'left_mouse_down', 'left_mouse_up', 'middle_click', 'mouse_move', 'right_click', 'triple_click', 'type', 'wait', 'zoom']);
  expect(tool).toMatchObject({ name: 'report_letter', strict: true });
  expect(JSON.stringify(sent[0])).not.toContain(claim.patient.name);
});

test('a screenshot goes back as an image with toolset_name', async () => {
  const { sent, client } = scripted(turn([use('t1', 'screenshot')]), turn([reportUse()]));
  await client.readLetter('CLM-1007', fakeViewer());
  expect(sent[1].messages.at(-1)).toEqual({
    role: 'user',
    content: [{
      type: 'tool_result', tool_use_id: 't1', toolset_name: 'computer',
      content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: Buffer.from('png').toString('base64') } }],
    }],
  });
});

test('a refused action goes back as an error, and later blocks are not run', async () => {
  const { sent, client } = scripted(turn([use('t1', 'type', { text: 'x' }), use('t2', 'left_click')]), turn([reportUse()]));
  const viewer = fakeViewer();
  await client.readLetter('CLM-1007', viewer);
  expect(viewer.performed).toEqual(['type']);
  expect(sent[1].messages.at(-1).content).toEqual([
    { type: 'tool_result', tool_use_id: 't1', toolset_name: 'computer', is_error: true,
      content: [{ type: 'text', text: 'Error: type is not allowed here' }] },
    { type: 'tool_result', tool_use_id: 't2', toolset_name: 'computer', is_error: true,
      content: [{ type: 'text', text: 'Not executed: an earlier computer action in this turn failed.' }] },
  ]);
});

test('earlier assistant content is sent back unchanged', async () => {
  const content = [{ type: 'thinking', thinking: '', signature: 'sig' }, use('t1', 'screenshot')];
  const { sent, client } = scripted(turn(content), turn([reportUse()]));
  await client.readLetter('CLM-1007', fakeViewer());
  expect(sent[1].messages[1]).toEqual({ role: 'assistant', content });
  expect(sent[1].messages[0]).toEqual(sent[0].messages[0]);
});

test.each([
  ['refusal', turn([], 'refusal'), 'refusal', 1],
  ['max_tokens', turn([], 'max_tokens'), 'truncated', 1],
  ['end_turn without a report', turn([{ type: 'text', text: 'I cannot find it' }], 'end_turn'), 'invalid', 1],
  ['a report of the wrong shape', turn([reportUse({ claimId: 1 })]), 'invalid', 1],
  ['a ninth turn', turn([use('t', 'screenshot')]), 'invalid', 8],
])('%s gives no result', async (_name, response, reason, calls) => {
  const { sent, client } = scripted(response);
  expect(await client.readLetter('CLM-1007', fakeViewer())).toEqual({ ok: false, reason });
  expect(sent).toHaveLength(calls);
});

test('replay performs the recorded actions on the real viewer', async () => {
  const creds = { username: 'biller', password: 'demo-pass', totpSecret: 'JBSWY3DPEHPK3PXP' };
  const app = buildPortal({ seed: loadSeed().claims, ...creds });
  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  const adapter = await createPortalAdapter({ baseUrl, ...creds, screenshotDir: mkdtempSync(join(tmpdir(), 'relay-shots-')) });
  const viewer = (await adapter.openLetter('CLM-1007'))!;
  try {
    const result = await readDeadline(createReplayClient(fixtures), viewer, claim);
    expect(result).toMatchObject({ ok: true, deadline: '2030-06-30' });
    expect(viewer.log.map((e) => e.name)).toEqual(['screenshot', 'left_click', 'screenshot']);
    expect(viewer.log.every((e) => !e.problem)).toBe(true);
  } finally {
    await viewer.close();
    await adapter.close();
    await app.close();
  }
});

test('a stale replay recording is an error', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-rec-'));
  mkdirSync(join(dir, 'letter'));
  writeFileSync(join(dir, 'letter/CLM-1007.json'), JSON.stringify({ handWritten: true, inputHash: 'old', actions: [], output: report }));
  await expect(createReplayClient(dir).readLetter('CLM-1007', fakeViewer())).rejects.toThrow(MissingRecordingError);
  await expect(createReplayClient(dir).readLetter('CLM-1006', fakeViewer())).rejects.toThrow(MissingRecordingError);
});

const saying = (output: unknown): ViewerModel =>
  ({ mode: 'replay', readLetter: async () => ({ ok: true, output: output as never, model: 'fake' }) });

test.each([
  ['another claim', { ...report, claimId: 'CLM-1006' }, true, /not about this claim/],
  ['an impossible date', { ...report, appealDeadline: '2030-02-30' }, true, /not a date/],
  ['words for a date', { ...report, appealDeadline: 'June 2030' }, true, /not a date/],
  ['a date before the service', { ...report, appealDeadline: '2026-01-01' }, true, /after the date of service/],
  ['no screenshot', report, false, /without looking/],
])('readDeadline refuses %s', async (_name, output, looked, problem) => {
  expect(await readDeadline(saying(output), fakeViewer(looked), claim))
    .toEqual({ ok: false, problem: expect.stringMatching(problem) });
});

test('a report in a response the API says to discard is not used', async () => {
  const { client } = scripted(turn([reportUse()], 'schema_enforcement_failed'));
  expect(await client.readLetter('CLM-1007', fakeViewer())).toEqual({ ok: false, reason: 'invalid' });
});

test('readDeadline refuses a page turned after the last look', async () => {
  const viewer = fakeViewer(true, ['screenshot', 'left_click']);
  expect(await readDeadline(saying(report), viewer, claim))
    .toEqual({ ok: false, problem: expect.stringMatching(/after the last look/) });
});

test('each request has a time limit and one retry, and the loop shares one deadline', async () => {
  const options: any[] = [];
  const answers = [turn([use('t1', 'screenshot')]), turn([reportUse()])];
  const create = vi.fn(async (_request: unknown, given: unknown) => {
    options.push(given);
    return answers[options.length - 1];
  });
  const client = createLiveClient({ beta: { messages: { create } } } as unknown as Anthropic);
  await client.readLetter('CLM-1007', fakeViewer());
  expect(options[0]).toMatchObject({ timeout: 30_000, maxRetries: 1 });
  expect(options[0].signal).toBeInstanceOf(AbortSignal);
  expect(options[1].signal).toBe(options[0].signal);
});
