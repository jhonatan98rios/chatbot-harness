import { describe, expect, it } from "bun:test";
import { parseTenant } from "../../src/dtos/tenant.dto.ts";

const valid = {
  tenantId: "tenant-a",
  slug: "client-a",
  status: "active",
  billingStatus: "active",
  systemPrompt: "You are a helpful assistant.",
  systemPromptVersion: 1,
  queueUrl: "https://localstack.example.test/000000000000/harness-client-a.fifo",
  queueArn: "arn:aws:sqs:us-east-1:000000000000:harness-client-a.fifo",
  updatedAt: new Date("2026-01-01T00:00:00.000Z"),
};

describe("parseTenant", () => {
  it("accepts a valid document and converts updatedAt to epoch milliseconds", () => {
    expect(parseTenant(valid)).toEqual({
      ok: true,
      value: { ...valid, updatedAt: Date.parse("2026-01-01T00:00:00.000Z") },
    });
  });

  it("accepts a tenant whose queue is not provisioned yet", () => {
    const result = parseTenant({ ...valid, queueUrl: undefined, queueArn: undefined });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.queueUrl).toBeUndefined();
    expect(result.value.queueArn).toBeUndefined();
  });

  it.each([
    ["uppercase letters", "Client-A"],
    ["spaces", "client a"],
    ["leading hyphen", "-client"],
    ["underscore", "client_a"],
    ["empty", ""],
    ["longer than 50 characters", "a".repeat(51)],
  ])("rejects a slug with %s", (_label, slug) => {
    const result = parseTenant({ ...valid, slug });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issues.join("\n")).toContain("slug");
  });

  it("rejects a negative systemPromptVersion", () => {
    const result = parseTenant({ ...valid, systemPromptVersion: -1 });
    expect(result.ok).toBe(false);
  });

  it("rejects updatedAt that is not a date", () => {
    const result = parseTenant({ ...valid, updatedAt: "2026-01-01" });
    expect(result.ok).toBe(false);
  });

  it("reports the missing billingStatus by path", () => {
    const result = parseTenant({ ...valid, billingStatus: undefined });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.issues.join("\n")).toContain("billingStatus");
  });
});
