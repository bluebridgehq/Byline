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
        deposit: { required_for: "new_agents", min_ccd: 2.5 },
        maintainer_account: "4WAjVpdT8qMYPXNnA2vQFqBbK5mmhcf4XPVQyF8A1m5UXKXQ7t",
        vouch: { enabled: true, file: "trust/VOUCHED.td" },
        bounty: { enabled: true, max_amount: 25 },
        require_owner_proof: true,
      }),
    ).toEqual({
      onUnverified: "close",
      exemptCollaborators: false,
      exemptUsers: ["dependabot[bot]"],
      labels: { verified: "ok-agent", unverified: "who-is-this" },
      deposit: { requiredFor: "new_agents", minMicroCcd: 2_500_000n },
      maintainerAccount: "4WAjVpdT8qMYPXNnA2vQFqBbK5mmhcf4XPVQyF8A1m5UXKXQ7t",
      vouch: { enabled: true, file: "trust/VOUCHED.td" },
      bounty: { enabled: true, maxAmount: 25 },
      ownerProof: ["adult", "id_valid"],
    });
  });

  it("ignores values it does not understand", () => {
    expect(
      parsePolicy({
        on_unverified: "delete",
        exempt_collaborators: "no",
        labels: { verified: "" },
        deposit: { required_for: "sometimes", min_ccd: -1 },
        maintainer_account: "not-an-account",
        vouch: { enabled: "yes", file: "../../etc/passwd.td" },
        bounty: { enabled: 1, max_amount: -5 },
        require_owner_proof: "yes",
      }),
    ).toEqual(DEFAULT_POLICY);
    expect(parsePolicy("on_unverified: close")).toEqual(DEFAULT_POLICY);
  });

  it("reads a list of owner proofs on top of 18 or older with a valid ID", () => {
    const proof = (v: unknown) => parsePolicy({ require_owner_proof: v }).ownerProof;
    expect(proof(["eu_nationality"])).toEqual(["adult", "id_valid", "eu_nationality"]);
    expect(proof(["eu_residence", "eu_nationality", "eu_nationality"])).toEqual([
      "adult",
      "id_valid",
      "eu_nationality",
      "eu_residence",
    ]);
    expect(proof(["citizen_of_mars", 7])).toEqual(["adult", "id_valid"]);
    expect(proof([])).toEqual(["adult", "id_valid"]);
    expect(proof(false)).toEqual([]);
  });

  it("asks only for a business proof when the list names one", () => {
    const proof = (v: unknown) => parsePolicy({ require_owner_proof: v }).ownerProof;
    expect(proof(["business"])).toEqual(["business"]);
    expect(proof(["eu_nationality", "business"])).toEqual(["business"]);
  });

  it("only takes a vouch file path inside the repo", () => {
    const file = (f: string) => parsePolicy({ vouch: { enabled: true, file: f } }).vouch.file;
    expect(file("VOUCHED.td")).toBe("VOUCHED.td");
    expect(file(".github/VOUCHED.td")).toBe(".github/VOUCHED.td");
    for (const bad of ["/VOUCHED.td", "a/../VOUCHED.td", "..", "VOUCHED.txt", "a b.td"]) {
      expect(file(bad)).toBeUndefined();
    }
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
