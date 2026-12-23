import type { z } from 'zod';
import type { ModelInput } from '../redact.ts';

export type ModelStep = 'triage' | 'appeal_letter';
export type ModelResult<T> =
  | { ok: true; output: T; model: string }
  | { ok: false; reason: 'refusal' | 'truncated' | 'invalid' };
export type ModelRequest<T> = { step: ModelStep; system: string; input: ModelInput; schema: z.ZodType<T> };

export interface ModelClient {
  readonly mode: 'live' | 'replay';
  run<T>(request: ModelRequest<T>): Promise<ModelResult<T>>;
}
