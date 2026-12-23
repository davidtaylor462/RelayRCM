import ssh2 from 'ssh2';

/** A bare SSH client that records everything the terminal sends. */
export async function connect(port: number, password = 'demo-pass') {
  const client = new ssh2.Client();
  await new Promise<void>((resolve, reject) => {
    client.once('ready', resolve).once('error', reject);
    client.connect({ host: '127.0.0.1', port, username: 'biller', password, hostVerifier: () => true });
  });
  const stream = await new Promise<ssh2.ClientChannel>((resolve, reject) =>
    client.shell({ cols: 80, rows: 24 }, (e, s) => (e ? reject(e) : resolve(s))));
  let out = '';
  stream.on('data', (d: Buffer) => { out += d.toString(); });
  /** Sends keys and returns the last screen drawn once output has gone quiet. */
  const send = async (keys: string) => {
    stream.write(keys);
    await new Promise((r) => setTimeout(r, 120));
    return out.split('\x1b[2J').at(-1)!;
  };
  return { send, close: () => client.end() };
}
export const ENTER = '\r';
export const TAB = '\t';
export const F3 = '\x1bOR';
export const F10 = '\x1b[21~';
