/**
 * Drives a Root portal handoff into finance, over real HTTP.
 *
 * The portal is stood up here rather than mocked: a small server that answers
 * `verify-sso-token` the way the real one does. The contract between the two
 * is the thing most likely to be wrong — a field renamed on either side shows
 * up as a blanket 401 with nothing to say which — so it is exercised across a
 * socket rather than asserted about.
 *
 * What matters most is what must NOT work. This server trusts whatever the
 * portal vouches for, so the refusals are the security: an unknown account
 * must not be created on demand, a suspended one must not be let in, and with
 * no portal configured the whole door must stay shut rather than falling back
 * to a default and asking itself.
 */
import mongoose, { Types } from "mongoose";
import { createServer, type Server } from "node:http";
import { SYSTEM_ROLES } from "@delta/shared";
import { hashPassword } from "../lib/password";
import { Organization } from "../modules/organization/organization.model";
import { Role } from "../modules/role/role.model";
import { User } from "../modules/user/user.model";

const uri = process.env.MONGODB_URI ?? "";
if (!/127\.0\.0\.1|localhost/.test(uri) || !/e2e|test/i.test(uri)) {
  console.error(`Refusing to run: MONGODB_URI must be a scratch database, got "${uri}"`);
  process.exit(1);
}

const PORT = process.env.E2E_API_PORT ?? "4119";
const BASE = `http://127.0.0.1:${PORT}/api/v1`;
const PASSWORD = "E2ePassword1!";

let failures = 0, checks = 0;
function check(label: string, ok: boolean, detail = "") {
  checks++;
  if (ok) console.log(`  \x1b[32m✓\x1b[0m ${label}`);
  else { failures++; console.log(`  \x1b[31m✗ ${label}${detail ? ` — ${detail}` : ""}\x1b[0m`); }
}
function step(n: string) { console.log(`\n\x1b[1m${n}\x1b[0m`); }

/** The portal, answering the one endpoint finance calls. */
const issued = new Map<string, { email: string; name: string }>();
function startPortal(port: number): Promise<Server> {
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
    if (!url.pathname.endsWith("/api/auth/verify-sso-token")) {
      res.writeHead(404).end();
      return;
    }
    const token = url.searchParams.get("token") ?? "";
    const identity = issued.get(token);
    // Single use, as the real portal's atomic spend makes it.
    issued.delete(token);
    if (!identity) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ success: false, message: "Invalid or expired SSO token" }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ success: true, data: { id: "portal-1", role: "Super Admin", ...identity } }));
  });
  return new Promise((resolve) => server.listen(port, "127.0.0.1", () => resolve(server)));
}

function mint(email: string, name: string): string {
  const token = `tok-${Math.random().toString(36).slice(2)}`;
  issued.set(token, { email, name });
  return token;
}

type Res = { status: number; body: Record<string, never> };
async function post(p: string, body?: unknown): Promise<Res> {
  const r = await fetch(`${BASE}${p}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: r.status, body: (await r.json().catch(() => ({}))) as Record<string, never> };
}

async function main() {
  const portal = await startPortal(Number(process.env.E2E_PORTAL_PORT ?? 4120));
  await mongoose.connect(uri);
  await mongoose.connection.dropDatabase();

  step("Setting up an organization");
  const org = await Organization.create({ name: "Delta HQ", baseCurrency: "AED" });
  for (const def of SYSTEM_ROLES) {
    await Role.create({
      organizationId: org._id, key: def.key, name: def.name,
      description: def.description, permissions: def.permissions, isSystem: true,
    });
  }
  const roles = await Role.find({ organizationId: org._id }).lean();
  const salesRoleId = String(roles.find((r) => r.key === "salesperson")!._id);

  await User.create({
    name: "Yamini", email: "yamini@e2e-test.com",
    passwordHash: await hashPassword(PASSWORD), status: "active",
    memberships: [{ organizationId: org._id, roleId: new Types.ObjectId(salesRoleId), status: "active" }],
  });
  await User.create({
    name: "Former Staff", email: "former@e2e-test.com",
    passwordHash: await hashPassword(PASSWORD), status: "suspended",
    memberships: [{ organizationId: org._id, roleId: new Types.ObjectId(salesRoleId), status: "active" }],
  });
  check("a salesperson exists here", true);

  // ── The handoff ───────────────────────────────────────────────────────────
  step("Signing in somebody the portal vouches for");
  {
    const r = await post("/auth/sso-login", { ssoToken: mint("yamini@e2e-test.com", "Yamini") });
    check("the handoff is accepted", r.status === 200, `${r.status} ${JSON.stringify(r.body).slice(0, 200)}`);

    const data = r.body?.data as unknown as
      { accessToken?: string; user?: { email?: string; roleKey?: string; organizationId?: string } } | undefined;
    check("...and issues a real session", Boolean(data?.accessToken), "no accessToken");
    check("...for the right person", data?.user?.email === "yamini@e2e-test.com", `got ${data?.user?.email}`);
    // The whole point of reusing the password path: they arrive with the role
    // and organization they already had here, not something SSO invented.
    check("...with the role this system gave them", data?.user?.roleKey === "salesperson", `role=${data?.user?.roleKey}`);
    check("...inside their own organization", data?.user?.organizationId === String(org._id), `org=${data?.user?.organizationId}`);
  }

  // ── What must not work ────────────────────────────────────────────────────
  step("Refusing everything else");
  {
    const r = await post("/auth/sso-login", { ssoToken: "never-minted" });
    check("a token the portal does not know is refused", r.status === 401, `got ${r.status}`);
  }
  {
    // Single use: the portal spends it, so the second attempt finds nothing.
    const token = mint("yamini@e2e-test.com", "Yamini");
    const first = await post("/auth/sso-login", { ssoToken: token });
    const second = await post("/auth/sso-login", { ssoToken: token });
    check("a token works once", first.status === 200, `got ${first.status}`);
    check("...and not twice", second.status === 401, `got ${second.status}`);
  }
  {
    // The rule that stops a spoofed portal minting accounts here.
    const r = await post("/auth/sso-login", { ssoToken: mint("stranger@e2e-test.com", "Stranger") });
    check("somebody with no account here is refused", r.status === 401, `got ${r.status}`);
    const msg = String((r.body as unknown as { error?: { message?: string } })?.error?.message ?? "");
    check("...and told the account must be created first", /created here/i.test(msg), `"${msg}"`);
    check("...no account is created for them",
      (await User.countDocuments({ email: "stranger@e2e-test.com" })) === 0, "one was created");
  }
  {
    const r = await post("/auth/sso-login", { ssoToken: mint("former@e2e-test.com", "Former Staff") });
    check("a suspended account is refused", r.status === 403, `got ${r.status}`);
  }
  {
    const r = await post("/auth/sso-login", {});
    check("no token at all is refused", r.status === 422 || r.status === 400, `got ${r.status}`);
  }

  // ── Moving between organizations ──────────────────────────────────────────
  step("Switching organization needs the permission");
  {
    const other = await Organization.create({ name: "Delta Bangalore", baseCurrency: "INR" });
    const third = await Organization.create({ name: "Delta Elsewhere", baseCurrency: "AED" });
    const roleIn = (o: { _id: unknown }, key: string, permissions: string[]) =>
      Role.create({ organizationId: o._id, key, name: key, permissions, isSystem: false });
    const plainHq = await roleIn(org, "plain", ["organization:read", "customer:read"]);
    const plainOther = await roleIn(other, "plain", ["customer:read"]);
    const moverHq = await roleIn(org, "mover", ["organization:switch"]);
    await roleIn(other, "admin", ["*"]);
    await roleIn(third, "admin", ["*"]);
    const adminHq = roles.find((r) => r.key === "admin")!;
    const person = async (email: string, hqRole: unknown, extra: Record<string, unknown> = {}) =>
      User.create({
        name: email, email, passwordHash: await hashPassword(PASSWORD), status: "active",
        memberships: [
          { organizationId: org._id, roleId: hqRole, status: "active" },
          { organizationId: other._id, roleId: plainOther._id, status: "active" },
        ],
        ...extra,
      });
    await person("plain@e2e-test.com", plainHq._id);
    await person("mover@e2e-test.com", moverHq._id, { lastOrganizationId: org._id });
    await person("boss@e2e-test.com", adminHq._id, { lastOrganizationId: org._id });
    await User.create({
      name: "Super", email: "super@e2e-test.com", passwordHash: await hashPassword(PASSWORD), status: "active",
      isSuperAdmin: true, memberships: [], lastOrganizationId: org._id,
    });

    const signIn = async (email: string) =>
      (await post("/auth/login", { email, password: PASSWORD })).body?.data as any;
    const move = async (token: string, to: { _id: unknown }) => {
      const r = await fetch(`${BASE}/auth/switch-org`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ organizationId: String(to._id) }),
      });
      return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
    };

    const asked = await signIn("plain@e2e-test.com");
    check("somebody in two organizations is asked which at sign-in", asked?.status === "choose_org", JSON.stringify(asked).slice(0, 200));
    const chose = await move(asked.pendingToken, org);
    check("...and may choose without the permission", chose.status === 200 && chose.body.data.user.organizationId === String(org._id), `got ${chose.status}`);
    const refused = await move(chose.body.data.accessToken, other);
    check("once in, moving to the other is refused", refused.status === 403, `got ${refused.status}`);
    check("...saying why", /permission to switch organization/i.test(refused.body?.error?.message ?? ""), JSON.stringify(refused.body));
    const again = await signIn("plain@e2e-test.com");
    check("...and the next sign-in is still in the one they chose", again?.user?.organizationId === String(org._id), JSON.stringify(again?.user));

    const mover = await signIn("mover@e2e-test.com");
    const elsewhere = await move(mover.accessToken, third);
    check("with it, an organization they don't belong to is still refused", elsewhere.status === 403, `got ${elsewhere.status}`);
    const moved = await move(mover.accessToken, other);
    check("with it, they move", moved.status === 200 && moved.body.data.user.organizationId === String(other._id), `got ${moved.status}`);
    const back = await move(moved.body.data.accessToken, org);
    check("...the role where they now are decides the way back", back.status === 403, `got ${back.status}`);

    const boss = await move((await signIn("boss@e2e-test.com")).accessToken, other);
    check("an administrator moves", boss.status === 200, `got ${boss.status}`);
    const sup = await move((await signIn("super@e2e-test.com")).accessToken, third);
    check("a super admin moves anywhere", sup.status === 200, `got ${sup.status}`);
  }

  // ── Edit user: which organizations somebody works in ──────────────────────
  step("A super admin sets somebody's organizations");
  {
    const orgNamed = async (name: string) => (await Organization.findOne({ name }))!;
    const other = await orgNamed("Delta Bangalore");
    const third = await orgNamed("Delta Elsewhere");
    const hqAdmin = roles.find((r) => r.key === "admin")!;
    const otherAdmin = (await Role.findOne({ organizationId: other._id, key: "admin" }))!;
    const thirdAdmin = (await Role.findOne({ organizationId: third._id, key: "admin" }))!;
    const mid = await User.create({
      name: "Mid", email: "mid@e2e-test.com", passwordHash: await hashPassword(PASSWORD), status: "active",
      memberships: [{ organizationId: org._id, roleId: hqAdmin._id, status: "active" }],
    });
    const call = async (token: string, method: string, path: string, body?: unknown) => {
      const r = await fetch(`${BASE}${path}`, {
        method, headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      return { status: r.status, body: (await r.json().catch(() => ({}))) as any };
    };
    const tokenOf = async (email: string) =>
      ((await post("/auth/login", { email, password: PASSWORD })).body?.data as any).accessToken as string;
    const sup = await tokenOf("super@e2e-test.com");
    const boss = await tokenOf("boss@e2e-test.com");
    const path = `/platform/users/${mid._id}/organizations`;
    const rows = (r: any) => Object.fromEntries(((r.body?.data ?? []) as any[]).map((o) => [o.name, o]));

    check("an organization's own administrator can't read them", (await call(boss, "GET", path)).status === 403);
    check("...or change them", (await call(boss, "PATCH", path, { set: [{ organizationId: String(other._id), roleId: String(otherAdmin._id) }] })).status === 403);

    // Left over from before roles belonged to organizations, or from one since deleted: real databases hold these, and
    // one of them used to take the whole list down (2026-12-24).
    await mongoose.connection.db!.collection("roles").insertMany([
      { key: "orphan", name: "Orphan", permissions: ["*"] },
      { key: "orphan-null", name: "Orphan too", organizationId: null },
      { key: "gone", name: "Of a deleted organization", organizationId: new Types.ObjectId(), permissions: ["*"] },
    ] as never[]);
    const listed = await call(sup, "GET", path);
    check("a role that belongs to no organization doesn't break the list", listed.status === 200, `got ${listed.status}`);
    check("...and is offered nowhere", !JSON.stringify(listed.body).includes("rphan"));

    const before = rows(await call(sup, "GET", path));
    check("every organization is listed, theirs marked", Object.keys(before).length === 3 && before["Delta HQ"].member && !before["Delta Bangalore"].member && !before["Delta Elsewhere"].member, JSON.stringify(Object.keys(before)));
    check("...with the roles there, and which may switch",
      before["Delta Bangalore"].roles.find((r: any) => r.key === "admin")?.canSwitch === true &&
      before["Delta Bangalore"].roles.find((r: any) => r.key === "plain")?.canSwitch === false);

    const midToken = await tokenOf("mid@e2e-test.com");
    check("to start with their switcher holds one", (await call(midToken, "GET", "/organizations/mine")).body.data.length === 1);
    const wrong = await call(sup, "PATCH", path, { set: [
      { organizationId: String(third._id), roleId: String(thirdAdmin._id) },
      { organizationId: String(other._id), roleId: String(thirdAdmin._id) },
    ] });
    check("another organization's role is refused", wrong.status >= 400 && /Delta Bangalore/.test(wrong.body?.error?.message ?? ""), JSON.stringify(wrong.body));
    check("...and nothing was half saved", (await User.findById(mid._id))!.memberships.length === 1);

    const added = await call(sup, "PATCH", path, { set: [
      { organizationId: String(other._id), roleId: String(otherAdmin._id) },
      { organizationId: String(third._id), roleId: String(thirdAdmin._id) },
    ] });
    check("two are added at once", added.status === 200 && rows(added)["Delta Bangalore"].member && rows(added)["Delta Elsewhere"].member, `got ${added.status}`);
    check("...their switcher holds three, with no new sign-in", (await call(midToken, "GET", "/organizations/mine")).body.data.length === 3);
    const over = await call(midToken, "POST", "/auth/switch-org", { organizationId: String(other._id) });
    check("...and they can move there", over.status === 200, `got ${over.status}`);

    await mongoose.connection.db!.collection("invoices").insertOne({ organizationId: other._id, salespersonId: mid._id, number: "E2E-1" });
    const out = rows(await call(sup, "PATCH", path, { remove: [String(other._id), String(third._id)] }));
    check("taken out where nothing names them: gone", !out["Delta Elsewhere"].member && !out["Delta Elsewhere"].suspended && out["Delta Elsewhere"].roleId === "");
    check("taken out where an invoice names them: stopped, kept", !out["Delta Bangalore"].member && out["Delta Bangalore"].suspended && out["Delta Bangalore"].roleId === String(otherAdmin._id));
    check("...and they can't move there any more", (await call(await tokenOf("mid@e2e-test.com"), "POST", "/auth/switch-org", { organizationId: String(other._id) })).status === 403);
    const ref = await post("/auth/refresh", { refreshToken: over.body.data.refreshToken });
    check("...nor carry on in a session they had there", ref.status === 401, `got ${ref.status}`);
    const back = rows(await call(sup, "PATCH", path, { set: [{ organizationId: String(other._id), roleId: String(otherAdmin._id) }] }));
    check("ticked again, they are back, once", back["Delta Bangalore"].member && (await User.findById(mid._id))!.memberships.length === 2);

    const last = await call(sup, "PATCH", path, { remove: [String(org._id), String(other._id)] });
    check("the last organization can't be taken away", last.status === 409, `got ${last.status}`);
    check("...and both are still there", (await User.findById(mid._id))!.memberships.filter((m) => m.status === "active").length === 2);
    const twice = await call(sup, "PATCH", path, { set: [{ organizationId: String(other._id), roleId: String(otherAdmin._id) }], remove: [String(other._id)] });
    check("one organization both set and removed is refused", twice.status >= 400 && twice.status < 500, `got ${twice.status}`);
    check("nobody by that id: 404", (await call(sup, "GET", `/platform/users/${new Types.ObjectId()}/organizations`)).status === 404);
  }

  portal.close();
  await mongoose.disconnect();
  console.log("");
  if (failures) { console.log(`\x1b[31m${failures} of ${checks} checks failed\x1b[0m`); process.exit(1); }
  console.log(`\x1b[32mAll ${checks} checks passed\x1b[0m`);
}

main().catch(async (err) => {
  console.error(err);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
