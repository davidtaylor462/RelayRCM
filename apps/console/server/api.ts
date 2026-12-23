import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { OpenJobExistsError, StaleApprovalError, StaleCodeError, type Store } from '@relayrcm/orchestrator';
import Fastify, { type FastifyInstance } from 'fastify';
import { z } from 'zod';

export type ApiDeps = {
  store: Store; mode: 'live' | 'replay'; screenshotDir: string; claimIds: string[]; allowedHosts: string[];
};

const Id = z.object({ id: z.uuid() });
const NewJob = z.object({ claimId: z.string() });
const SignInCode = z.object({ challengeId: z.string(), code: z.string().regex(/^\d{6}$/) });
const Decision = z.object({ decision: z.enum(['APPROVED', 'REJECTED']), payloadHash: z.string() });

export function buildApi({ store, mode, screenshotDir, claimIds, allowedHosts }: ApiDeps): FastifyInstance {
  const app = Fastify({ forceCloseConnections: true });
  // Fastify parses text/plain by default, which a cross-site form can send.
  app.removeContentTypeParser('text/plain');

  // There are no user accounts, so other web pages in the operator's browser must be shut out.
  app.addHook('onRequest', async (req, reply) => {
    if (!allowedHosts.includes(req.headers.host ?? '')) return reply.code(403).send({ error: 'host not allowed' });
    const origin = req.headers.origin;
    if (req.method === 'POST' && origin !== undefined && !allowedHosts.some((h) => origin === `http://${h}`)) {
      return reply.code(403).send({ error: 'origin not allowed' });
    }
  });
  app.setErrorHandler((error, _req, reply) => {
    if (error instanceof z.ZodError) return reply.code(400).send({ error: 'invalid request' });
    if (error instanceof OpenJobExistsError) return reply.code(409).send({ error: 'this claim already has an open job' });
    if (error instanceof StaleApprovalError) return reply.code(409).send({ error: 'this proposal changed' });
    if (error instanceof StaleCodeError) return reply.code(409).send({ error: 'that sign-in is no longer waiting' });
    const status = (error as { statusCode?: number }).statusCode ?? 500;
    if (status >= 500) console.error(error);
    return reply.code(status).send({ error: status >= 500 ? 'internal error' : (error as Error).message });
  });

  app.get('/api/meta', async () => ({ mode, claimIds }));
  app.get('/api/jobs', async () => (await store.listJobs()).map(({ data: _data, ...job }) => job));
  app.get('/api/jobs/:id', async (req, reply) => {
    const { id } = Id.parse(req.params);
    const job = await store.getJob(id);
    if (!job) return reply.code(404).send({ error: 'no such job' });
    return { job, timeline: await store.getTimeline(id), approval: await store.getApproval(id) };
  });
  app.post('/api/jobs', async (req, reply) => {
    const { claimId } = NewJob.parse(req.body);
    if (!claimIds.includes(claimId)) return reply.code(400).send({ error: 'unknown claim' });
    return reply.code(201).send(await store.createJob(claimId));
  });
  app.post('/api/jobs/:id/code', async (req, reply) => {
    const { id } = Id.parse(req.params);
    const { challengeId, code } = SignInCode.parse(req.body);
    await store.submitCode(id, challengeId, code);
    return reply.code(204).send();
  });
  app.post('/api/approvals/:id/decision', async (req, reply) => {
    const { id } = Id.parse(req.params);
    const { decision, payloadHash } = Decision.parse(req.body);
    await store.decide(id, payloadHash, decision);
    return reply.code(204).send();
  });
  app.get('/api/screenshots/:sha', async (req, reply) => {
    const { sha } = z.object({ sha: z.string().regex(/^[0-9a-f]{64}$/) }).parse(req.params);
    const png = await readFile(join(screenshotDir, `${sha}.png`)).catch(() => null);
    if (!png) return reply.code(404).send({ error: 'no such screenshot' });
    return reply.type('image/png').send(png);
  });
  return app;
}
