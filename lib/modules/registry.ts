/**
 * Single place to enable/disable product modules (nav).
 * Re-enable `iam` later by setting enabled: true and restoring routes/AWS code.
 */

export type ModuleId =
  | "costs"
  | "platforms"
  | "secrets"
  | "amplify"
  | "audit"
  | "settings"
  | "iam"
  | "github"
  | "fly"
  | "route53"
  | "vpc";

export type NavIconId =
  | "dashboard"
  | "aws"
  | "secrets"
  | "search"
  | "insights"
  | "amplify"
  | "table"
  | "audit"
  | "shield"
  | "arrowsExchange"
  | "userPlus"
  | "mfa"
  | "github"
  | "playCircle"
  | "listRuns"
  | "gitBranch"
  | "server"
  | "cluster"
  | "fly"
  | "flySecrets"
  | "globe"
  | "network"
  | "costs"
  | "settings";

/** Sub-links under a collapsible nav row (e.g. IAM utilities under Overview). */
export interface NavChildItem {
  href: string;
  label: string;
  icon: NavIconId;
}

export interface NavItemDef {
  href: string;
  label: string;
  icon: NavIconId;
  expandOnly?: boolean;
  /** When set, Sidebar shows count from data resolver */
  badge?: "secretsCount";
  /** When set, Sidebar renders a collapsible group: parent row links to `href`, children nest below */
  children?: NavChildItem[];
}

export interface ModuleNavSection {
  id: ModuleId;
  enabled: boolean;
  /** Legacy; sidebar uses SIDEBAR_SERVICE_GROUPS — keep empty for grouped modules */
  sectionLabel: string;
  items: NavItemDef[];
  /** Render in sidebar footer (e.g. Settings) */
  footer?: boolean;
}

/** Sidebar grouping: optional collapsible AWS shell with hub link + nested modules. */
export type SidebarServiceGroup =
  | { moduleIds: ModuleId[] }
  | {
      collapsible: true;
      headerModuleId: ModuleId;
      moduleIds: ModuleId[];
    };

/**
 * Sidebar hierarchy: grouped sections with vertical rhythm; order is top-to-bottom.
 * AWS is wrapped in a collapsible row (`headerModuleId` hub link + nested `moduleIds`).
 */
export const SIDEBAR_SERVICE_GROUPS: SidebarServiceGroup[] = [
  { moduleIds: ["costs"] },
  {
    collapsible: true,
    headerModuleId: "platforms",
    moduleIds: ["secrets", "amplify", "audit", "iam", "route53", "vpc"],
  },
  { moduleIds: ["github"] },
  { moduleIds: ["fly"] },
];

export const MODULE_NAV: ModuleNavSection[] = [
  {
    id: "costs",
    enabled: true,
    sectionLabel: "",
    items: [{ href: "/costs", label: "Cloud spend", icon: "costs" }],
  },
  {
    id: "platforms",
    enabled: true,
    sectionLabel: "",
    items: [{ href: "/aws", label: "AWS", icon: "aws", expandOnly: true }],
  },
  {
    id: "secrets",
    enabled: true,
    sectionLabel: "",
    items: [
      {
        href: "/secrets",
        label: "Secrets Manager",
        icon: "secrets",
        badge: "secretsCount",
      },
    ],
  },
  {
    id: "amplify",
    enabled: true,
    sectionLabel: "",
    items: [{ href: "/amplify", label: "Amplify", icon: "amplify" }],
  },
  {
    id: "audit",
    enabled: true,
    sectionLabel: "",
    items: [{ href: "/analyzer", label: "Access Analyzer", icon: "audit" }],
  },
  {
    id: "iam",
    enabled: true,
    sectionLabel: "",
    items: [
      {
        href: "/iam",
        label: "IAM",
        icon: "shield",
        children: [
          {
            href: "/iam/cross-account-copy",
            label: "Cross-account copy",
            icon: "arrowsExchange",
          },
          { href: "/iam/create-user", label: "Create user", icon: "userPlus" },
          { href: "/iam/enforce-mfa", label: "Enforce MFA", icon: "mfa" },
        ],
      },
    ],
  },
  {
    id: "route53",
    enabled: true,
    sectionLabel: "",
    items: [
      {
        href: "/route53",
        label: "Route 53",
        icon: "globe",
        children: [
          { href: "/route53/fly-domains", label: "Fly domains", icon: "fly" },
        ],
      },
    ],
  },
  {
    id: "vpc",
    enabled: true,
    sectionLabel: "",
    items: [{ href: "/vpc", label: "VPC", icon: "network" }],
  },
  {
    id: "github",
    enabled: true,
    sectionLabel: "",
    items: [
      {
        href: "/github",
        label: "GitHub",
        icon: "github",
        children: [
          { href: "/github", label: "Actions", icon: "playCircle" },
          { href: "/github/runs", label: "All runs", icon: "listRuns" },
          { href: "/github/workflows", label: "Workflows", icon: "gitBranch" },
          { href: "/github/runner", label: "Runner", icon: "server" },
          { href: "/github/aks", label: "AKS runners", icon: "cluster" },
          { href: "/github/secrets", label: "Secrets", icon: "secrets" },
        ],
      },
    ],
  },
  {
    id: "fly",
    enabled: true,
    sectionLabel: "",
    items: [
      {
        href: "/fly/overview",
        label: "Fly.io",
        icon: "fly",
        children: [
          { href: "/fly/secrets", label: "Secrets", icon: "flySecrets" },
        ],
      },
    ],
  },
  {
    id: "settings",
    enabled: true,
    sectionLabel: "",
    footer: true,
    items: [{ href: "/settings", label: "Settings", icon: "settings" }],
  },
];

export function getEnabledNavSections(): ModuleNavSection[] {
  return MODULE_NAV.filter((m) => m.enabled && !m.footer && m.items.length > 0);
}

export function getFooterNav(): NavItemDef[] {
  const mod = MODULE_NAV.find((m) => m.footer && m.enabled);
  return mod?.items ?? [];
}
