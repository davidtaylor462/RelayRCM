import type { StepHandler, StepState } from '@relayrcm/orchestrator';
import { analyzeDenial } from './analyze.ts';
import { executeCommit } from './execute.ts';
import { awaitCode, pausing } from './mfa.ts';
import { queryPortal } from './query.ts';
import { queryTerminal } from './terminal.ts';
import type { HandlerDeps } from './types.ts';

export type { FaultPoint, HandlerDeps } from './types.ts';

export function createHandlers(deps: HandlerDeps): Record<StepState, StepHandler> {
  return {
    QUEUED: async () => ({ kind: 'next', to: 'QUERY_PORTAL' }),
    QUERY_PORTAL: pausing('QUERY_PORTAL', queryPortal(deps)),
    QUERY_TERMINAL: queryTerminal(deps),
    ANALYZE_DENIAL: pausing('ANALYZE_DENIAL', analyzeDenial(deps)),
    AWAITING_MFA: awaitCode(deps),
    EXECUTE_COMMIT: pausing('EXECUTE_COMMIT', executeCommit(deps)),
  };
}
