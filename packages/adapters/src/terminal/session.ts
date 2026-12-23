import { createHash } from 'node:crypto';
import xterm from '@xterm/headless';
import ssh2 from 'ssh2';

export class ScreenTimeoutError extends Error {}

export type Key = 'TAB' | 'ENTER' | 'F3' | 'F10';
const SEQUENCES: Record<Key, string> = { TAB: '\t', ENTER: '\r', F3: '\x1bOR', F10: '\x1b[21~' };
const QUIET_MS = 200;

/** Every screen of this terminal draws its key legend on the last row, after everything else. */
export const isComplete = (screen: string[]) => (screen[23] ?? '') !== '';

export type SessionConfig = {
  host: string; port: number; username: string; password: string;
  /** Base64 SHA-256 of the server's public key. */
  hostFingerprint?: string;
  insecureHostKey?: boolean;
  timeoutMs?: number;
};

export interface TerminalSession {
  screen(): string[];
  waitFor(match: (screen: string[]) => boolean): Promise<string[]>;
  /** Resolves with the screen once it is complete and nothing has arrived for a short while. */
  settle(): Promise<string[]>;
  press(key: Key): void;
  type(text: string): void;
  close(): void;
}

export async function openSession(cfg: SessionConfig): Promise<TerminalSession> {
  if (!cfg.hostFingerprint && !cfg.insecureHostKey) {
    throw new Error('set a terminal host fingerprint, or allow an unverified host key explicitly');
  }
  const timeoutMs = cfg.timeoutMs ?? 10_000;
  const client = new ssh2.Client();
  const stream = await new Promise<ssh2.ClientChannel>((resolve, reject) => {
    client.on('error', reject);
    client.on('ready', () => client.shell({ cols: 80, rows: 24, term: 'vt100' }, (e, s) => (e ? reject(e) : resolve(s))));
    client.connect({
      host: cfg.host, port: cfg.port, username: cfg.username, password: cfg.password, readyTimeout: timeoutMs,
      hostVerifier: (key: Buffer) =>
        cfg.hostFingerprint ? createHash('sha256').update(key).digest('base64') === cfg.hostFingerprint : true,
    });
  }).catch((e: Error) => {
    client.end();
    throw /verification/i.test(e.message) ? new Error('terminal host key does not match the fingerprint') : e;
  });
  // Errors after this point show up as the stream closing.
  client.on('error', () => {});

  const grid = new xterm.Terminal({ cols: 80, rows: 24, allowProposedApi: true });
  const listeners = new Set<() => void>();
  let lastData = Date.now();
  let closed = false;
  const changed = () => { for (const listener of [...listeners]) listener(); };
  stream.on('data', (data: Buffer) => {
    lastData = Date.now();
    // The callback runs after the bytes have been applied to the grid.
    grid.write(data, changed);
  });
  stream.on('close', () => { closed = true; changed(); });

  const screen = () => {
    const buffer = grid.buffer.active;
    return Array.from({ length: 24 }, (_, i) => buffer.getLine(buffer.baseY + i)?.translateToString(true) ?? '');
  };

  function waitFor(match: (s: string[]) => boolean): Promise<string[]> {
    return new Promise((resolve, reject) => {
      const done = (act: () => void) => { clearTimeout(timer); listeners.delete(check); act(); };
      const check = () => {
        const now = screen();
        if (match(now)) done(() => resolve(now));
        else if (closed) done(() => reject(new Error('terminal connection closed')));
      };
      const timer = setTimeout(
        // Only the title: the rest of a screen can carry patient details, and errors are logged.
        () => done(() => reject(new ScreenTimeoutError(`screen did not appear; last screen: ${screen()[0]!.trim()}`))),
        timeoutMs,
      );
      listeners.add(check);
      check();
    });
  }

  return {
    screen,
    waitFor,
    async settle() {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() - lastData < QUIET_MS || !isComplete(screen())) {
        if (closed) throw new Error('terminal connection closed');
        if (Date.now() > deadline) {
          throw new ScreenTimeoutError(`screen never finished drawing: ${screen()[0]!.trim()}`);
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      return screen();
    },
    press: (key) => { lastData = Date.now(); stream.write(SEQUENCES[key]); },
    type: (text) => { lastData = Date.now(); stream.write(text); },
    close: () => { client.end(); grid.dispose(); },
  };
}
