/*
 * The demo (apps/api/src/demo): somebody signed in to Root's demo opens this site and gets it on made-up books, in the
 * same address. Its sign-in is kept in cookies of its own (demo-auth.ts), so a live session in the same browser stays
 * as it is; the mark below only says which of the two a page is for. Each tab is one or the other from its first page
 * on, and everything it asks goes there: a live tab never asks the demo, nor a demo tab the live books.
 */
export const DEMO_MARK = "finance-demo";
export const DEMO_AUTH_PATH = "/api/demo-auth";
const secure = process.env.NODE_ENV === "production";
/** The cookie the demo's sign-in is kept in. */
export const DEMO_SESSION = `${secure ? "__Secure-" : ""}finance-demo.session-token`;

const marked = () => document.cookie.split("; ").includes(`${DEMO_MARK}=1`);
const setMark = (on: boolean) => {
  // As the sign-in's own cookies: kept inside the portal's frame too, which needs https.
  document.cookie = `${DEMO_MARK}=${on ? "1" : ""}; path=/${on ? "" : "; max-age=0"}${window.location.protocol === "https:" ? "; SameSite=None; Secure" : "; SameSite=Lax"}`;
};
/** Which one this tab is, kept with the tab: the mark is the whole browser's, and another tab may have changed it. */
const TAB = "finance.tab", TURNED = "finance.tab.turned";
const kept = (key: string, value?: string): string | null => {
  try { if (value !== undefined) window.sessionStorage.setItem(key, value); return window.sessionStorage.getItem(key); } catch { return null; }
};

const demo = ((): boolean => {
  if (typeof window === "undefined") return false;
  const { pathname, search } = window.location;
  if (pathname === "/sso") return new URLSearchParams(search).get("demo") === "1";
  const here = marked(), tab = kept(TAB), was = tab === "demo";
  // The page came for the other one: this tab stays what it is, and asks for the page again (not round and round).
  if (pathname !== "/login" && tab && was !== here) {
    setMark(was);
    if (Date.now() - Number(kept(TURNED) ?? 0) > 5_000) { kept(TURNED, String(Date.now())); window.location.replace(pathname + search); }
    return was;
  }
  kept(TAB, here ? "demo" : "live");
  return here;
})();

/** Whether this tab is the demo. False on the server: pages there ask lib/current-auth.ts. */
export const inDemo = (): boolean => demo;

/** What a sign-in makes of this tab. */
export function markDemo(on: boolean): void { setMark(on); kept(TAB, on ? "demo" : "live"); }

/** Another tab may be the other one: whichever is being used says so before it opens its next page. */
export function keepMark(): () => void {
  const say = () => { if (demo !== marked()) setMark(demo); };
  const events = ["focus", "pointerdown", "keydown", "visibilitychange"] as const;
  const onEvent = () => { if (document.visibilityState === "visible") say(); };
  for (const e of events) window.addEventListener(e, onEvent, true);
  return () => { for (const e of events) window.removeEventListener(e, onEvent, true); };
}

/** Where the browser asks the API: through this site, and in the demo through its door (/in-demo). */
export const apiBase = (): string => (inDemo() ? "/api/proxy/in-demo" : "/api/proxy");
/** Where somebody signed out goes: a demo has no password to type. */
export const signedOutPage = (): string => (inDemo() ? "/sso?demo=1" : "/login");
