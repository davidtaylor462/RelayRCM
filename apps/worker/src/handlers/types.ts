import type { loadBillingRecord, ModelClient, PortalAdapter } from '@relayrcm/adapters';
import type { Store } from '@relayrcm/orchestrator';

export type FaultPoint = 'before_record' | 'after_record' | 'after_submit' | 'after_confirm';
export type HandlerDeps = {
  store: Store;
  portal: PortalAdapter;
  model: ModelClient;
  billing: typeof loadBillingRecord;
  /** Fault injection for the crash tests. */
  fault?: (point: FaultPoint) => void;
};
