import type { Claim } from '@relayrcm/domain';
import type { ViewerModel } from './model/computer.ts';
import type { Viewer } from './viewer.ts';

const isDate = (text: string) => {
  const time = Date.parse(`${text}T00:00:00Z`);
  return /^\d{4}-\d{2}-\d{2}$/.test(text) && !Number.isNaN(time) && new Date(time).toISOString().slice(0, 10) === text;
};

/** The appeal deadline as the model read it, after what code can check about it. */
export async function readDeadline(model: ViewerModel, viewer: Viewer, claim: Claim): Promise<
  { ok: true; deadline: string; screenshotSha256: string } | { ok: false; problem: string }
> {
  const problem = (text: string) => ({ ok: false as const, problem: text });
  const result = await model.readLetter(claim.claimId, viewer);
  if (!result.ok) return problem(`reading the denial letter gave no usable answer (${result.reason})`);
  const { claimId, appealDeadline } = result.output;
  if (claimId !== claim.claimId) return problem('the letter that was read is not about this claim');
  if (!isDate(appealDeadline)) return problem('the appeal deadline that was read is not a date');
  if (appealDeadline <= claim.serviceDate) {
    return problem('the appeal deadline that was read is not after the date of service');
  }
  const screenshotSha256 = await viewer.lastScreenshot();
  if (!screenshotSha256) return problem('an appeal deadline was reported without looking at the letter');
  // The operator is shown the last picture, so it has to be what was on screen when the date was reported.
  if (viewer.log.filter((entry) => !entry.problem).at(-1)?.name !== 'screenshot') {
    return problem('the letter was turned after the last look, so there is no page to show for the date');
  }
  return { ok: true, deadline: appealDeadline, screenshotSha256 };
}
