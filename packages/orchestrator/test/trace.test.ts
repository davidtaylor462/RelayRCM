import { InMemorySpanExporter, NodeTracerProvider, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-node';
import { afterAll, beforeAll, beforeEach, expect, test } from 'vitest';
import { createStore, runOnce, traced, type StepHandler, type Store, type StepState } from '../src/index.ts';
import { freshDatabase, truncate } from './db.ts';

const spans = new InMemorySpanExporter();
const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(spans)] });
let url: string;
let store: Store;
beforeAll(async () => {
  provider.register();
  url = await freshDatabase('relay_trace_test');
  store = createStore(url);
  await store.migrate();
});
beforeEach(async () => { await truncate(url); spans.reset(); });
afterAll(async () => { await store.close(); await provider.shutdown(); });

const handlers = (h: StepHandler): Record<StepState, StepHandler> =>
  ({ QUEUED: h, QUERY_PORTAL: h, QUERY_TERMINAL: h, ANALYZE_DENIAL: h, AWAITING_MFA: h, EXECUTE_COMMIT: h });
const finished = (name: string) => spans.getFinishedSpans().filter((s) => s.name === name);

test('a step is a span with its job, state, attempt and outcome', async () => {
  const job = await store.createJob('CLM-1');
  await runOnce(store, handlers(async () => ({ kind: 'next', to: 'QUERY_PORTAL' })));
  expect(finished('job.step')[0]!.attributes).toEqual(
    { 'job.id': job.id, 'claim.id': 'CLM-1', state: 'QUEUED', attempt: 1, outcome: 'ok' });
});

test('a failed step records the error type and nothing of the message', async () => {
  await store.createJob('CLM-1');
  await runOnce(store, handlers(async () => { throw new RangeError('Nora Quill 912-44-7781 not found'); }));
  const span = finished('job.step')[0]!;
  expect(span.attributes).toMatchObject({ outcome: 'error', 'error.type': 'RangeError' });
  const exported = JSON.stringify([span.name, span.attributes, span.events, span.status]);
  expect(exported).not.toMatch(/Nora|912-44-7781|not found/);
});

test('a span made during a step is inside it', async () => {
  await store.createJob('CLM-1');
  await runOnce(store, handlers(async () => {
    await traced('model.call', { 'model.step': 'triage' }, async () => {});
    return { kind: 'next', to: 'QUERY_PORTAL' };
  }));
  const step = finished('job.step')[0]!.spanContext();
  const call = finished('model.call')[0]!;
  expect(call.parentSpanContext?.spanId).toBe(step.spanId);
  expect(call.spanContext().traceId).toBe(step.traceId);
});
