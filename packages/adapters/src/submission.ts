/** The other system certainly did not get the submission. */
export class NotSentError extends Error {}

export interface PreparedSubmission {
  /**
   * Sends once. Never repeats it: NotSentError means nothing was received,
   * any other error means the outcome is unknown.
   */
  send(reference: string): Promise<void>;
  discard(): Promise<void>;
}
