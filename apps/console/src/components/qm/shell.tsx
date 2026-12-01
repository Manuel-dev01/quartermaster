"use client";
/** Page chrome: logo, theme toggle, the console sidebar shell, the plain site header and the page header. */
import Link from "next/link";
import { useEffect, useId, useState, useSyncExternalStore, type ReactNode } from "react";
import { applyTheme, readTheme, type Theme } from "./theme";

const cx = (...c: (string | false | null | undefined)[]) => c.filter(Boolean).join(" ");

/** Lantern mark + wordmark. */
export function Logo({ href = "/", suffix }: { href?: string; suffix?: ReactNode }) {
  return (
    <Link href={href} className="qm-logo">
      <svg width="18" height="24" viewBox="0 0 18 24" aria-hidden="true">
        <path d="M6 6h6l2 18H4Z" fill="currentColor" />
        <rect x="5" y="2" width="8" height="4" fill="#ffb000" />
      </svg>
      <span className="qm-logo-word">Quartermaster</span>
      {suffix && <span className="qm-logo-suffix">{suffix}</span>}
    </Link>
  );
}

const subscribeTheme = (cb: () => void) => {
  window.addEventListener("qm:theme", cb);
  return () => window.removeEventListener("qm:theme", cb);
};

/** Night/day switch. The choice persists (localStorage) and is applied before paint by the root layout's script. */
export function ThemeToggle({ className }: { className?: string }) {
  const theme = useSyncExternalStore<Theme | null>(subscribeTheme, readTheme, () => null);
  const next: Theme = theme === "light" ? "dark" : "light";
  const label = theme === null ? "Switch between night and day theme" : next === "light" ? "Switch to the day theme" : "Switch to the night theme";
  return (
    <button type="button" className={cx("btn btn-secondary btn-icon", className)} onClick={() => applyTheme(next)} aria-label={label} title={label}>
      {theme === "light" ? (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
          <path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z" />
        </svg>
      ) : (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
          <circle cx="12" cy="12" r="4" />
          <path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4" />
        </svg>
      )}
    </button>
  );
}

export interface NavItem {
  href: string;
  label: string;
  /** Starts a new visual group (adds space above). */
  gap?: boolean;
  /** Match only the exact path (for index routes like /console). */
  exact?: boolean;
}

/** The Console design's sidebar, mapped to the routes that exist. Add to it as screens land. */
export const CONSOLE_NAV: NavItem[] = [
  { href: "/console", label: "Overview", exact: true },
  { href: "/console/tree", label: "Budget tree" },
  { href: "/console/approvals", label: "Approvals" },
  { href: "/console/receipts", label: "Receipts" },
  { href: "/console/alerts", label: "Alerts & kill switches" },
  { href: "/console/redteam", label: "Red-team lab", gap: true },
  { href: "/console/policy", label: "Policy assistant" },
  { href: "/console/setup", label: "Set up a treasury" },
  { href: "/console/vendors", label: "Vendors", gap: true },
  { href: "/console/developers", label: "Developers" },
  { href: "/story", label: "Live story", gap: true },
  { href: "/try", label: "Try it" },
  { href: "/design", label: "Components" },
];

export const isCurrent = (item: NavItem, path: string) => (item.exact ? path === item.href : path === item.href || path.startsWith(`${item.href}/`));

/**
 * Console chrome: sidebar (logo, org line, nav with badges, user + theme toggle) and the <main> landmark.
 * On narrow screens the nav folds behind a "Menu" button. Props only: the caller passes the path and the badges.
 */
export function ConsoleShell({
  currentPath,
  children,
  nav = CONSOLE_NAV,
  orgLine,
  user,
  badges = {},
}: {
  currentPath: string;
  children: ReactNode;
  nav?: NavItem[];
  /** e.g. "Acme Corp · testnet" */
  orgLine?: ReactNode;
  /** e.g. "Maya · CFO" */
  user?: ReactNode;
  /** href → badge text (e.g. pending approvals). Empty / 0 hides it. */
  badges?: Record<string, string | number | null | undefined>;
}) {
  const [open, setOpen] = useState(false);
  const navId = useId();
  useEffect(() => setOpen(false), [currentPath]);
  return (
    <div className="qm-shell">
      <a href="#qm-main" className="qm-skip">
        Skip to content
      </a>
      <aside className="qm-shell-side">
        <div className="qm-shell-top">
          <Logo />
          <button type="button" className="btn btn-secondary qm-shell-menu" aria-expanded={open} aria-controls={navId} onClick={() => setOpen((o) => !o)}>
            {open ? "Close" : "Menu"}
          </button>
        </div>
        {orgLine && <div className="qm-shell-org">{orgLine}</div>}
        <nav aria-label="Console" id={navId} className="qm-shell-nav" data-open={open || undefined}>
          {nav.map((n) => {
            const cur = isCurrent(n, currentPath);
            const b = badges[n.href];
            return (
              <Link key={n.href} href={n.href} aria-current={cur ? "page" : undefined} className="qm-nav-link" data-gap={n.gap || undefined}>
                <span>{n.label}</span>
                {b ? (
                  <span className="qm-nav-badge">
                    {b}
                    <span className="sr-only"> waiting</span>
                  </span>
                ) : null}
              </Link>
            );
          })}
        </nav>
        <div className="qm-shell-foot">
          <span>{user}</span>
          <ThemeToggle />
        </div>
      </aside>
      <main id="qm-main" className="qm-shell-main" tabIndex={-1}>
        {children}
      </main>
    </div>
  );
}

/** Top bar for the public pages (landing, try): logo, optional right-hand content, theme toggle. */
export function SiteHeader({ suffix, children, homeHref = "/" }: { suffix?: ReactNode; children?: ReactNode; homeHref?: string }) {
  return (
    <header className="qm-site-header">
      <Logo href={homeHref} suffix={suffix} />
      <div className="qm-site-header-right">
        {children}
        <ThemeToggle />
      </div>
    </header>
  );
}

/** Screen title block: amber mono kicker, big serif title, optional description and actions. */
export function PageHeader({ kicker, title, description, actions }: { kicker?: ReactNode; title: ReactNode; description?: ReactNode; actions?: ReactNode }) {
  return (
    <header className="qm-page-header">
      <div className="qm-page-header-text">
        {kicker && <span className="qm-kicker" data-tone="amber">{kicker}</span>}
        <h1>{title}</h1>
        {description && <p className="qm-lede">{description}</p>}
      </div>
      {actions && <div className="qm-page-header-actions">{actions}</div>}
    </header>
  );
}
