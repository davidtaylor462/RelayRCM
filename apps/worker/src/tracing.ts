import type { ModelClient, ModelResult, ViewerModel } from '@relayrcm/adapters';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { BatchSpanProcessor, NodeTracerProvider } from '@opentelemetry/sdk-trace-node';
import { traced } from '@relayrcm/orchestrator';

/** Nothing is exported unless a collector is named. */
export function startTracing(env: Record<string, string | undefined>): { shutdown(): Promise<void> } | null {
  const endpoint = env.OTEL_EXPORTER_OTLP_ENDPOINT;
  if (!endpoint) return null;
  const exporter = new OTLPTraceExporter({ url: `${endpoint.replace(/\/$/, '')}/v1/traces`, timeoutMillis: 5000 });
  const provider = new NodeTracerProvider({
    resource: resourceFromAttributes({ 'service.name': 'relayrcm-worker' }),
    spanProcessors: [new BatchSpanProcessor(exporter)],
  });
  provider.register();
  // A collector that is down loses spans, never work.
  return { shutdown: () => provider.shutdown().catch(() => {}) };
}

export function traceModel(model: ModelClient & ViewerModel): ModelClient & ViewerModel {
  const call = <R extends ModelResult<unknown>>(step: string, work: () => Promise<R>) =>
    traced('model.call', { 'model.step': step, 'model.mode': model.mode }, async (span) => {
      const result = await work();
      span.setAttribute('outcome', result.ok ? 'ok' : result.reason);
      if (result.ok) span.setAttribute('model.name', result.model);
      return result;
    });
  return {
    mode: model.mode,
    run: (request) => call(request.step, () => model.run(request)),
    readLetter: (claimId, viewer) => call('letter', () => model.readLetter(claimId, viewer)),
  };
}
