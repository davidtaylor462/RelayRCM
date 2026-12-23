import { randomInt, randomUUID } from 'node:crypto';
import cookie from '@fastify/cookie';
import formbody from '@fastify/formbody';
import type { ActionType, Claim, Letter } from '@relayrcm/domain';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import * as OTPAuth from 'otpauth';
import { loadSeed } from './seed.ts';
import { claimPage, eobPage, letterPage, loginPage, outboxPage, page, verifyPage, type Variant } from './views.ts';

export type PortalOptions = {
  seed: Claim[];
  /** Denial letters shown in the viewer. Defaults to the seed file's. */
  letters?: Letter[];
  username: string;
  password: string;
  totpSecret: string;
  /** chaos renames labels and drops the hooks; chaos-buttons renames the buttons too. */
  variant?: Variant;
  /** totp asks for an authenticator code with the password; code emails one afterwards. */
  mfa?: 'totp' | 'code';
  /** How long an emailed code works. Defaults to 10 minutes. */
  codeTtlMs?: number;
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
  const mfa = opts.mfa ?? 'totp';
  const signIn = (reply: FastifyReply) => {
    const session = randomUUID();
    sessions.add(session);
    reply.setCookie('nhp_session', session, { path: '/', httpOnly: true, sameSite: 'strict' });
    return reply.redirect('/welcome');
  };
  app.get('/login', (_req, reply) => html(reply, loginPage(undefined, mfa)));
  app.post('/login', (req, reply) => {
    const body = (req.body ?? {}) as Record<string, string>;
    const rejected = (opts.faults?.rejectLogins ?? 0) > 0;
    if (rejected) opts.faults!.rejectLogins! -= 1;
    const ok =
      !rejected &&
      body.username === opts.username &&
      body.password === opts.password &&
      (mfa === 'code' || totp.validate({ token: body.code ?? '', window: 1 }) !== null);
    if (!ok) return html(reply, loginPage('Sign in failed', mfa), 401);
    return mfa === 'code' ? sendCode(reply) : signIn(reply);
  });

  const challenges = new Map<string, { code: string; expiresAt: number; wrong: number }>();
  const outbox: string[] = [];
  function sendCode(reply: FastifyReply) {
    const id = randomUUID();
    const code = String(randomInt(1_000_000)).padStart(6, '0');
    challenges.set(id, { code, expiresAt: Date.now() + (opts.codeTtlMs ?? 600_000), wrong: 0 });
    outbox.unshift(code);
    reply.setCookie('nhp_pending', id, { path: '/', httpOnly: true, sameSite: 'strict' });
    return reply.redirect('/verify');
  }
  if (mfa === 'code') {
    app.get('/outbox', (_req, reply) => html(reply, outboxPage(outbox)));
    app.get('/verify', (req, reply) =>
      challenges.has(req.cookies.nhp_pending ?? '') ? html(reply, verifyPage()) : reply.redirect('/login'));
    app.post('/verify', (req, reply) => {
      const id = req.cookies.nhp_pending ?? '';
      const challenge = challenges.get(id);
      if (!challenge || Date.now() >= challenge.expiresAt) {
        challenges.delete(id);
        return reply.redirect('/login');
      }
      if ((req.body as Record<string, string> | undefined)?.code !== challenge.code) {
        challenge.wrong += 1;
        if (challenge.wrong < 3) return html(reply, verifyPage('That code was not accepted'), 401);
        challenges.delete(id);
        return reply.redirect('/login?locked=1');
      }
      challenges.delete(id);
      return signIn(reply);
    });
  }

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

  const letters = opts.letters ?? loadSeed().letters;
  app.get('/claims/:id/letters', guarded, (req, reply) => {
    const claim = find(req);
    const letter = claim && letters.find((l) => l.claimId === claim.claimId);
    return letter ? html(reply, letterPage(letter.claimId, letter.appealDeadline)) : notFound(reply);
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
