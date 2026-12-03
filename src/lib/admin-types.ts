// Kiểu dữ liệu DTO dùng chung giữa API routes (server) và client.
// KHÔNG import gì từ googleapis ở đây để file an toàn cho cả hai phía.

export type ApiGroupRole = "OWNER" | "MANAGER" | "MEMBER";

// Vai trò + phiên đăng nhập dùng chung cho client (không phụ thuộc server-only).
export type AppRole = "admin" | "ctv";

export interface ClientSession {
  email: string;
  name: string;
  role: AppRole;
}

export interface ApiGroup {
  id: string;
  email: string;
  name: string;
  description: string;
  directMembersCount: number;
  isTrial?: boolean;
}

export interface ApiMember {
  id: string;
  email: string;
  role: ApiGroupRole;
  status: string;
  type: string;
}

export interface ApiLockedGroup {
  email: string;
  name: string;
}

export interface ApiLockStudentResult {
  studentEmail: string;
  matchedGroups: ApiLockedGroup[];
  removedGroups: ApiLockedGroup[];
  skippedGroups: ApiLockedGroup[];
  failedGroups: Array<ApiLockedGroup & { error: string }>;
}

export type ApiAdminCredentialSource =
  | "GOOGLE_ADMIN_SA_KEY"
  | "GOOGLE_ADMIN_SA_KEY_BASE64"
  | "GOOGLE_ADMIN_SA_KEY_FILE";

export interface ApiAdminStatus {
  ok: true;
  domain: string;
  impersonateEmail: string;
  serviceAccountEmail: string;
  credentialSource: ApiAdminCredentialSource;
  sampleGroups: number;
  checkedAt: string;
}

// Thành viên nội bộ thuộc domain Workspace (dùng cho dropdown chọn CTV).
export interface DomainMember {
  email: string;
  name?: string;
}

// Trạng thái học thử (khớp TrialResult ở types.ts).
export type TrialStatus = "dang_thu" | "da_dang_ky" | "khong_dang_ky";

// Trạng thái hẹn giờ tự động kick sau 24 giờ (1 ngày).
export type TrialAutoKickStatus =
  | "scheduled"
  | "kicked"
  | "cancelled"
  | "skipped_registered"
  | "skipped_internal"
  | "skipped_privileged"
  | "failed";

// 1 dòng học thử đồng bộ (lưu trên Upstash Redis / Vercel KV).
export interface TrialRecord {
  timestamp: string;
  groupEmail: string;
  studentEmail: string;
  studentName: string;
  trialCourse: string;
  ctvEmail: string;
  ctvName: string;
  status: string;
  expiresAt?: string;
  trialToken?: string;
  workflowRunId?: string;
  autoKickStatus?: TrialAutoKickStatus;
  autoKickAt?: string;
  autoKickError?: string;
  removedSheetHocDtht?: boolean;
}
