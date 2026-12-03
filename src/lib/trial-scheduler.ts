import "server-only";

import { getRun, start } from "workflow/api";

import { trialAutoKickWorkflow } from "@/workflows/trial-auto-kick";
import type { TrialRecord } from "./admin-types";
import { isTrialStoreConfigured, setTrialWorkflowRunId } from "./trial-store";

export async function cancelTrialWorkflowRun(workflowRunId?: string): Promise<void> {
  if (!workflowRunId) return;
  try {
    await getRun(workflowRunId).cancel();
  } catch {
    // Run có thể đã kết thúc hoặc đã bị hủy trước đó; trialToken sẽ chặn chạy nhầm.
  }
}

/**
 * Khởi chạy workflow hẹn giờ kick sau đúng 24 giờ và lưu workflowRunId vào Redis.
 * Lỗi khởi chạy workflow không làm hỏng thao tác thêm Google Group; ZSET `trials:due` vẫn giữ lịch để quét bù.
 */
export async function scheduleTrialAutoKick(
  record: TrialRecord,
  previousWorkflowRunId?: string,
): Promise<string | undefined> {
  if (previousWorkflowRunId) {
    await cancelTrialWorkflowRun(previousWorkflowRunId);
  }
  if (!record.trialToken || !record.expiresAt) return undefined;

  try {
    const run = await start(trialAutoKickWorkflow, [
      {
        groupEmail: record.groupEmail,
        studentEmail: record.studentEmail,
        trialToken: record.trialToken,
        expiresAt: record.expiresAt,
      },
    ]);
    if (isTrialStoreConfigured()) {
      await setTrialWorkflowRunId(
        record.groupEmail,
        record.studentEmail,
        record.trialToken,
        run.runId,
      );
    }
    return run.runId;
  } catch (error) {
    console.error("[trial-scheduler] failed to start workflow", error);
    return undefined;
  }
}
