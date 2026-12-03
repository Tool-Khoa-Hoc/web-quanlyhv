import "server-only";

import { randomUUID } from "node:crypto";

import { getRedis, isKvConfigured } from "./kv";
import type { TrialAutoKickStatus, TrialRecord } from "./admin-types";

export type { TrialAutoKickStatus, TrialRecord } from "./admin-types";

// ===== Kho chung cho dữ liệu "Khóa học thử" — Vercel KV / Upstash Redis =====
// Lưu mỗi record vào 1 Redis hash field; field = "<groupEmail>|<studentEmail>".
// Đồng thời duy trì sorted set `trials:due` (score = expiresAtMs) để quét bù quá hạn.

export class TrialStoreError extends Error {}

export const TRIAL_DURATION_MS = 24 * 60 * 60 * 1000; // Đúng 1 ngày (24 giờ)

const HASH_KEY = "trials";
const DUE_ZSET_KEY = "trials:due";

export function isTrialStoreConfigured(): boolean {
  return isKvConfigured();
}

export function fieldFor(groupEmail: string, studentEmail: string): string {
  return `${groupEmail.trim().toLowerCase()}|${studentEmail.trim().toLowerCase()}`;
}

export function parseTrialField(field: string): { groupEmail: string; studentEmail: string } | null {
  const idx = field.indexOf("|");
  if (idx <= 0 || idx >= field.length - 1) return null;
  return {
    groupEmail: field.slice(0, idx),
    studentEmail: field.slice(idx + 1),
  };
}

function parseRecord(raw: string | null | undefined): TrialRecord | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as TrialRecord;
  } catch {
    return null;
  }
}

export async function getTrialRecord(
  groupEmail: string,
  studentEmail: string,
): Promise<TrialRecord | null> {
  const redis = getRedis();
  const field = fieldFor(groupEmail, studentEmail);
  return parseRecord(await redis.hget<string>(HASH_KEY, field));
}

/** Đọc toàn bộ record, mới nhất trước. */
export async function listTrialRecords(): Promise<TrialRecord[]> {
  const redis = getRedis();
  const all = await redis.hgetall<Record<string, string>>(HASH_KEY);
  if (!all) return [];
  const records: TrialRecord[] = [];
  for (const value of Object.values(all)) {
    const record = parseRecord(value);
    if (record?.studentEmail) records.push(record);
  }
  records.sort((a, b) => (b.timestamp ?? "").localeCompare(a.timestamp ?? ""));
  return records;
}

/**
 * Thêm/cập nhật record theo khóa (groupEmail + studentEmail), đặt hẹn giờ kick đúng 24 giờ.
 * Mỗi lần thêm mới hoặc thêm lại đều cấp trialToken mới để vô hiệu hóa workflow cũ.
 */
export async function upsertTrialRecord(input: {
  timestamp: string;
  groupEmail: string;
  studentEmail: string;
  studentName: string;
  trialCourse: string;
  ctvEmail: string;
  ctvName: string;
}): Promise<{ record: TrialRecord; previousWorkflowRunId?: string }> {
  const redis = getRedis();
  const field = fieldFor(input.groupEmail, input.studentEmail);
  const existing = parseRecord(await redis.hget<string>(HASH_KEY, field));
  const nowMs = Date.now();
  const expiresAtMs = nowMs + TRIAL_DURATION_MS;
  const trialToken = randomUUID();

  const record: TrialRecord = {
    timestamp: input.timestamp,
    groupEmail: input.groupEmail.trim().toLowerCase(),
    studentEmail: input.studentEmail.trim().toLowerCase(),
    studentName: input.studentName || existing?.studentName || "",
    trialCourse: input.trialCourse || existing?.trialCourse || "",
    ctvEmail: input.ctvEmail || existing?.ctvEmail || "",
    ctvName: input.ctvName || existing?.ctvName || "",
    status: "dang_thu",
    expiresAt: new Date(expiresAtMs).toISOString(),
    trialToken,
    workflowRunId: undefined,
    autoKickStatus: "scheduled",
    autoKickAt: undefined,
    autoKickError: undefined,
    removedSheetHocDtht: undefined,
  };
  await redis.hset(HASH_KEY, { [field]: JSON.stringify(record) });
  await redis.zadd(DUE_ZSET_KEY, { score: expiresAtMs, member: field });
  return { record, previousWorkflowRunId: existing?.workflowRunId };
}

/** Lưu workflowRunId gắn với trialToken hiện tại. */
export async function setTrialWorkflowRunId(
  groupEmail: string,
  studentEmail: string,
  trialToken: string,
  workflowRunId: string,
): Promise<boolean> {
  const redis = getRedis();
  const field = fieldFor(groupEmail, studentEmail);
  const record = parseRecord(await redis.hget<string>(HASH_KEY, field));
  if (!record || record.trialToken !== trialToken) return false;
  record.workflowRunId = workflowRunId;
  await redis.hset(HASH_KEY, { [field]: JSON.stringify(record) });
  return true;
}

/**
 * Cập nhật trạng thái học thử của 1 record.
 * Khi chuyển sang "da_dang_ky", tự động hủy hẹn giờ kick khỏi nhóm học thử.
 */
export async function updateTrialStatus(
  groupEmail: string,
  studentEmail: string,
  status: string,
): Promise<{ updated: boolean; cancelledWorkflowRunId?: string }> {
  const redis = getRedis();
  const field = fieldFor(groupEmail, studentEmail);
  const record = parseRecord(await redis.hget<string>(HASH_KEY, field));
  if (!record) return { updated: false };

  record.status = status;
  let cancelledWorkflowRunId: string | undefined;

  if (status === "da_dang_ky" && record.autoKickStatus === "scheduled") {
    cancelledWorkflowRunId = record.workflowRunId;
    record.autoKickStatus = "skipped_registered";
    record.autoKickAt = new Date().toISOString();
    record.autoKickError = undefined;
    await redis.zrem(DUE_ZSET_KEY, field);
  }

  await redis.hset(HASH_KEY, { [field]: JSON.stringify(record) });
  return { updated: true, cancelledWorkflowRunId };
}

/** Gia hạn thêm 24 giờ cho bản ghi học thử, cấp trialToken mới. */
export async function extendTrialRecord(
  groupEmail: string,
  studentEmail: string,
  extraMs = TRIAL_DURATION_MS,
): Promise<{ record: TrialRecord; previousWorkflowRunId?: string } | null> {
  const redis = getRedis();
  const field = fieldFor(groupEmail, studentEmail);
  const existing = parseRecord(await redis.hget<string>(HASH_KEY, field));
  if (!existing) return null;

  const nowMs = Date.now();
  const currentExpiryMs = existing.expiresAt ? Date.parse(existing.expiresAt) : NaN;
  const baseMs = Number.isFinite(currentExpiryMs) && currentExpiryMs > nowMs ? currentExpiryMs : nowMs;
  const nextExpiryMs = baseMs + extraMs;

  const record: TrialRecord = {
    ...existing,
    status: "dang_thu",
    expiresAt: new Date(nextExpiryMs).toISOString(),
    trialToken: randomUUID(),
    workflowRunId: undefined,
    autoKickStatus: "scheduled",
    autoKickAt: undefined,
    autoKickError: undefined,
    removedSheetHocDtht: undefined,
  };
  await redis.hset(HASH_KEY, { [field]: JSON.stringify(record) });
  await redis.zadd(DUE_ZSET_KEY, { score: nextExpiryMs, member: field });
  return { record, previousWorkflowRunId: existing.workflowRunId };
}

/** Hủy hẹn giờ kick (không đổi status hoặc khi bị xóa thủ công). */
export async function cancelTrialAutoKick(
  groupEmail: string,
  studentEmail: string,
  reason: "cancelled" | "skipped_registered" = "cancelled",
): Promise<{ record: TrialRecord | null; cancelledWorkflowRunId?: string }> {
  const redis = getRedis();
  const field = fieldFor(groupEmail, studentEmail);
  const record = parseRecord(await redis.hget<string>(HASH_KEY, field));
  if (!record) {
    await redis.zrem(DUE_ZSET_KEY, field);
    return { record: null };
  }
  const cancelledWorkflowRunId = record.workflowRunId;
  if (record.autoKickStatus === "scheduled" || !record.autoKickStatus) {
    record.autoKickStatus = reason;
    record.autoKickAt = new Date().toISOString();
    record.autoKickError = undefined;
    await redis.hset(HASH_KEY, { [field]: JSON.stringify(record) });
  }
  await redis.zrem(DUE_ZSET_KEY, field);
  return { record, cancelledWorkflowRunId };
}

/** Ghi kết quả thực thi auto-kick. Không ghi đè nếu trialToken đã bị thay thế bởi lượt mới. */
export async function markTrialKickOutcome(
  groupEmail: string,
  studentEmail: string,
  patch: {
    expectedToken?: string;
    autoKickStatus: TrialAutoKickStatus;
    autoKickError?: string;
    autoKickAt?: string;
    status?: string;
    removedSheetHocDtht?: boolean;
    keepInDueQueue?: boolean;
  },
): Promise<boolean> {
  const redis = getRedis();
  const field = fieldFor(groupEmail, studentEmail);
  const record = parseRecord(await redis.hget<string>(HASH_KEY, field));
  if (!record) {
    await redis.zrem(DUE_ZSET_KEY, field);
    return false;
  }
  if (patch.expectedToken && record.trialToken && record.trialToken !== patch.expectedToken) {
    return false;
  }
  record.autoKickStatus = patch.autoKickStatus;
  record.autoKickAt = patch.autoKickAt ?? new Date().toISOString();
  record.autoKickError = patch.autoKickError;
  if (patch.status) {
    record.status = patch.status;
  }
  if (typeof patch.removedSheetHocDtht === "boolean") {
    record.removedSheetHocDtht = patch.removedSheetHocDtht;
  }
  await redis.hset(HASH_KEY, { [field]: JSON.stringify(record) });
  if (!patch.keepInDueQueue) {
    await redis.zrem(DUE_ZSET_KEY, field);
  }
  return true;
}

/** Lấy các bản ghi học thử đã đến hạn kick (score <= nowMs) từ ZSET dự phòng. */
export async function listDueTrialRecords(nowMs = Date.now(), limit = 25): Promise<TrialRecord[]> {
  const redis = getRedis();
  const fields = await redis.zrange<string[]>(DUE_ZSET_KEY, 0, nowMs, { byScore: true });
  if (!fields?.length) return [];

  const due: TrialRecord[] = [];
  for (const field of fields.slice(0, limit)) {
    const parsedField = parseTrialField(field);
    if (!parsedField) {
      await redis.zrem(DUE_ZSET_KEY, field);
      continue;
    }
    const record = parseRecord(await redis.hget<string>(HASH_KEY, field));
    if (!record || record.autoKickStatus !== "scheduled" || record.status === "da_dang_ky") {
      await redis.zrem(DUE_ZSET_KEY, field);
      continue;
    }
    due.push(record);
  }
  return due;
}
