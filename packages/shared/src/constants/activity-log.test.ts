import { describe, expect, test } from "bun:test";
import { describeActivity } from "./activity-log";

const ID = "64b7f0c2a1d3e4f5a6b7c8d9";

describe("describeActivity", () => {
  test("reading is never a line", () => {
    expect(describeActivity("GET", "/invoices")).toBeNull();
    expect(describeActivity("HEAD", `/invoices/${ID}`)).toBeNull();
  });

  test("add, change and delete go by the method", () => {
    expect(describeActivity("POST", "/invoices")).toMatchObject({ type: "invoices", action: "added", path: "invoices", recordId: "" });
    expect(describeActivity("PATCH", `/invoices/${ID}`)).toMatchObject({ type: "invoices", action: "changed", path: "invoices/:id", recordId: ID });
    expect(describeActivity("DELETE", `/expenses/${ID}`)).toMatchObject({ type: "expenses", action: "deleted" });
  });

  test("the route's last word says more than the method", () => {
    expect(describeActivity("POST", `/expenses/${ID}/approve`)!.action).toBe("approved");
    expect(describeActivity("POST", `/bills/${ID}/reject`)!.action).toBe("rejected");
    expect(describeActivity("POST", `/invoices/${ID}/void`)!.action).toBe("voided");
    expect(describeActivity("POST", `/invoices/${ID}/payments`)).toMatchObject({ action: "paid", step: "payments", path: "invoices/:id/payments" });
    expect(describeActivity("POST", `/tetra-deposits/${ID}/restore`)).toMatchObject({ type: "cs_portal", action: "restored" });
  });

  test("a payment corrected or taken off is a change or a deletion, not a payment", () => {
    expect(describeActivity("PATCH", `/invoices/${ID}/payments/${ID}`)!.action).toBe("changed");
    expect(describeActivity("DELETE", `/invoices/${ID}/payments/${ID}`)!.action).toBe("deleted");
  });

  test("a decision is read from what was decided", () => {
    expect(describeActivity("POST", `/tetra-deposits/${ID}/decision`, "approved")!.action).toBe("approved");
    expect(describeActivity("POST", `/balance-payments/${ID}/decision`, "rejected")).toMatchObject({ type: "approvals", action: "rejected" });
    expect(describeActivity("POST", `/tetra-deposits/${ID}/decision`, "sent_back")!.action).toBe("sent_back");
    expect(describeActivity("POST", `/tetra-deposits/${ID}/decision`)!.action).toBe("added");
  });

  test("signing in and out; a token renewed in the background is not a line", () => {
    expect(describeActivity("POST", "/auth/login")).toMatchObject({ type: "sign_in", action: "signed_in" });
    expect(describeActivity("POST", "/auth/logout")!.action).toBe("signed_out");
    expect(describeActivity("POST", "/auth/refresh")).toBeNull();
  });

  test("previews, uploads and the portals' questions are not lines", () => {
    expect(describeActivity("POST", "/expenses/import/preview")).toBeNull();
    expect(describeActivity("POST", "/invoices/uploads")).toBeNull();
    expect(describeActivity("POST", "/integrations/enrolments/status")).toBeNull();
    expect(describeActivity("POST", "/integrations/enrolments")).toMatchObject({ type: "portals", action: "added" });
  });

  test("an area nobody listed still gets a line, under Other", () => {
    expect(describeActivity("POST", "/something-new")).toMatchObject({ type: "other", action: "added" });
  });

  test("a query string is not part of the route", () => {
    expect(describeActivity("POST", `/invoices/${ID}/send?copy=1`)).toMatchObject({ action: "sent", path: "invoices/:id/send" });
  });
});
