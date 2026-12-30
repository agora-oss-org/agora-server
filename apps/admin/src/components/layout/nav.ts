import { Activity, LayoutDashboard, Layers, Scale, ShieldAlert, ShieldCheck, Settings, HelpCircle, Share2, type LucideIcon } from "lucide-react";
import { SOCIAL_GRAPH_ENABLED } from "../../config";

export interface NavItem {
  to: string;
  label: string;
  icon: LucideIcon;
  /** End-to-end exact match for the index route. */
  end?: boolean;
  /** Only shown to deployment operators (the route's data is operator-gated server-side). */
  operatorOnly?: boolean;
  /** Shown to project admins (and owners/operators) — the route's data is project-admin-gated server-side. */
  projectAdminOnly?: boolean;
  /** Shown to project owners (and operators) — the route mutates grants, owner-gated server-side. */
  projectOwnerOnly?: boolean;
  /** Shown to stewards (and operators) — the route is steward||operator-gated server-side. */
  stewardOnly?: boolean;
  /** Shown to project admins with full access, never to settings-read-only logins (`canSeeSecurity`). */
  securityOnly?: boolean;
}

// Most sections show for both personas (operator + owner/moderator); the *content* adapts to role
// (operator god-view vs space-scoped). `operatorOnly` items are filtered out for non-operators.
export const NAV_ITEMS: NavItem[] = [
  { to: "/dashboard", label: "Dashboard", icon: LayoutDashboard },
  { to: "/community", label: "Community", icon: Activity, projectAdminOnly: true },
  { to: "/spaces", label: "Spaces", icon: Layers, projectAdminOnly: true },
  // Operator-only social-analytics dashboards (corporate tier). Hidden unless the deployment wired up
  // the social graph (NEO4J_URI) — mirrors how SettingsPage gates its Social Graph panel.
  ...(SOCIAL_GRAPH_ENABLED ? [{ to: "/social", label: "Social", icon: Share2, operatorOnly: true } as NavItem] : []),
  { to: "/moderation", label: "Moderation", icon: ShieldAlert },
  { to: "/steward", label: "Steward", icon: Scale, stewardOnly: true },
  { to: "/security", label: "Security", icon: ShieldCheck, securityOnly: true },
  { to: "/settings", label: "Settings", icon: Settings },
  { to: "/help", label: "Help", icon: HelpCircle },
];
