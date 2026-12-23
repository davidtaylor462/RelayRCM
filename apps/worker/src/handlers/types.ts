import type { loadBillingRecord, ModelClient, PortalAdapter, TerminalAdapter, ViewerModel } from '@relayrcm/adapters';
import type { Store } from '@relayrcm/orchestrator';

export type FaultPoint = 'before_record' | 'after_record' | 'after_submit' | 'after_confirm';
export type HandlerDeps = {
  store: Store;
  portal: PortalAdapter;
  terminal: TerminalAdapter;
  model: ModelClient;
  /** Works the letter viewer. */
  viewerModel: ViewerModel;
  /** Today as YYYY-MM-DD, for appeal deadlines. */
  today?: () => string;
  billing: typeof loadBillingRecord;
  /** Fault injection for the crash tests. */
  fault?: (point: FaultPoint) => void;
};

export const today = (deps: HandlerDeps) => deps.today?.() ?? new Date().toISOString().slice(0, 10);
