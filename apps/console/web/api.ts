export type Job = { id: string; claimId: string; state: string; reason: string | null; data?: Record<string, any> };
export type Payload =
  | { type: 'APPEAL'; claimId: string; letter: string }
  | { type: 'CORRECTED_CLAIM'; claimId: string; fields: Record<string, string> }
  | { type: 'WRITE_OFF'; claimId: string; amountCents: number; reasonCode: string };
export type Detail = {
  job: Job;
  timeline: { id: number; at: string; type: string; data: any; screenshotSha256: string | null }[];
  approval: { id: string; payload: Payload; payloadHash: string; status: string } | null;
};
export type Meta = { mode: 'live' | 'replay'; claimIds: string[] };

export async function get<T>(path: string): Promise<T> {
  const res = await fetch(path);
  if (!res.ok) throw new Error(`${path} returned ${res.status}`);
  return res.json() as Promise<T>;
}

export const post = (path: string, body: object) =>
  fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
