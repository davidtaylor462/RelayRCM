import type { StepHandler, StepState } from '@relayrcm/orchestrator';
import { analyzeDenial } from './analyze.ts';
import { executeCommit } from './execute.ts';
import { queryPortal } from './query.ts';
import { queryTerminal } from './terminal.ts';
import type { HandlerDeps } from './types.ts';

export type { FaultPoint, HandlerDeps } from './types.ts';

export function createHandlers(deps: HandlerDeps): Record<StepState, StepHandler> {
  return {
    QUEUED: async () => ({ kind: 'next', to: 'QUERY_PORTAL' }),
    QUERY_PORTAL: queryPortal(deps),
    QUERY_TERMINAL: queryTerminal(deps),
    ANALYZE_DENIAL: analyzeDenial(deps),
    EXECUTE_COMMIT: executeCommit(deps),
  };
}
