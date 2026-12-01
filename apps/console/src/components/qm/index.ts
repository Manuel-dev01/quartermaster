/** Quartermaster design system (from designs/*.dc.html). Props only; data comes from @/hooks. See README.md. */
export { ConsoleShell, SiteHeader, PageHeader, Logo, ThemeToggle, CONSOLE_NAV, isCurrent, type NavItem } from "./shell";
export {
  Kicker,
  Amount,
  Addr,
  CopyButton,
  TxLink,
  Countdown,
  Time,
  Section,
  Stat,
  StatGrid,
  Banner,
  LoadingState,
  EmptyState,
  ErrorState,
  StaleNote,
  InlineError,
} from "./primitives";
export { StatusChip, STATUS_CHIP, FinalityChip, FinalityLadder, STAGE_ETA, VerifiedBadge, type FinalityStep, type NodeStatus } from "./status";
export {
  TreeNodeCard,
  NODE_KIND_LABEL,
  remainingPct,
  ReceiptRow,
  RefusalCard,
  RefusalRow,
  ApprovalCard,
  AlertRow,
  ALERT_ACTION,
  type ApprovalResult,
  type RefusalLayer,
} from "./cards";
export { Dialog, ConfirmDialog, KillSwitchButton, killCopy, type DialogTone, type KillScope, type KillButtonStatus } from "./dialog";
export { amount3, cap1, clock, dayClock, perText, payeeName, refusalCopy, reputationOf, toMs, type RefusalCopy } from "./util";
export { applyTheme, readTheme, THEME_KEY, type Theme } from "./theme";
export { Segmented, Tabs, CodeBlock, Callout, ProgressBar, WizardStep, type SegmentOption, type CalloutTone, type StepState } from "./lab";
export { TreeTiers, tiersOf, topFrozen, Drawer, DrawerSection, BudgetDrawer, ReceiptDrawer, LineageList, KillCard, UndoStopButton, RevokeButton, confirmMatches, PendingApprovalRow, CONSOLE_EMPTY, CONSOLE_ERROR, type ConsoleScreen } from "./console";
