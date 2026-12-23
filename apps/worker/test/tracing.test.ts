import { InMemorySpanExporter, NodeTracerProvider, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-node';
import { traced } from '@relayrcm/orchestrator';
import { expect, test } from 'vitest';
import { startTracing, traceModel } from '../src/tracing.ts';

test('no endpoint, no exporter', () => {
  expect(startTracing({})).toBeNull();
  expect(startTracing({ OTEL_EXPORTER_OTLP_ENDPOINT: '' })).toBeNull();
});

test('a model call is a span with its step, mode and the model that answered, and nothing else', async () => {
  const spans = new InMemorySpanExporter();
  const provider = new NodeTracerProvider({ spanProcessors: [new SimpleSpanProcessor(spans)] });
  provider.register();
  const model = traceModel({
    mode: 'replay',
    run: async () => ({ ok: true as const, output: 'Nora' as never, model: 'replay (recorded)' }),
    readLetter: async () => { throw new TypeError('Nora'); },
  });
  await model.run({ step: 'triage', key: 'CLM-1', system: 'Nora', input: {} as never, schema: {} as never });
  await expect(model.readLetter('CLM-1', {} as never)).rejects.toThrow('Nora');
  const [run, letter] = spans.getFinishedSpans();
  expect(run!.attributes).toEqual({ 'model.step': 'triage', 'model.mode': 'replay', 'model.name': 'replay (recorded)', outcome: 'ok' });
  expect(letter!.attributes).toEqual({ 'model.step': 'letter', 'model.mode': 'replay', 'error.type': 'TypeError' });
  expect(JSON.stringify([letter!.events, letter!.status])).not.toContain('Nora');
  await provider.shutdown();
  // Lets the next test register its own.
  const { context, trace } = await import('@opentelemetry/api');
  trace.disable();
  context.disable();
});

test('a collector that is down does not fail a step', async () => {
  const tracing = startTracing({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:1' })!;
  expect(await traced('job.step', {}, async () => 'done')).toBe('done');
  await expect(tracing.shutdown()).resolves.toBeUndefined();
}, 30_000);
