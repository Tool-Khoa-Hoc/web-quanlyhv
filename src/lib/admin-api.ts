import type {
  ApiAdminStatus,
  ApiGroup,
  ApiGroupRole,
  ApiLockStudentResult,
  ApiMember,
  DomainMember,
  TrialRecord,
  TrialStatus,
} from "./admin-types";
import type {
  Ctv,
  CourseGroup,
  Enrollment,
  Expense,
  GroupJob,
  GroupRole,
  Settings,
  Student,
} from "./types";
import { getErrorMessage } from "./error-message";

// ===== Client gọi tới backend /api/admin/* =====

async function jsonOrThrow<T>(res: Response): Promise<T> {
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const message = getErrorMessage(data, `Lỗi ${res.status}`);
    throw new Error(message);
  }
  return data as T;
}

export async function fetchGroups(): Promise<ApiGroup[]> {
  const res = await fetch("/api/admin/groups", { cache: "no-store" });
  const data = await jsonOrThrow<{ groups: ApiGroup[] }>(res);
  return data.groups;
}

/** Tạo Google Group thật qua Admin SDK (chỉ admin). Trả về nhóm vừa tạo. */
export async function apiCreateGroup(
  email: string,
  name?: string,
  description?: string,
): Promise<ApiGroup> {
  const res = await fetch("/api/admin/groups", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, name, description }),
  });
  const data = await jsonOrThrow<{ group: ApiGroup }>(res);
  return data.group;
}

export async function fetchAdminStatus(): Promise<ApiAdminStatus> {
  const res = await fetch("/api/admin/status", { cache: "no-store" });
  return jsonOrThrow<ApiAdminStatus>(res);
}

/** Thành viên nội bộ (thuộc domain) trong nhóm học thử — dùng cho dropdown chọn CTV. */
export async function fetchDomainMembers(): Promise<DomainMember[]> {
  const res = await fetch("/api/admin/domain-members", { cache: "no-store" });
  const data = await jsonOrThrow<{ members: DomainMember[] }>(res);
  return data.members;
}

export async function fetchMembers(groupEmail: string): Promise<ApiMember[]> {
  const res = await fetch(`/api/admin/groups/${encodeURIComponent(groupEmail)}/members`, {
    cache: "no-store",
  });
  const data = await jsonOrThrow<{ members: ApiMember[] }>(res);
  return data.members;
}

export async function apiAddMember(
  groupEmail: string,
  email: string,
  role: GroupRole,
): Promise<ApiMember> {
  const res = await fetch(`/api/admin/groups/${encodeURIComponent(groupEmail)}/members`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, role: roleToApi(role) }),
  });
  const data = await jsonOrThrow<{ member: ApiMember }>(res);
  return data.member;
}

export async function apiRemoveMember(
  groupEmail: string,
  memberEmail: string,
): Promise<{ missing: boolean }> {
  const normalizedGroupEmail = groupEmail.trim();
  const normalizedMemberEmail = memberEmail.trim().toLowerCase();
  if (!normalizedGroupEmail || !normalizedMemberEmail) {
    throw new Error("Thiếu Google Group hoặc email thành viên cần xóa.");
  }

  const res = await fetch(
    `/api/admin/groups/${encodeURIComponent(normalizedGroupEmail)}/members/${encodeURIComponent(normalizedMemberEmail)}`,
    {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ memberKey: normalizedMemberEmail }),
    },
  );
  const data = await jsonOrThrow<{ ok: boolean; missing?: boolean }>(res);
  return { missing: Boolean(data.missing) };
}

export async function apiUpdateRole(
  groupEmail: string,
  memberEmail: string,
  role: GroupRole,
): Promise<ApiMember> {
  const normalizedGroupEmail = groupEmail.trim();
  const normalizedMemberEmail = memberEmail.trim().toLowerCase();
  if (!normalizedGroupEmail || !normalizedMemberEmail) {
    throw new Error("Thiếu Google Group hoặc email thành viên cần đổi vai trò.");
  }

  const res = await fetch(
    `/api/admin/groups/${encodeURIComponent(normalizedGroupEmail)}/members/${encodeURIComponent(normalizedMemberEmail)}`,
    {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ role: roleToApi(role), memberKey: normalizedMemberEmail }),
    },
  );
  const data = await jsonOrThrow<{ member: ApiMember }>(res);
  return data.member;
}

/** Thu hồi quyền truy cập của học viên khỏi mọi Google Group có local-part bắt đầu bằng `sv-`. */
export async function apiLockStudentAccess(studentEmail: string): Promise<ApiLockStudentResult> {
  const res = await fetch(
    `/api/admin/students/${encodeURIComponent(studentEmail)}/lock`,
    { method: "POST" },
  );
  return jsonOrThrow<ApiLockStudentResult>(res);
}

// ===== Kho học thử dùng chung (Google Sheet qua /api/trials) =====

export async function fetchTrialRecords(): Promise<TrialRecord[]> {
  const res = await fetch("/api/trials", { cache: "no-store" });
  const data = await jsonOrThrow<{ records: TrialRecord[] }>(res);
  return data.records;
}

/**
 * Thêm học viên vào nhóm học thử + ghi khóa học thử lên kho chung.
 * Mặc định gắn email CTV đang đăng nhập; admin có thể chỉ định `ctvEmail`
 * để gắn cho một CTV (tài khoản domain) khác.
 */
export async function apiAddTrial(
  groupEmail: string,
  email: string,
  name: string,
  trialCourse: string,
  ctvEmail?: string,
  ctvName?: string,
): Promise<{ member: ApiMember; record: TrialRecord | null }> {
  const res = await fetch("/api/trials", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ groupKey: groupEmail, email, name, trialCourse, ctvEmail, ctvName }),
  });
  return jsonOrThrow<{ member: ApiMember; record: TrialRecord | null }>(res);
}

export async function apiUpdateTrialStatus(
  groupEmail: string,
  email: string,
  status: TrialStatus,
): Promise<void> {
  const res = await fetch("/api/trials", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ groupKey: groupEmail, email, status }),
  });
  await jsonOrThrow<{ ok: boolean }>(res);
}

export type TrialManageAction =
  | "kick_now"
  | "cancel_kick"
  | "extend_24h"
  | "sweep_due"
  | "sync_groups";

export async function apiManageTrial(
  action: TrialManageAction,
  groupEmail?: string,
  email?: string,
): Promise<{
  ok: boolean;
  record?: TrialRecord;
  sweep?: { checked: number; kicked: number; skipped: number; failed: number };
  sync?: { checked: number; markedKicked: number; keptActive: number };
}> {
  const res = await fetch("/api/trials", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action, groupKey: groupEmail, email }),
  });
  return jsonOrThrow<{
    ok: boolean;
    record?: TrialRecord;
    sweep?: { checked: number; kicked: number; skipped: number; failed: number };
    sync?: { checked: number; markedKicked: number; keptActive: number };
  }>(res);
}

// ===== Sổ cái nghiệp vụ dùng chung (CTV / học viên / giao dịch) qua /api/ledger =====

export interface LedgerPayload {
  ctvs: Ctv[];
  students: Student[];
  enrollments: Enrollment[];
  expenses: Expense[];
  jobs: GroupJob[];
  settings: Settings;
}

export interface LedgerData extends LedgerPayload {
  rev: number;
  updatedAt: string;
}

/** Đọc sổ cái từ server. null = chưa cấu hình KV hoặc chưa từng ghi (client dùng localStorage). */
export async function fetchLedger(): Promise<LedgerData | null> {
  const res = await fetch("/api/ledger", { cache: "no-store" });
  const data = await jsonOrThrow<{ ledger: LedgerData | null }>(res);
  return data.ledger;
}

export interface LedgerWriteResult {
  ok: boolean;
  ledger: LedgerData;
}

/**
 * Ghi sổ cái với kiểm tra đụng độ theo rev.
 * - 200 → { ok: true, ledger }.
 * - 409 → { ok: false, ledger } (server mới hơn; client cần hợp nhất rồi ghi lại).
 */
export async function saveLedger(
  payload: LedgerPayload,
  baseRev: number,
): Promise<LedgerWriteResult> {
  const res = await fetch("/api/ledger", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ payload, baseRev }),
  });
  if (res.status === 409) {
    const data = await res.json().catch(() => ({}));
    return { ok: false, ledger: (data as { ledger: LedgerData }).ledger };
  }
  return jsonOrThrow<LedgerWriteResult>(res);
}

/** Nhật ký thao tác CTV được ghi ở server để admin theo dõi trong màn Jobs. */
export async function fetchCtvActivityJobs(): Promise<GroupJob[]> {
  const res = await fetch("/api/jobs", { cache: "no-store" });
  const data = await jsonOrThrow<{ jobs: GroupJob[] }>(res);
  return data.jobs;
}

// ===== Mapping giữa DTO của Admin SDK và model của app =====

export function roleToApi(role: GroupRole): ApiGroupRole {
  return role.toUpperCase() as ApiGroupRole;
}

export function roleFromApi(role: ApiGroupRole): GroupRole {
  return role.toLowerCase() as GroupRole;
}

/** Suy ra môn / giáo viên / loại từ tên nhóm "[2K9] Toán - Thầy A" giống seed cũ. */
export function apiGroupToCourseGroup(group: ApiGroup): CourseGroup {
  const name = group.name || group.email;
  const base = name.replace(/^\[2K9\]\s*/, "").trim();
  const dashIndex = base.indexOf(" - ");
  const subject = dashIndex >= 0 ? base.slice(0, dashIndex).trim() : base;
  const teacher = dashIndex >= 0 ? base.slice(dashIndex + 3).trim() : "Full Giáo Viên";
  const lower = group.isTrial ? `học thử ${name.toLowerCase()}` : name.toLowerCase();
  const kind: CourseGroup["kind"] = lower.includes("học thử")
    ? "trial"
    : lower.includes("combo")
      ? "combo"
      : "paid";
  return {
    id: `grp-${group.email}`,
    name,
    groupEmail: group.email,
    subject,
    teacher,
    kind,
    priceHint: 0,
    directMembersCount: group.directMembersCount,
  };
}
