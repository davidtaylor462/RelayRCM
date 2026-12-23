import Anthropic from '@anthropic-ai/sdk';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import type { ModelClient, ModelRequest, ModelResult } from './client.ts';

export function createLiveClient(sdk: Anthropic = new Anthropic()): ModelClient {
  return {
    mode: 'live',
    async run<T>({ system, input, schema }: ModelRequest<T>): Promise<ModelResult<T>> {
      let response;
      try {
        response = await sdk.beta.messages.parse({
          model: 'claude-sonnet-5-6',
          max_tokens: 16000,
          betas: ['server-side-fallback-2026-07-01'],
          fallbacks: 'default',
          system,
          messages: [{ role: 'user', content: JSON.stringify(input) }],
          output_config: { effort: 'medium', format: betaZodOutputFormat(schema) },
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
