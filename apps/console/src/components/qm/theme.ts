/** Theme persistence. `data-theme` on <html> drives every token in app/globals.css. */
export type Theme = "dark" | "light";
export const THEME_KEY = "qm:theme";
export const DEFAULT_THEME: Theme = "dark";

/** Inlined in <head> by app/layout.tsx so the saved theme is applied before first paint. */
export const THEME_SCRIPT = `(function(){var t="${DEFAULT_THEME}";try{var s=localStorage.getItem("${THEME_KEY}");if(s==="light"||s==="dark")t=s}catch(e){}var d=document.documentElement;d.setAttribute("data-theme",t);d.style.colorScheme=t})();`;

export function readTheme(): Theme {
  if (typeof document === "undefined") return DEFAULT_THEME;
  return document.documentElement.getAttribute("data-theme") === "light" ? "light" : "dark";
}

export function applyTheme(t: Theme): void {
  const d = document.documentElement;
  d.setAttribute("data-theme", t);
  d.style.colorScheme = t;
  try {
    localStorage.setItem(THEME_KEY, t);
  } catch {
    /* private mode or blocked storage: the choice lasts for this page only */
  }
  window.dispatchEvent(new CustomEvent("qm:theme", { detail: t }));
}
