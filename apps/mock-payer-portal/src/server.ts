import { randomUUID } from 'node:crypto';
import cookie from '@fastify/cookie';
import formbody from '@fastify/formbody';
import type { ActionType, Claim } from '@relayrcm/domain';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import * as OTPAuth from 'otpauth';
import { claimPage, eobPage, loginPage, page, type Variant } from './views.ts';

export type PortalOptions = {
  seed: Claim[];
  username: string;
  password: string;
  totpSecret: string;
  /** chaos renames labels and drops the hooks; chaos-buttons renames the buttons too. */
  variant?: Variant;
  /** Test switches. Read on every request, so a test can flip them while running. */
  faults?: { dropSubmitResponse?: boolean; expireSessions?: boolean; rejectLogins?: number; expireOn?: string; extraTable?: boolean };
};

const CORRECTABLE: 'diagnosisCodes'[] = ['diagnosisCodes'];

export function buildPortal(opts: PortalOptions): FastifyInstance {
  const app = Fastify({ forceCloseConnections: true });
  const claims = new Map(structuredClone(opts.seed).map((c) => [c.claimId, c]));
  const sessions = new Set<string>();
  const totp = new OTPAuth.TOTP({ secret: OTPAuth.Secret.fromBase32(opts.totpSecret) });
  app.register(cookie);
  app.register(formbody);

  const html = (reply: FastifyReply, body: string, status = 200) =>
    reply.code(status).type('text/html; charset=utf-8').send(body);

  app.get('/health', async () => ({ ok: true }));
  app.get('/login', (_req, reply) => html(reply, loginPage()));
  app.post('/login', (req, reply) => {
    const body = (req.body ?? {}) as Record<string, string>;
    const rejected = (opts.faults?.rejectLogins ?? 0) > 0;
    if (rejected) opts.faults!.rejectLogins! -= 1;
    const ok =
      !rejected &&
      body.username === opts.username &&
      body.password === opts.password &&
      totp.validate({ token: body.code ?? '', window: 1 }) !== null;
    if (!ok) return html(reply, loginPage('Sign in failed'), 401);
    const session = randomUUID();
    sessions.add(session);
    reply.setCookie('nhp_session', session, { path: '/', httpOnly: true, sameSite: 'strict' });
    return reply.redirect('/welcome');
  });

  const requireSession = async (req: FastifyRequest, reply: FastifyReply) => {
    const expireOn = opts.faults?.expireOn;
    if (opts.faults?.expireSessions || (expireOn && req.url.includes(expireOn))) {
      opts.faults!.expireSessions = false;
      opts.faults!.expireOn = undefined;
      sessions.clear();
    }
    if (!sessions.has(req.cookies.nhp_session ?? '')) return reply.redirect('/login');
  };
  const guarded = { preHandler: requireSession };
  const find = (req: FastifyRequest) => claims.get((req.params as { id: string }).id);
  const notFound = (reply: FastifyReply) => html(reply, page('Claim not found', ''), 404);

  app.get('/welcome', guarded, (_req, reply) => html(reply, page('Signed in', '')));
  app.get('/claims/:id', guarded, (req, reply) => {
    const claim = find(req);
    if (!claim) return notFound(reply);
    const body = claimPage(claim, CORRECTABLE, opts.variant);
    const extra = '<table><tr><th>Remittance</th></tr></table></body>';
    return html(reply, opts.faults?.extraTable ? body.replace('</body>', extra) : body);
  });
  app.get('/claims/:id/eob', guarded, (req, reply) => {
    const claim = find(req);
    return claim?.denial ? html(reply, eobPage(claim, opts.variant)) : notFound(reply);
  });

  const submit = (actionType: ActionType) => (req: FastifyRequest, reply: FastifyReply) => {
    const claim = find(req);
    if (!claim) return notFound(reply);
    const body = (req.body ?? {}) as Record<string, string>;
    // Deliberately accepts repeats, as a real payer may.
    claim.history.push({ actionType, reference: body.reference ?? '', submittedAt: new Date().toISOString() });
    if (opts.faults?.dropSubmitResponse) {
      reply.hijack();
      req.raw.socket.destroy();
      return;
    }
    return reply.redirect(`/claims/${claim.claimId}`);
  };
  app.post('/claims/:id/corrections', guarded, submit('CORRECTED_CLAIM'));
  app.post('/claims/:id/appeals', guarded, submit('APPEAL'));

  return app;
}
