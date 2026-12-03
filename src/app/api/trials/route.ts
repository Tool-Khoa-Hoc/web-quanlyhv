import { NextResponse } from "next/server";

import {
  describeApiError,
  ensureGroupMember,
  ensureSheetHocDthtMember,
  getCtvTrialGroupKeys,
  getDirectory,
} from "@/lib/google-admin";
import {
  rejectCrossSiteMutation,
  requireAdmin,
  requireGroupAccess,
  requireSession,
} from "@/lib/api-guard";
import { recordCtvActivity } from "@/lib/activity-store";
import {
  checkRateLimit,
  isJsonBodyTooLarge,
  isValidEmail,
  isValidGroupKey,
  normalizeEmail,
  rateLimitKey,
} from "@/lib/validation";
import { KvStoreError } from "@/lib/kv";
import {
  executeTrialKick,
  isInternalDomainEmail,
  reconcileTrialsWithGroups,
  sweepDueTrials,
} from "@/lib/trial-kick";
import {
  cancelTrialWorkflowRun,
  scheduleTrialAutoKick,
} from "@/lib/trial-scheduler";
import {
  TrialStoreError,
  cancelTrialAutoKick,
  extendTrialRecord,
  isTrialStoreConfigured,
  listTrialRecords,
  updateTrialStatus,
  upsertTrialRecord,
} from "@/lib/trial-store";
import type { ApiMember, ApiGroupRole } from "@/lib/admin-types";

export const dynamic = "force-dynamic";

const VALID_STATUS = ["dang_thu", "da_dang_ky", "khong_dang_ky"];
const VALID_ACTIONS = [
  "kick_now",
  "cancel_kick",
  "extend_24h",
  "sweep_due",
  "sync_groups",
] as const;
type TrialManageAction = (typeof VALID_ACTIONS)[number];

function handleError(error: unknown) {
  if (error instanceof TrialStoreError || error instanceof KvStoreError) {
    return NextResponse.json({ error: error.message }, { status: 503 });
  }
  const { status, message } = describeApiError(error);
  return NextResponse.json({ error: message }, { status });
}

// GET /api/trials → danh sách record học thử (đồng bộ chung).
// Tự động quét bù các bản ghi quá hạn 24h trước khi trả về.
export async function GET() {
  const session = await requireSession();
  if (session instanceof NextResponse) return session;
  if (!isTrialStoreConfigured()) return NextResponse.json({ records: [] });
  try {
    await reconcileTrialsWithGroups({ onlyLegacy: true }).catch((err) => {
      console.error("[trials:get-reconcile]", err);
    });
    await sweepDueTrials().catch((err) => {
      console.error("[trials:get-sweep]", err);
    });
    const records = await listTrialRecords();
    if (session.role === "admin") {
      return NextResponse.json({ records });
    }
    const trials = new Set(getCtvTrialGroupKeys());
    if (!trials.size) return NextResponse.json({ records: [] });
    const filtered = records.filter(
      (record) => trials.has(record.groupEmail.trim().toLowerCase()),
    );
    return NextResponse.json({ records: filtered });
  } catch (error) {
    return handleError(error);
  }
}

// POST /api/trials  body { groupKey, email, name?, trialCourse?, ctvEmail?, ctvName? }
//  → thêm thành viên vào Google Group học thử + sheet-hoc-dtht + lưu record + hẹn workflow kick sau 24 giờ.
export async function POST(request: Request) {
  const body = (await request.json().catch(() => ({}))) as {
    groupKey?: string;
    email?: string;
    name?: string;
    trialCourse?: string;
    ctvEmail?: string;
    ctvName?: string;
  };
  if (isJsonBodyTooLarge(body, 16_000)) {
    return NextResponse.json({ error: "Payload quá lớn." }, { status: 413 });
  }
  const groupKey = body.groupKey?.trim() ?? "";
  const email = body.email ? normalizeEmail(body.email) : "";
  if (!groupKey || !isValidGroupKey(groupKey)) {
    return NextResponse.json({ error: "groupKey không hợp lệ." }, { status: 400 });
  }
  if (!email || !isValidEmail(email)) {
    return NextResponse.json({ error: "Email học viên không hợp lệ." }, { status: 400 });
  }

  const session = await requireGroupAccess(groupKey);
  if (session instanceof NextResponse) return session;
  const crossSite = rejectCrossSiteMutation(request);
  if (crossSite) return crossSite;
  const rl = checkRateLimit(rateLimitKey(request, "trials:add", session.email), 20, 60_000);
  if (!rl.ok) {
    return NextResponse.json({ error: "Thao tác quá nhanh, thử lại sau." }, { status: 429 });
  }

  const isInternal = isInternalDomainEmail(email);
  if (isInternal && session.role !== "admin") {
    return NextResponse.json(
      { error: "Không thể thêm tài khoản nội bộ domain vào luồng học thử." },
      { status: 403 },
    );
  }

  const rawCtvEmail = body.ctvEmail ? normalizeEmail(body.ctvEmail) : "";
  const requestedCtvEmail = rawCtvEmail && isValidEmail(rawCtvEmail) ? rawCtvEmail : "";
  const requestedCtvName = body.ctvName?.trim().slice(0, 120) ?? "";
  const attributedEmail =
    session.role === "admin" && (requestedCtvEmail || requestedCtvName)
      ? requestedCtvEmail || session.email
      : session.email;
  const attributedName =
    session.role === "admin" && requestedCtvName
      ? requestedCtvName
      : attributedEmail === session.email
        ? session.name
        : attributedEmail.split("@")[0];

  try {
    const directory = getDirectory();
    let member: ApiMember = {
      id: "",
      email,
      role: "MEMBER" as ApiGroupRole,
      status: "",
      type: "",
    };
    try {
      const res = await ensureGroupMember(directory, groupKey, email, "MEMBER");
      if (!isInternal) {
        await ensureSheetHocDthtMember(directory, email, groupKey, { sourceAuthorized: true });
      }
      member = {
        id: res.id ?? "",
        email: res.email ?? email,
        role: (res.role as ApiGroupRole) ?? "MEMBER",
        status: res.status ?? "",
        type: res.type ?? "",
      };
    } catch (insertError) {
      const code = (insertError as { code?: number }).code;
      if (code !== 409) throw insertError;
    }

    if (isInternal) {
      return NextResponse.json({ member, record: null, skippedAutoKick: true }, { status: 201 });
    }

    const { record, previousWorkflowRunId } = await upsertTrialRecord({
      timestamp: new Date().toISOString(),
      groupEmail: groupKey.slice(0, 254),
      studentEmail: email,
      studentName: (body.name?.trim() ?? "").slice(0, 120),
      trialCourse: (body.trialCourse?.trim() ?? "").slice(0, 200),
      ctvEmail: attributedEmail.slice(0, 254),
      ctvName: attributedName.slice(0, 120),
    });

    const runId = await scheduleTrialAutoKick(record, previousWorkflowRunId);
    if (runId) {
      record.workflowRunId = runId;
    }

    await recordCtvActivity(session, {
      type: "add_member",
      groupEmail: groupKey,
      studentGmail: email,
      status: "done",
      detail: body.trialCourse?.trim()
        ? `Thêm học thử 24h: ${body.trialCourse.trim()}`
        : "Thêm thành viên học thử (tự kick sau 24h)",
    });

    return NextResponse.json({ member, record }, { status: 201 });
  } catch (error) {
    const { message } = describeApiError(error);
    await recordCtvActivity(session, {
      type: "add_member",
      groupEmail: groupKey,
      studentGmail: email,
      status: "failed",
      error: message,
      detail: body.trialCourse?.trim()
        ? `Thêm học thử: ${body.trialCourse.trim()}`
        : "Thêm thành viên học thử",
    });
    return handleError(error);
  }
}

// PATCH /api/trials
//  - { groupKey, email, status } → đổi trạng thái học thử (nếu "da_dang_ky" sẽ tự hủy kick 24h).
//  - { action: "kick_now" | "cancel_kick" | "extend_24h" | "sweep_due", groupKey?, email? } (Admin only).
export async function PATCH(request: Request) {
  const body = (await request.json().catch(() => ({}))) as {
    action?: string;
    groupKey?: string;
    email?: string;
    status?: string;
  };
  if (isJsonBodyTooLarge(body, 8_000)) {
    return NextResponse.json({ error: "Payload quá lớn." }, { status: 413 });
  }

  const action = body.action?.trim() as TrialManageAction | undefined;
  if (action) {
    if (!VALID_ACTIONS.includes(action)) {
      return NextResponse.json({ error: "Thao tác không hợp lệ." }, { status: 400 });
    }
    const session = await requireAdmin();
    if (session instanceof NextResponse) return session;
    const crossSite = rejectCrossSiteMutation(request);
    if (crossSite) return crossSite;
    const rl = checkRateLimit(rateLimitKey(request, `trials:${action}`, session.email), 30, 60_000);
    if (!rl.ok) {
      return NextResponse.json({ error: "Thao tác quá nhanh, thử lại sau." }, { status: 429 });
    }

    if (action === "sweep_due") {
      try {
        const sweep = await sweepDueTrials();
        return NextResponse.json({ ok: true, sweep });
      } catch (error) {
        return handleError(error);
      }
    }

    if (action === "sync_groups") {
      try {
        const sync = await reconcileTrialsWithGroups({ onlyLegacy: false });
        return NextResponse.json({ ok: true, sync });
      } catch (error) {
        return handleError(error);
      }
    }

    const groupKey = body.groupKey?.trim() ?? "";
    const email = body.email ? normalizeEmail(body.email) : "";
    if (!isValidGroupKey(groupKey) || !isValidEmail(email)) {
      return NextResponse.json({ error: "groupKey hoặc email không hợp lệ." }, { status: 400 });
    }

    try {
      if (action === "kick_now") {
        const { cancelledWorkflowRunId } = await cancelTrialAutoKick(groupKey, email, "cancelled");
        await cancelTrialWorkflowRun(cancelledWorkflowRunId);
        const result = await executeTrialKick({
          groupEmail: groupKey,
          studentEmail: email,
          force: true,
          actorEmail: session.email,
          actorName: session.name,
        });
        return NextResponse.json({ ok: true, result });
      }

      if (action === "cancel_kick") {
        const { record, cancelledWorkflowRunId } = await cancelTrialAutoKick(
          groupKey,
          email,
          "cancelled",
        );
        if (!record) {
          return NextResponse.json({ error: "Không tìm thấy record học thử." }, { status: 404 });
        }
        await cancelTrialWorkflowRun(cancelledWorkflowRunId);
        return NextResponse.json({ ok: true, record });
      }

      if (action === "extend_24h") {
        const extended = await extendTrialRecord(groupKey, email);
        if (!extended) {
          return NextResponse.json({ error: "Không tìm thấy record học thử." }, { status: 404 });
        }
        const directory = getDirectory();
        await ensureGroupMember(directory, groupKey, email, "MEMBER");
        if (!isInternalDomainEmail(email)) {
          await ensureSheetHocDthtMember(directory, email, groupKey, { sourceAuthorized: true });
        }
        const runId = await scheduleTrialAutoKick(
          extended.record,
          extended.previousWorkflowRunId,
        );
        if (runId) extended.record.workflowRunId = runId;
        return NextResponse.json({ ok: true, record: extended.record });
      }
    } catch (error) {
      return handleError(error);
    }
  }

  const groupKey = body.groupKey?.trim() ?? "";
  const email = body.email ? normalizeEmail(body.email) : "";
  const status = body.status?.trim() ?? "";
  if (!isValidGroupKey(groupKey) || !isValidEmail(email) || !status) {
    return NextResponse.json({ error: "groupKey, email hoặc status không hợp lệ." }, { status: 400 });
  }
  if (!VALID_STATUS.includes(status)) {
    return NextResponse.json({ error: "Trạng thái không hợp lệ." }, { status: 400 });
  }

  const session = await requireGroupAccess(groupKey);
  if (session instanceof NextResponse) return session;
  const crossSite = rejectCrossSiteMutation(request);
  if (crossSite) return crossSite;
  const rl = checkRateLimit(rateLimitKey(request, "trials:status", session.email), 30, 60_000);
  if (!rl.ok) {
    return NextResponse.json({ error: "Thao tác quá nhanh, thử lại sau." }, { status: 429 });
  }

  try {
    const result = await updateTrialStatus(groupKey, email, status);
    if (!result.updated) {
      await recordCtvActivity(session, {
        type: "update_trial_status",
        groupEmail: groupKey,
        studentGmail: email,
        status: "failed",
        error: "Không tìm thấy record học thử.",
        detail: `Chuyển trạng thái thành ${status}`,
      });
      return NextResponse.json({ error: "Không tìm thấy record học thử." }, { status: 404 });
    }
    if (result.cancelledWorkflowRunId) {
      await cancelTrialWorkflowRun(result.cancelledWorkflowRunId);
    }
    await recordCtvActivity(session, {
      type: "update_trial_status",
      groupEmail: groupKey,
      studentGmail: email,
      status: "done",
      detail:
        status === "da_dang_ky"
          ? "Chuyển trạng thái thành Đã đăng ký (tự hủy hẹn kick 24h)"
          : `Chuyển trạng thái thành ${status}`,
    });
    return NextResponse.json({ ok: true });
  } catch (error) {
    const { message } = describeApiError(error);
    await recordCtvActivity(session, {
      type: "update_trial_status",
      groupEmail: groupKey,
      studentGmail: email,
      status: "failed",
      error: message,
      detail: `Chuyển trạng thái thành ${status}`,
    });
    return handleError(error);
  }
}
