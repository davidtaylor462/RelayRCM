import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { hashOf } from '@relayrcm/domain';
import { z } from 'zod';
import type { ModelClient, ModelRequest, ModelResult } from './client.ts';
import { LetterReportSchema, letterInputHash, type ViewerModel } from './computer.ts';

export class MissingRecordingError extends Error {}

const RecordingSchema = z.object({ inputHash: z.string(), handWritten: z.boolean(), output: z.unknown() });
/** For computer use the actions are replayed too, so that they pass through the viewer's limits. */
const LetterRecordingSchema = RecordingSchema.extend({
  actions: z.array(z.object({ name: z.string(), input: z.unknown() })),
});

export function createReplayClient(dir: string): ModelClient & ViewerModel {
  async function load<S extends typeof RecordingSchema>(step: string, key: string, hash: string, shape: S) {
    let text: string;
    try {
      text = await readFile(join(dir, step, `${key}.json`), 'utf8');
    } catch {
      throw new MissingRecordingError(`no recording for ${step} ${key}`);
    }
    const recording = shape.parse(JSON.parse(text)) as z.infer<S>;
    if (recording.inputHash !== hash) {
      throw new MissingRecordingError(`stale recording for ${step} ${key}: input has changed`);
    }
    return recording;
  }
  const answered = <T>(schema: z.ZodType<T>, output: unknown, handWritten: boolean): ModelResult<T> => {
    const checked = schema.safeParse(output);
    if (!checked.success) return { ok: false, reason: 'invalid' };
    return { ok: true, output: checked.data, model: handWritten ? 'replay (hand-written)' : 'replay (recorded)' };
  };

  return {
    mode: 'replay',
    async run<T>({ step, key, input, schema }: ModelRequest<T>): Promise<ModelResult<T>> {
      const recording = await load(step, key, hashOf(input), RecordingSchema);
      return answered(schema, recording.output, recording.handWritten);
    },
    async readLetter(claimId, viewer) {
      const recording = await load('letter', claimId, letterInputHash(claimId), LetterRecordingSchema);
      for (const { name, input } of recording.actions) {
        if (!(await viewer.perform(name, input)).ok) return { ok: false, reason: 'invalid' };
      }
      return answered(LetterReportSchema, recording.output, recording.handWritten);
    },
  };
}
