"use client";

import { FileSpreadsheet } from "lucide-react";
import { Button } from "@/components/ui/button";
import { exportWorkbook } from "@/lib/export";
import { toast } from "@/lib/toast";
import type { Sheet } from "./sheets";

/** Export Excel on the CRM and CS commission pages (2026-12-03): what the page shows now, a sheet per person. */
export function ExportCommissionButton({ filename, sheets }: { filename: string; sheets: (() => Sheet[]) | null }) {
  const run = () => {
    if (!sheets) return;
    try {
      exportWorkbook(filename, sheets());
    } catch {
      toast.error("Could not make the Excel file");
    }
  };
  return (
    <Button type="button" size="sm" variant="outline" disabled={!sheets} onClick={run}>
      <FileSpreadsheet className="h-4 w-4" /> Export Excel
    </Button>
  );
}
