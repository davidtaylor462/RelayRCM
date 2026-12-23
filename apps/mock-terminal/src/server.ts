import { createHash, timingSafeEqual } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Adjustment, Claim } from '@relayrcm/domain';
import ssh2 from 'ssh2';
import { open, press, render, type Book, type Key, type Variant } from './screens.ts';

export type TerminalOptions = {
  seed: Claim[];
  username: string;
  password: string;
  variant?: Variant;
  adjustments?: Record<string, Adjustment[]>;
  /** Test switches, read while running. */
  faults?: { dropAfterCommit?: boolean; chunkBytes?: number; delayMs?: number; showClaimId?: string;
    /** Delays every redraw, as a slow link would. */
    latencyMs?: number;
    /** Stops once in the middle of the first redraw that contains this text. */
    pauseAfter?: { text: string; ms: number };
  };
};

const KEYS: [string, Key][] = [['\x1b[21~', 'F10'], ['\x1bOR', 'F3'], ['\t', 'TAB'], ['\r', 'ENTER']];

function parseKeys(input: string): Key[] {
  const keys: Key[] = [];
  for (let i = 0; i < input.length;) {
    const special = KEYS.find(([sequence]) => input.startsWith(sequence, i));
    if (special) {
      keys.push(special[1]);
      i += special[0].length;
    } else {
      if (input[i]! >= ' ') keys.push({ char: input[i]! });
      i += 1;
    }
  }
  return keys;
}

const same = (a: string, b: string) => {
  const hash = (s: string) => createHash('sha256').update(s).digest();
  return timingSafeEqual(hash(a), hash(b));
};

export function buildTerminal(opts: TerminalOptions) {
  const book: Book = {
    claims: new Map(opts.seed.map((c) => [c.claimId, c])),
    adjustments: new Map(Object.entries(structuredClone(opts.adjustments ?? {}))),
  };
  const ctx = { book, username: opts.username, password: opts.password };
  const hostKey = ssh2.utils.generateKeyPairSync('ed25519');
  const parsed = ssh2.utils.parseKey(hostKey.public);
  if (parsed instanceof Error) throw parsed;
  const fingerprint = createHash('sha256').update(parsed.getPublicSSH()).digest('base64');
  const connections = new Set<ssh2.Connection>();

  const server = new ssh2.Server({ hostKeys: [hostKey.private] }, (client) => {
    connections.add(client);
    client.on('close', () => connections.delete(client)).on('error', () => {});
    client.on('authentication', (auth) => {
      if (auth.method === 'password' && same(auth.username, opts.username) && same(auth.password, opts.password)) auth.accept();
      else auth.reject(['password']);
    });
    client.on('ready', () => client.on('session', (acceptSession) => {
      const session = acceptSession();
      session.on('pty', (accept) => accept?.());
      session.on('shell', (accept) => {
        const stream = accept();
        let state = open('SIGN_ON');
        let writing = Promise.resolve();
        const draw = () => {
          const out = Buffer.from(render(state, opts.variant ?? 'standard', book, opts.faults?.showClaimId));
          const due = Date.now() + (opts.faults?.latencyMs ?? 0);
          const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
          writing = writing.then(async () => {
            if (due > Date.now()) await sleep(due - Date.now());
            const pause = opts.faults?.pauseAfter;
            const at = pause ? out.indexOf(pause.text) : -1;
            if (pause && at >= 0) {
              opts.faults!.pauseAfter = undefined;
              const cut = at + Buffer.byteLength(pause.text);
              if (stream.destroyed) return;
              stream.write(out.subarray(0, cut));
              await sleep(pause.ms);
              if (!stream.destroyed) stream.write(out.subarray(cut));
              return;
            }
            const size = opts.faults?.chunkBytes ?? out.length;
            for (let i = 0; i < out.length; i += size) {
              if (stream.destroyed) return;
              stream.write(out.subarray(i, i + size));
              if (i + size < out.length) await new Promise((r) => setTimeout(r, opts.faults?.delayMs ?? 1));
            }
          });
        };
        draw();
        stream.on('data', (data: Buffer) => {
          for (const key of parseKeys(data.toString())) {
            state = press(state, key, ctx);
            if (opts.faults?.dropAfterCommit && state.message === 'ADJUSTMENT POSTED') return client.end();
          }
          draw();
        });
      });
    }));
  });

  return {
    listen: (port: number, host = '127.0.0.1') =>
      new Promise<{ port: number; fingerprint: string }>((resolve) => {
        server.listen(port, host, () => resolve({ port: (server.address() as AddressInfo).port, fingerprint }));
      }),
    close: () =>
      new Promise<void>((resolve) => {
        for (const client of connections) client.end();
        server.close(() => resolve());
      }),
    adjustments: (claimId: string): Adjustment[] => book.adjustments.get(claimId) ?? [],
  };
}
