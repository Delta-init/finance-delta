"use client";

import { useEffect, useState } from "react";
import { inDemo } from "@/lib/demo";
import { toast } from "@/lib/toast";

/** Shown on every page of the demo (lib/demo.ts), so made-up figures are never taken for real ones. */
export function DemoNotice() {
  const [demo, setDemo] = useState(false);
  useEffect(() => {
    if (!inDemo()) return;
    setDemo(true);
    // Mail, the phone and the other systems are real: a demo's links and buttons to them say so and stop.
    const elsewhere = (to: string) => { try { return new URL(to, window.location.href).origin !== window.location.origin && !/^(blob|data):/.test(to); } catch { return true; } };
    const sample = (to: string) => { try { return new URL(to, window.location.href).pathname === "/demo-receipt.svg"; } catch { return false; } };
    const say = () => toast.info("This is a demo, so it doesn't write to anyone or open other systems.");
    const open = window.open;
    window.open = (url, ...rest) => {
      const to = url ? String(url) : "";
      if (to && sample(to)) return open.call(window, "/demo-receipt.svg", ...rest);
      if (to && elsewhere(to)) { say(); return null; }
      return open.call(window, url, ...rest);
    };
    const onClick = (e: MouseEvent) => {
      const href = (e.target as Element | null)?.closest?.("a[href]")?.getAttribute("href");
      if (!href || !elsewhere(href)) return;
      e.preventDefault(); e.stopPropagation();
      if (sample(href)) open.call(window, "/demo-receipt.svg", "_blank"); else say();
    };
    for (const kind of ["click", "auxclick"] as const) document.addEventListener(kind, onClick, true);
    return () => { window.open = open; for (const kind of ["click", "auxclick"] as const) document.removeEventListener(kind, onClick, true); };
  }, []);
  if (!demo) return null;
  return (
    <div role="status" className="border-b border-amber-500/30 bg-amber-500/10 px-4 py-1.5 text-center text-xs font-medium text-amber-800 dark:text-amber-300">
      Demo: everything here is made up. Change anything you like; it starts afresh each day.
    </div>
  );
}
