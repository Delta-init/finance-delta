import { describe, expect, test } from "bun:test";
import { teamOf } from "./analysis.service";

describe("teamOf — the Revenue report's team", () => {
  test("a CRM sale with a team: keyed by its CRM, so two CRMs' teams of one name stay apart", () => {
    const remote = teamOf({ enrolment: { crm: "remote", team: " Team A " } });
    const draw = teamOf({ enrolment: { crm: "draw", team: "Team A" } });
    expect(remote.key).toBe("remote|team:Team A");
    expect(draw.key).toBe("draw|team:Team A");
    expect(remote.name).toContain("Team A");
    expect(remote.name).not.toBe(draw.name);
  });

  test("a CRM sale with no team is its CRM's no-team row", () => {
    const t = teamOf({ enrolment: { crm: "delta" } });
    expect(t.key).toBe("delta|team:");
    expect(t.name.startsWith("No team")).toBe(true);
  });

  test("a sale typed in finance has no team at all", () => {
    expect(teamOf({})).toEqual({ key: "__none", name: "No team" });
  });
});
