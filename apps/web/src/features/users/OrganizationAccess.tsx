"use client";

import { Loader2 } from "lucide-react";
import type { UpdateUserOrganizationsInput, UserOrganizationItem } from "@delta/shared";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";

/** What has been ticked or unticked and not saved yet: organization → the role there, or null for "not here". */
export type OrgEdits = Record<string, string | null>;

const roleNow = (org: UserOrganizationItem): string | null => (org.member ? org.roleId : null);
const roleIn = (org: UserOrganizationItem, edits: OrgEdits): string | null =>
  org.id in edits ? edits[org.id]! : roleNow(org);

/** Only what differs from what is saved, ready to send; null when nothing does. */
export function orgChanges(orgs: UserOrganizationItem[], edits: OrgEdits): UpdateUserOrganizationsInput | null {
  const set: UpdateUserOrganizationsInput["set"] = [];
  const remove: string[] = [];
  for (const org of orgs) {
    const role = roleIn(org, edits);
    if (role === roleNow(org)) continue;
    if (role === null) remove.push(org.id);
    else set.push({ organizationId: org.id, roleId: role });
  }
  return set.length || remove.length ? { set, remove } : null;
}

/** An organization ticked with no role chosen yet: nothing can be saved until it has one. */
export const missingRole = (edits: OrgEdits) => Object.values(edits).some((r) => r === "");

/**
 * The other organizations somebody works in, and as what (2026-12-24). Shown to super admins only — an organization's
 * own administrator has no say over the others. The one being worked in is the Role field above, so it isn't listed.
 */
export function OrganizationAccess({
  orgs, currentOrgId, currentRoleId, edits, onChange, loading, failed,
}: {
  orgs: UserOrganizationItem[];
  currentOrgId: string;
  currentRoleId: string;
  edits: OrgEdits;
  onChange: (edits: OrgEdits) => void;
  loading: boolean;
  failed: boolean;
}) {
  const others = orgs.filter((o) => o.id !== currentOrgId);
  const here = orgs.find((o) => o.id === currentOrgId);
  const hereRole = here?.roles.find((r) => r.id === currentRoleId);
  const anyOther = others.some((o) => roleIn(o, edits) !== null);

  function toggle(org: UserOrganizationItem) {
    if (roleIn(org, edits) !== null) return onChange({ ...edits, [org.id]: null });
    // The role they had there, else the one they hold here where that organization has it too, else to be chosen.
    const had = org.roles.find((r) => r.id === org.roleId);
    const same = org.roles.find((r) => r.key === hereRole?.key);
    onChange({ ...edits, [org.id]: (had ?? same)?.id ?? "" });
  }

  return (
    <div className="space-y-1.5">
      <Label>Other organizations</Label>
      {loading ? (
        <div className="flex justify-center rounded-md border border-border py-4">
          <Loader2 className="h-4 w-4 animate-spin text-foreground-muted" />
        </div>
      ) : failed ? (
        <p className="rounded-md border border-border p-3 text-xs text-danger">
          Could not load the organizations. Everything else here can still be saved.
        </p>
      ) : others.length === 0 ? (
        <p className="rounded-md border border-border p-3 text-xs text-foreground-muted">There are no other organizations.</p>
      ) : (
        <div className="max-h-56 divide-y divide-border overflow-y-auto rounded-md border border-border">
          {others.map((org) => {
            const role = roleIn(org, edits);
            const picked = org.roles.find((r) => r.id === role);
            return (
              <div key={org.id} className="px-3 py-2">
                <div className="flex min-h-8 items-center gap-2.5">
                  <Checkbox checked={role !== null} onChange={() => toggle(org)} aria-label={org.name} />
                  <button type="button" tabIndex={-1} onClick={() => toggle(org)} className="min-w-0 flex-1 truncate text-left text-sm font-medium" title={org.name}>
                    {org.name}
                  </button>
                  {role !== null && (
                    <select
                      value={role}
                      onChange={(e) => onChange({ ...edits, [org.id]: e.target.value })}
                      aria-label={`Role in ${org.name}`}
                      className="h-8 w-36 shrink-0 rounded-md border border-border bg-surface px-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/30"
                    >
                      <option value="" disabled>Select a role</option>
                      {org.roles.map((r) => <option key={r.id} value={r.id}>{r.name}</option>)}
                    </select>
                  )}
                </div>
                {role === null && org.suspended && (
                  <p className="pl-7 text-xs text-foreground-muted">Access stopped. Records there still carry their name.</p>
                )}
                {picked && !picked.canSwitch && (
                  <p className="pl-7 text-xs text-warning">{picked.name} there can&apos;t switch organization, so they couldn&apos;t move back.</p>
                )}
              </div>
            );
          })}
        </div>
      )}
      {anyOther && hereRole && !hereRole.canSwitch && (
        <p className="text-xs text-warning">
          {hereRole.name} here can&apos;t switch organization. Tick &quot;Switch organization&quot; for it in Settings → Roles.
        </p>
      )}
    </div>
  );
}
