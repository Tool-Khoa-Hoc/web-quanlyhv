import { sleep } from "workflow";

import { kickTrialMemberStep, type TrialAutoKickPayload } from "./trial-kick-step";

/**
 * Workflow bền vững: ngủ đúng 24 giờ tới thời điểm `expiresAt` (0 tốn compute),
 * sau đó gọi step kick học viên khỏi nhóm học thử nếu chưa đăng ký chính thức.
 */
export async function trialAutoKickWorkflow(payload: TrialAutoKickPayload) {
  "use workflow";

  console.log("[trial-auto-kick] workflow started", {
    groupEmail: payload.groupEmail,
    studentEmail: payload.studentEmail,
    expiresAt: payload.expiresAt,
  });

  const targetMs = Date.parse(payload.expiresAt);
  if (Number.isFinite(targetMs)) {
    await sleep(new Date(targetMs));
  } else {
    await sleep("1d");
  }

  return await kickTrialMemberStep(payload);
}
