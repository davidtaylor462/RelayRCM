import Anthropic from '@anthropic-ai/sdk';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import type { ModelClient, ModelRequest, ModelResult, ModelStep } from './client.ts';
import { runLetterLoop, type ViewerModel } from './computer.ts';

const sonnet = {
  model: 'claude-sonnet-5-6', effort: 'medium',
  extra: { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const },
} as const;
const SETTINGS: Record<ModelStep, { model: string; effort: 'low' | 'medium'; extra: object }> = {
  triage: sonnet,
  appeal_letter: sonnet,
  selectors: sonnet,
  // Naming a screen is a small job. Haiku has no server-side fallback.
  screen: { model: 'claude-haiku-5-5', effort: 'low', extra: {} },
};

export function createLiveClient(sdk: Anthropic = new Anthropic()): ModelClient & ViewerModel {
  return {
    mode: 'live',
    readLetter: (claimId, viewer) => runLetterLoop(sdk, claimId, viewer),
    async run<T>({ step, system, input, schema }: ModelRequest<T>): Promise<ModelResult<T>> {
      const { model, effort, extra } = SETTINGS[step];
      let response;
      try {
        response = await sdk.beta.messages.parse({
          model,
          max_tokens: 16000,
          ...extra,
          system,
          messages: [{ role: 'user', content: JSON.stringify(input) }],
          output_config: { effort, format: betaZodOutputFormat(schema) },
        });
      } catch (e) {
        // API and network errors are retried by the runner; unparseable output is not.
        if (e instanceof Anthropic.AnthropicError && !(e instanceof Anthropic.APIError)) {
          return { ok: false, reason: 'invalid' };
        }
        throw e;
      }
      if (response.stop_reason === 'refusal') return { ok: false, reason: 'refusal' };
      if (response.stop_reason === 'max_tokens') return { ok: false, reason: 'truncated' };
      const checked = schema.safeParse(response.parsed_output);
      if (response.stop_reason !== 'end_turn' || !checked.success) return { ok: false, reason: 'invalid' };
      return { ok: true, output: checked.data, model: response.model };
    },
  };
}
