import "server-only";

import type { admin_directory_v1 } from "googleapis";

import { recordSystemActivity } from "./activity-store";
import {
  SHEET_HOC_DTHT_GROUP_EMAIL,
  getCtvTrialGroupKeys,
  getDirectory,
} from "./google-admin";
import {
  TRIAL_DURATION_MS,
  getTrialRecord,
  isTrialStoreConfigured,
  listDueTrialRecords,
  listTrialRecords,
  markTrialKickOutcome,
} from "./trial-store";

export interface ExecuteTrialKickInput {
  groupEmail: string;
  studentEmail: string;
  expectedToken?: string;
  force?: boolean;
  actorEmail?: string;
  actorName?: string;
}

export type TrialKickOutcome =
  | "kicked"
  | "skipped_missing"
  | "skipped_superseded"
  | "skipped_registered"
  | "skipped_state"
  | "skipped_internal"
  | "skipped_privileged";

export interface ExecuteTrialKickResult {
  outcome: TrialKickOutcome;
  removedSheetHocDtht: boolean;
}

function getStatusCode(error: unknown): number | undefined {
  const err = error as { code?: number; status?: number; response?: { status?: number } };
  return err.code ?? err.status ?? err.response?.status;
}

export function isTransientKickError(error: unknown): boolean {
  const status = getStatusCode(error);
  if (status === 429 || (typeof status === "number" && status >= 500)) {
    return true;
  }
  const msg = error instanceof Error ? error.message.toLowerCase() : "";
  return (
    msg.includes("econnreset") ||
    msg.includes("etimedout") ||
    msg.includes("socket") ||
    msg.includes("rate limit") ||
    msg.includes("quota")
  );
}

/** True nếu email thuộc domain Google Workspace nội bộ (CTV / admin). */
export function isInternalDomainEmail(email: string): boolean {
  const domain = process.env.GOOGLE_WORKSPACE_DOMAIN?.trim().toLowerCase();
  if (!domain) return false;
  return email.trim().toLowerCase().endsWith(`@${domain}`);
}

/**
 * Kiểm tra học viên còn thuộc bất kỳ Google Group trả phí nào khác
 * (ngoài danh sách nhóm học thử và ngoài nhóm sheet-hoc-dtht) hay không.
 */
async function hasPaidGroupMembership(
  directory: admin_directory_v1.Admin,
  studentEmail: string,
): Promise<boolean> {
  const trialKeys = new Set(getCtvTrialGroupKeys());
  let pageToken: string | undefined;
  try {
    do {
      const res = await directory.groups.list({
        userKey: studentEmail,
        maxResults: 200,
        pageToken,
      });
      for (const group of res.data.groups ?? []) {
        const email = (group.email ?? "").trim().toLowerCase();
        if (!email) continue;
        if (email === SHEET_HOC_DTHT_GROUP_EMAIL) continue;
        if (trialKeys.has(email)) continue;
        return true;
      }
      pageToken = res.data.nextPageToken ?? undefined;
    } while (pageToken);
    return false;
  } catch (error) {
    // Nếu Google trả 404 (tài khoản không tồn tại / không có group), coi như không có nhóm trả phí.
    if (getStatusCode(error) === 404) return false;
    throw error;
  }
}

async function deleteMemberIgnoringMissing(
  directory: admin_directory_v1.Admin,
  groupKey: string,
  memberKey: string,
): Promise<boolean> {
  try {
    await directory.members.delete({ groupKey, memberKey });
    return true;
  } catch (error) {
    if (getStatusCode(error) === 404) return false;
    throw error;
  }
}

/**
 * Thực thi kick học viên khỏi nhóm học thử + gỡ sheet-hoc-dtht nếu chưa vào nhóm trả phí.
 * Có bảo vệ: không kick tài khoản nội bộ domain, không kick OWNER/MANAGER,
 * không kick nếu đã chuyển "da_dang_ky", và không để timer cũ kick lượt mới (trialToken).
 */
export async function executeTrialKick(
  input: ExecuteTrialKickInput,
): Promise<ExecuteTrialKickResult> {
  const groupEmail = input.groupEmail.trim().toLowerCase();
  const studentEmail = input.studentEmail.trim().toLowerCase();
  const kvReady = isTrialStoreConfigured();

  if (kvReady) {
    const record = await getTrialRecord(groupEmail, studentEmail);
    if (!input.force) {
      if (!record) {
        return { outcome: "skipped_missing", removedSheetHocDtht: false };
      }
      if (input.expectedToken && record.trialToken && record.trialToken !== input.expectedToken) {
        return { outcome: "skipped_superseded", removedSheetHocDtht: false };
      }
      if (record.status === "da_dang_ky") {
        await markTrialKickOutcome(groupEmail, studentEmail, {
          expectedToken: input.expectedToken,
          autoKickStatus: "skipped_registered",
        });
        return { outcome: "skipped_registered", removedSheetHocDtht: false };
      }
      if (
        record.autoKickStatus &&
        record.autoKickStatus !== "scheduled" &&
        record.autoKickStatus !== "failed"
      ) {
        return { outcome: "skipped_state", removedSheetHocDtht: false };
      }
    }
  }

  if (isInternalDomainEmail(studentEmail)) {
    if (kvReady) {
      await markTrialKickOutcome(groupEmail, studentEmail, {
        expectedToken: input.expectedToken,
        autoKickStatus: "skipped_internal",
      });
    }
    return { outcome: "skipped_internal", removedSheetHocDtht: false };
  }

  const directory = getDirectory();

  // Không bao giờ tự động kick OWNER hoặc MANAGER của nhóm học thử.
  try {
    const memberRes = await directory.members.get({
      groupKey: groupEmail,
      memberKey: studentEmail,
    });
    const role = (memberRes.data.role ?? "MEMBER").toUpperCase();
    if (role === "OWNER" || role === "MANAGER") {
      if (kvReady) {
        await markTrialKickOutcome(groupEmail, studentEmail, {
          expectedToken: input.expectedToken,
          autoKickStatus: "skipped_privileged",
        });
      }
      return { outcome: "skipped_privileged", removedSheetHocDtht: false };
    }
  } catch (error) {
    if (getStatusCode(error) !== 404) {
      if (kvReady) {
        await markTrialKickOutcome(groupEmail, studentEmail, {
          expectedToken: input.expectedToken,
          autoKickStatus: "failed",
          autoKickError: error instanceof Error ? error.message : String(error),
          keepInDueQueue: true,
        });
      }
      throw error;
    }
  }

  try {
    await deleteMemberIgnoringMissing(directory, groupEmail, studentEmail);

    const hasPaid = await hasPaidGroupMembership(directory, studentEmail);
    let removedSheetHocDtht = false;
    if (!hasPaid && groupEmail !== SHEET_HOC_DTHT_GROUP_EMAIL) {
      removedSheetHocDtht = await deleteMemberIgnoringMissing(
        directory,
        SHEET_HOC_DTHT_GROUP_EMAIL,
        studentEmail,
      );
    }

    if (kvReady) {
      await markTrialKickOutcome(groupEmail, studentEmail, {
        expectedToken: input.expectedToken,
        autoKickStatus: "kicked",
        removedSheetHocDtht,
      });
    }

    await recordSystemActivity({
      type: "remove_member",
      groupEmail,
      studentGmail: studentEmail,
      status: "done",
      actorEmail: input.actorEmail,
      actorName: input.actorName ?? (input.force ? "Admin (Kick ngay)" : "Tự động (24h)"),
      detail: removedSheetHocDtht
        ? "Hết 24h học thử: đã kick khỏi nhóm học thử và gỡ sheet-hoc-dtht"
        : "Hết 24h học thử: đã kick khỏi nhóm học thử (giữ sheet-hoc-dtht vì còn nhóm trả phí)",
    });

    return { outcome: "kicked", removedSheetHocDtht };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (kvReady) {
      await markTrialKickOutcome(groupEmail, studentEmail, {
        expectedToken: input.expectedToken,
        autoKickStatus: "failed",
        autoKickError: message,
        keepInDueQueue: true,
      });
    }
    await recordSystemActivity({
      type: "remove_member",
      groupEmail,
      studentGmail: studentEmail,
      status: "failed",
      error: message,
      actorEmail: input.actorEmail,
      actorName: input.actorName ?? (input.force ? "Admin (Kick ngay)" : "Tự động (24h)"),
      detail: "Lỗi tự động kick học thử sau 24h",
    });
    throw error;
  }
}

/** Quét bù các học viên học thử đã quá hạn 24h trong Redis ZSET. */
export async function sweepDueTrials(): Promise<{
  checked: number;
  kicked: number;
  skipped: number;
  failed: number;
}> {
  if (!isTrialStoreConfigured()) {
    return { checked: 0, kicked: 0, skipped: 0, failed: 0 };
  }
  const due = await listDueTrialRecords(Date.now(), 25);
  let kicked = 0;
  let skipped = 0;
  let failed = 0;

  for (const record of due) {
    try {
      const res = await executeTrialKick({
        groupEmail: record.groupEmail,
        studentEmail: record.studentEmail,
        expectedToken: record.trialToken,
      });
      if (res.outcome === "kicked") kicked += 1;
      else skipped += 1;
    } catch {
      failed += 1;
    }
  }

  return { checked: due.length, kicked, skipped, failed };
}

/**
 * Đối chiếu bản ghi học thử trong Redis với thành viên thật trên Google Group.
 * - `onlyLegacy: true`: chạy tự động 1 lần cho các bản ghi cũ chưa có `autoKickStatus`
 *   (những người đã bị kick trước khi bật hẹn giờ 24h sẽ được chuyển sang `kicked`).
 * - `onlyLegacy: false`: đồng bộ lại toàn bộ bản ghi đang `scheduled` hoặc cũ.
 */
export async function reconcileTrialsWithGroups(opts?: {
  onlyLegacy?: boolean;
}): Promise<{ checked: number; markedKicked: number; keptActive: number }> {
  if (!isTrialStoreConfigured()) {
    return { checked: 0, markedKicked: 0, keptActive: 0 };
  }
  const onlyLegacy = opts?.onlyLegacy ?? false;
  const all = await listTrialRecords();
  const candidates = all.filter((record) =>
    onlyLegacy
      ? !record.autoKickStatus
      : !record.autoKickStatus || record.autoKickStatus === "scheduled",
  );
  if (!candidates.length) {
    return { checked: 0, markedKicked: 0, keptActive: 0 };
  }

  const directory = getDirectory();
  const uniqueGroups = Array.from(
    new Set(candidates.map((r) => r.groupEmail.trim().toLowerCase()).filter(Boolean)),
  );
  const groupMembersMap = new Map<string, Set<string>>();

  for (const groupEmail of uniqueGroups) {
    const memberSet = new Set<string>();
    let pageToken: string | undefined;
    try {
      do {
        const res = await directory.members.list({
          groupKey: groupEmail,
          maxResults: 200,
          pageToken,
        });
        for (const m of res.data.members ?? []) {
          const email = (m.email ?? "").trim().toLowerCase();
          if (email) memberSet.add(email);
        }
        pageToken = res.data.nextPageToken ?? undefined;
      } while (pageToken);
      groupMembersMap.set(groupEmail, memberSet);
    } catch (error) {
      if (getStatusCode(error) === 404) {
        groupMembersMap.set(groupEmail, memberSet);
      } else {
        throw error;
      }
    }
  }

  let markedKicked = 0;
  let keptActive = 0;

  for (const record of candidates) {
    const groupEmail = record.groupEmail.trim().toLowerCase();
    const studentEmail = record.studentEmail.trim().toLowerCase();

    if (record.status === "da_dang_ky") {
      await markTrialKickOutcome(groupEmail, studentEmail, {
        autoKickStatus: "skipped_registered",
      });
      continue;
    }

    if (isInternalDomainEmail(studentEmail)) {
      await markTrialKickOutcome(groupEmail, studentEmail, {
        autoKickStatus: "skipped_internal",
      });
      continue;
    }

    const members = groupMembersMap.get(groupEmail);
    const stillInGroup = members ? members.has(studentEmail) : true;

    if (!stillInGroup) {
      const addedMs = Date.parse(record.timestamp);
      const fallbackKickAt = Number.isFinite(addedMs)
        ? new Date(addedMs + TRIAL_DURATION_MS).toISOString()
        : new Date().toISOString();
      await markTrialKickOutcome(groupEmail, studentEmail, {
        autoKickStatus: "kicked",
        autoKickAt: record.expiresAt ?? fallbackKickAt,
        status: record.status === "dang_thu" ? "khong_dang_ky" : record.status,
      });
      markedKicked += 1;
    } else if (!record.autoKickStatus) {
      // Bản ghi cũ vẫn còn trong nhóm: nếu đã quá 24h thì kick luôn, còn hạn thì đánh dấu scheduled.
      const addedMs = Date.parse(record.timestamp);
      const isOverdue = Number.isFinite(addedMs) && Date.now() - addedMs >= TRIAL_DURATION_MS;
      if (isOverdue) {
        await executeTrialKick({
          groupEmail,
          studentEmail,
          force: true,
          actorName: "Đồng bộ dữ liệu cũ (24h)",
        }).catch(() => {});
        markedKicked += 1;
      } else {
        await markTrialKickOutcome(groupEmail, studentEmail, {
          autoKickStatus: "scheduled",
          keepInDueQueue: true,
        });
        keptActive += 1;
      }
    } else {
      keptActive += 1;
    }
  }

  return { checked: candidates.length, markedKicked, keptActive };
}
