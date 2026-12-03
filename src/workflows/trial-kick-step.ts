import { FatalError, RetryableError } from "workflow";

import { executeTrialKick, isTransientKickError, type ExecuteTrialKickResult } from "@/lib/trial-kick";

export interface TrialAutoKickPayload {
  groupEmail: string;
  studentEmail: string;
  trialToken: string;
  expiresAt: string;
}

/** Step Node.js thực thi kick học viên khỏi Google Group học thử sau 24 giờ. */
export async function kickTrialMemberStep(
  payload: TrialAutoKickPayload,
): Promise<ExecuteTrialKickResult> {
  "use step";

  console.log("[trial-auto-kick] executing kick step", {
    groupEmail: payload.groupEmail,
    studentEmail: payload.studentEmail,
    trialToken: payload.trialToken,
  });

  try {
    const result = await executeTrialKick({
      groupEmail: payload.groupEmail,
      studentEmail: payload.studentEmail,
      expectedToken: payload.trialToken,
    });
    console.log("[trial-auto-kick] kick step result", result);
    return result;
  } catch (error) {
    console.error("[trial-auto-kick] kick step error", error);
    if (isTransientKickError(error)) {
      throw new RetryableError(
        error instanceof Error ? error.message : "Lỗi tạm thời khi kick học thử",
        { retryAfter: "2m" },
      );
    }
    throw new FatalError(
      error instanceof Error ? error.message : "Không thể tự động kick học thử",
    );
  }
}
