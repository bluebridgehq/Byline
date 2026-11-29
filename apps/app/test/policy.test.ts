import { describe, expect, it } from "vitest";
import { DEFAULT_POLICY, isExempt, parsePolicy } from "../src/policy.ts";

describe("parsePolicy", () => {
  it("uses safe defaults when there is no file", () => {
    expect(parsePolicy(null)).toEqual(DEFAULT_POLICY);
    expect(parsePolicy(undefined)).toEqual(DEFAULT_POLICY);
  });

  it("reads every field", () => {
    expect(
      parsePolicy({
        on_unverified: "close",
        exempt_collaborators: false,
        exempt_users: ["dependabot[bot]", 42],
        labels: { verified: "ok-agent", unverified: "who-is-this" },
      }),
    ).toEqual({
      onUnverified: "close",
      exemptCollaborators: false,
      exemptUsers: ["dependabot[bot]"],
      labels: { verified: "ok-agent", unverified: "who-is-this" },
    });
  });

  it("ignores values it does not understand", () => {
    expect(
      parsePolicy({
        on_unverified: "delete",
        exempt_collaborators: "no",
        labels: { verified: "" },
      }),
    ).toEqual(DEFAULT_POLICY);
    expect(parsePolicy("on_unverified: close")).toEqual(DEFAULT_POLICY);
  });
});

describe("isExempt", () => {
  it("exempts owners, members and collaborators by default", () => {
    for (const a of ["OWNER", "MEMBER", "COLLABORATOR"]) {
      expect(isExempt(DEFAULT_POLICY, "x", a)).toBe(true);
    }
    expect(isExempt(DEFAULT_POLICY, "x", "CONTRIBUTOR")).toBe(false);
    expect(isExempt(DEFAULT_POLICY, "x", "NONE")).toBe(false);
    expect(isExempt(DEFAULT_POLICY, "x", undefined)).toBe(false);
  });

  it("lists users without caring about case, and can turn the collaborator rule off", () => {
    const p = { ...DEFAULT_POLICY, exemptCollaborators: false, exemptUsers: ["Renovate[bot]"] };
    expect(isExempt(p, "renovate[bot]", "NONE")).toBe(true);
    expect(isExempt(p, "x", "OWNER")).toBe(false);
  });
});
