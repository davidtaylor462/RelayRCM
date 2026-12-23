export const LABELS: Record<string, string> = {
  QUEUED: 'Queued',
  QUERY_PORTAL: 'Reading the portal',
  QUERY_TERMINAL: 'Checking the terminal',
  ANALYZE_DENIAL: 'Analyzing the denial',
  AWAITING_APPROVAL: 'Waiting for approval',
  AWAITING_MFA: 'Waiting for a sign-in code',
  EXECUTE_COMMIT: 'Submitting',
  COMPLETED: 'Completed',
  REJECTED: 'Rejected',
  NEEDS_REVIEW: 'Needs review',
  FAILED: 'Failed',
};
/** The route a claim takes, in order. The other states are exits from it. */
export const ROUTE = ['QUEUED', 'QUERY_PORTAL', 'QUERY_TERMINAL', 'ANALYZE_DENIAL', 'AWAITING_APPROVAL', 'EXECUTE_COMMIT', 'COMPLETED'];
