import type { LucideIcon } from 'lucide-react';
import { Boxes, KeyRound, LayoutDashboard, ScrollText, Server, Settings } from 'lucide-react';

export interface NavItem {
  to: string;
  label: string;
  short: string;
  icon: LucideIcon;
  description: string;
}

export const NAV_ITEMS: NavItem[] = [
  {
    to: '/dashboard/overview',
    label: 'Overview',
    short: 'Overview',
    icon: LayoutDashboard,
    description: 'Traffic, health and live activity',
  },
  {
    to: '/dashboard/keys',
    label: 'API Keys',
    short: 'Keys',
    icon: KeyRound,
    description: 'Gateway credentials for your clients',
  },
  {
    to: '/dashboard/providers',
    label: 'Providers',
    short: 'Providers',
    icon: Server,
    description: 'Upstream endpoints, priorities and failover',
  },
  {
    to: '/dashboard/models',
    label: 'Models',
    short: 'Models',
    icon: Boxes,
    description: 'Model catalog, capabilities and reasoning',
  },
  {
    to: '/dashboard/logs',
    label: 'Logs',
    short: 'Logs',
    icon: ScrollText,
    description: 'Every request, attempt and error',
  },
  {
    to: '/dashboard/settings',
    label: 'Settings',
    short: 'Settings',
    icon: Settings,
    description: 'Routing, retention, security and diagnostics',
  },
];

export function navItemForPath(pathname: string): NavItem | undefined {
  return NAV_ITEMS.find((item) => pathname === item.to || pathname.startsWith(`${item.to}/`));
}