import type { Job } from './api.ts';
import { LABELS } from './states.ts';

export function JobList({ jobs, selected, onSelect }: { jobs: Job[]; selected: string | null; onSelect: (id: string) => void }) {
  if (jobs.length === 0) return <p className="quiet">No jobs yet. Pick a claim and start one.</p>;
  return (
    <ul className="jobs">
      {jobs.map((job) => (
        <li key={job.id}>
          <button aria-current={job.id === selected} data-state={job.state} onClick={() => onSelect(job.id)}>
            <strong>{job.claimId}</strong>
            <span>{LABELS[job.state] ?? job.state}</span>
          </button>
        </li>
      ))}
    </ul>
  );
}
