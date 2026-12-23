export const LABELS: Record<string, string> = {
  QUEUED: 'Queued',
  QUERY_PORTAL: 'Reading the portal',
  ANALYZE_DENIAL: 'Analyzing the denial',
  AWAITING_APPROVAL: 'Waiting for approval',
  EXECUTE_COMMIT: 'Submitting',
  COMPLETED: 'Completed',
  REJECTED: 'Rejected',
  NEEDS_REVIEW: 'Needs review',
  FAILED: 'Failed',
};
/** The route a claim takes, in order. The other states are exits from it. */
export const ROUTE = ['QUEUED', 'QUERY_PORTAL', 'ANALYZE_DENIAL', 'AWAITING_APPROVAL', 'EXECUTE_COMMIT', 'COMPLETED'];
