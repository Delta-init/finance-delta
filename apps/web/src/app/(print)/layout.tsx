import type { ReactNode } from "react";
import { requireAuth } from "@/lib/current-auth";

export default async function PrintLayout({ children }: { children: ReactNode }) {
  await requireAuth();
  return <>{children}</>;
}
