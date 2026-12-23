import type { z } from 'zod';
import type { ModelInput } from '../redact.ts';
import type { RepairInput } from '../selectors/repair.ts';
import type { ScreenInput } from '../terminal/recognise.ts';

export type ModelStep = 'triage' | 'appeal_letter' | 'screen' | 'selectors';
export type ModelResult<T> =
  | { ok: true; output: T; model: string }
  | { ok: false; reason: 'refusal' | 'truncated' | 'invalid' };
export type ModelRequest<T> = {
  step: ModelStep;
  /** Names the replay recording. */
  key: string;
  system: string;
  input: ModelInput | ScreenInput | RepairInput;
  schema: z.ZodType<T>;
};

export interface ModelClient {
  readonly mode: 'live' | 'replay';
  run<T>(request: ModelRequest<T>): Promise<ModelResult<T>>;
}
