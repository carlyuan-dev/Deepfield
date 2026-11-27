import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRepositories, migrate, openDatabase } from "./testing/repositories.js";
import { describe, expect, it } from "vitest";
import { TOOL_FAILURE_MESSAGES } from "@deepfield/tool-platform";
import { TOOL_FAILURE_CODES } from "./tool-execution-repository.js";

describe("tool failure code allowlist (focused revision)", () => {
  it("matches the public stable codes exactly", () => {
    expect([...TOOL_FAILURE_CODES].sort()).toEqual(Object.keys(TOOL_FAILURE_MESSAGES).sort());
  });

  it("rejects prototype-pollution and non-code lookups", () => {
    expect(TOOL_FAILURE_CODES.has("__proto__")).toBe(false);
    expect(TOOL_FAILURE_CODES.has("constructor")).toBe(false);
    expect(TOOL_FAILURE_CODES.has("toString")).toBe(false);
    expect(TOOL_FAILURE_CODES.has("")).toBe(false);
  });
});

// Exercise real storage and restart reads, not just allowlist membership.
it("persists Coding failures and an independent successful retry across database reopen", () => {
  const directory = mkdtempSync(join(tmpdir(), "df-coding-audit-"));
  const path = join(directory, "audit.sqlite");
  let db = openDatabase(path);
  const codes = [
    "version_conflict", "execution_unavailable", "execution_busy", "execution_unknown", "execution_limit",
    "edit_not_found", "edit_ambiguous", "edit_overlap", "file_not_found", "file_changed", "scope_closed",
  ];
  const startedAt = "2026-11-12T00:00:00.000Z";
  const finishedAt = "2026-11-12T00:00:01.000Z";
  try {
    migrate(db);
    const repository = createRepositories(db).toolExecutions;
    for (const code of codes) {
      repository.start({ id: code, traceId: "coding-task", actor: "developer_probe", toolName: "write", toolVersion: 1, toolCallId: `call-${code}`, startedAt });
      repository.finish({ id: code, status: "failed", errorCode: code, attempts: 1, retries: 0, bytesReceived: 0, resultCount: 0, finishedAt });
    }
    repository.start({ id: "retry-success", traceId: "coding-task", actor: "developer_probe", toolName: "write", toolVersion: 1, toolCallId: "call-retry", startedAt: finishedAt });
    repository.finish({ id: "retry-success", status: "completed", attempts: 1, retries: 0, bytesReceived: 0, resultCount: 0, finishedAt: "2026-11-12T00:00:02.000Z" });
    db.close();
    db = openDatabase(path);
    const reopened = createRepositories(db).toolExecutions;
    for (const code of codes) {
      expect(reopened.getById(code)).toMatchObject({ status: "failed", errorCode: code, finishedAt, toolCallId: `call-${code}` });
    }
    expect(reopened.getById("retry-success")).toMatchObject({ status: "completed", finishedAt: "2026-11-12T00:00:02.000Z", toolCallId: "call-retry" });
    expect(reopened.getById("retry-success")?.errorCode).toBeUndefined();
    expect(db.prepare("SELECT COUNT(*) AS count FROM tool_executions WHERE status = 'running' OR finished_at IS NULL").get()?.count).toBe(0);
  } finally {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});
