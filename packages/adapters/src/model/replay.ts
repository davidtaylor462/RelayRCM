import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { hashOf } from '@relayrcm/domain';
import { z } from 'zod';
import type { ModelClient, ModelRequest, ModelResult } from './client.ts';

export class MissingRecordingError extends Error {}

const RecordingSchema = z.object({ inputHash: z.string(), handWritten: z.boolean(), output: z.unknown() });

export function createReplayClient(dir: string): ModelClient {
  return {
    mode: 'replay',
    async run<T>({ step, input, schema }: ModelRequest<T>): Promise<ModelResult<T>> {
      const file = join(dir, step, `${input.claimId}.json`);
      let text: string;
      try {
        text = await readFile(file, 'utf8');
      } catch {
        throw new MissingRecordingError(`no recording for ${step} ${input.claimId}`);
      }
      const recording = RecordingSchema.parse(JSON.parse(text));
      if (recording.inputHash !== hashOf(input)) {
        throw new MissingRecordingError(`stale recording for ${step} ${input.claimId}: input has changed`);
      }
      const checked = schema.safeParse(recording.output);
      if (!checked.success) return { ok: false, reason: 'invalid' };
      const model = recording.handWritten ? 'replay (hand-written)' : 'replay (recorded)';
      return { ok: true, output: checked.data, model };
    },
  };
}
