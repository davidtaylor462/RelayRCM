import { useCallback, useEffect, useState } from 'react';
import { get, post, type Detail, type Job, type Meta } from './api.ts';
import { JobDetail } from './JobDetail.tsx';
import { JobList } from './JobList.tsx';

const POLL_MS = 2000;

export function App() {
  const [meta, setMeta] = useState<Meta | null>(null);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [detail, setDetail] = useState<Detail | null>(null);
  const [claimId, setClaimId] = useState('');
  const [message, setMessage] = useState<string | null>(null);
  const [offline, setOffline] = useState(false);
  const current = selected ?? jobs[0]?.id ?? null;

  const refresh = useCallback(async () => {
    try {
      const list = await get<Job[]>('/api/jobs');
      setJobs(list);
      const id = selected ?? list[0]?.id;
      if (id) setDetail(await get<Detail>(`/api/jobs/${id}`));
      setOffline(false);
    } catch {
      setOffline(true);
    }
  }, [selected]);

  useEffect(() => {
    void get<Meta>('/api/meta').then(setMeta, () => setOffline(true));
  }, []);
  useEffect(() => {
    void refresh();
    const timer = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(timer);
  }, [refresh]);

  async function start() {
    const chosen = claimId || meta?.claimIds[0];
    if (!chosen) return;
    setMessage(null);
    const res = await post('/api/jobs', { claimId: chosen });
    if (!res.ok) {
      setMessage(res.status === 409 ? `${chosen} already has an open job.` : 'The job could not be started.');
      return;
    }
    setSelected(((await res.json()) as Job).id);
    await refresh();
  }

  return (
    <div className="console">
      <header>
        <h1>RelayRCM</h1>
        {meta && <span className="mode">{meta.mode === 'replay' ? 'Replay: recorded responses' : 'Live'}</span>}
      </header>
      <aside>
        <form onSubmit={(e) => { e.preventDefault(); void start(); }}>
          <label htmlFor="claim">Claim</label>
          <select id="claim" value={claimId} onChange={(e) => setClaimId(e.target.value)}>
            {meta?.claimIds.map((id) => <option key={id}>{id}</option>)}
          </select>
          <button type="submit">Start job</button>
        </form>
        {message && <p role="alert">{message}</p>}
        {offline && <p role="alert">The console cannot be reached. Retrying.</p>}
        <JobList jobs={jobs} selected={current} onSelect={setSelected} />
      </aside>
      <main>
        {/* Never show the previous job's proposal under a newly selected one. */}
        {detail && detail.job.id === current
          ? <JobDetail key={detail.job.id} detail={detail} />
          : <p className="quiet">{current ? 'Loading.' : 'Start a job to watch a claim move through.'}</p>}
      </main>
    </div>
  );
}
