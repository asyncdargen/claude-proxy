// Client-side mirror of the backend role rules (service: access/EffectiveAccess.kt → AccessRules),
// so the role and user dialogs can show what an unsaved change would grant. The server stays the
// authority: what it enforces is GET /api/users/{id}/access.
import type { LimitKindKey, RoleDto, RoleLimits } from './api';
import { t } from './i18n';

// The total comes first: it is the one an admin usually wants; the per-source ones narrow it further.
export const LIMIT_KINDS: { key: LimitKindKey; field: keyof RoleLimits; label: string; hint: string }[] = [
  { key: 'total', field: 'dailyTotalCostLimit', label: 'Total (all sources)', hint: 'proxy + routing + chat combined' },
  { key: 'proxy', field: 'dailyCostLimit', label: 'Claude Code proxy', hint: 'cxp_ tokens' },
  { key: 'routing', field: 'dailyRoutingCostLimit', label: 'API routing', hint: 'OpenAI/Anthropic gateways' },
  { key: 'chat', field: 'dailyChatCostLimit', label: 'Built-in chat', hint: 'chat page' },
];

export const NO_LIMITS: RoleLimits = { dailyCostLimit: null, dailyRoutingCostLimit: null, dailyChatCostLimit: null, dailyTotalCostLimit: null };

/** A role reduced to its own settings — what the rules walk. */
export interface RoleNode {
  id: number; name: string; rank: number; permissions: string[]; parents: number[];
  allGroups: boolean; groups: number[]; limits: RoleLimits;
}

export function toNode(r: RoleDto): RoleNode {
  return {
    id: r.id, name: r.name, rank: r.rank ?? 0, permissions: r.permissions, parents: r.parents ?? [],
    allGroups: !!r.allGroups, groups: r.groups ?? [], limits: r.limits ?? NO_LIMITS,
  };
}

const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
/** Highest rank first, then name — the backend's order. */
export const byRank = (a: { rank?: number; name: string; id: number }, b: { rank?: number; name: string; id: number }) =>
  (b.rank ?? 0) - (a.rank ?? 0) || cmp(a.name, b.name) || a.id - b.id;

/** [start] and its ancestors, breadth first (nearest first); cycle-safe. */
export function ancestry(start: RoleNode, byId: Map<number, RoleNode>): RoleNode[] {
  const out: RoleNode[] = [];
  const seen = new Set<number>();
  let level = [start];
  while (level.length) {
    const fresh = level.filter((n) => !seen.has(n.id) && (seen.add(n.id), true)).sort(byRank);
    out.push(...fresh);
    level = fresh.flatMap((n) => n.parents.map((id) => byId.get(id)).filter((x): x is RoleNode => !!x));
  }
  return out;
}

/** True if [roleId] inheriting from [parentId] would close a loop. */
export function wouldCycle(roleId: number, parentId: number, byId: Map<number, RoleNode>): boolean {
  if (roleId === parentId) return true;
  const p = byId.get(parentId);
  return !!p && ancestry(p, byId).some((n) => n.id === roleId);
}

export interface RoleEffective {
  permissions: Map<string, string>;
  groups: Map<number, string>;
  allGroupsFrom: string | null;
  limits: Partial<Record<LimitKindKey, { value: number; from: string }>>;
}

export function roleEffective(start: RoleNode, byId: Map<number, RoleNode>): RoleEffective {
  const res: RoleEffective = { permissions: new Map(), groups: new Map(), allGroupsFrom: null, limits: {} };
  for (const n of ancestry(start, byId)) {
    n.permissions.forEach((p) => { if (!res.permissions.has(p)) res.permissions.set(p, n.name); });
    n.groups.forEach((g) => { if (!res.groups.has(g)) res.groups.set(g, n.name); });
    if (res.allGroupsFrom == null && (n.allGroups || n.permissions.includes('ADMIN'))) res.allGroupsFrom = n.name;
    LIMIT_KINDS.forEach(({ key, field }) => {
      const v = n.limits[field];
      if (v != null && !res.limits[key]) res.limits[key] = { value: v, from: n.name };
    });
  }
  return res;
}

/**
 * What a role inherits from its parents (its own settings excluded), for the role dialog's locked
 * rows. [draft] is the role as currently edited (unsaved parents included).
 */
export function inheritedByRole(draft: RoleNode, roles: RoleDto[]): RoleEffective {
  const byId = new Map(roles.map((r) => [r.id, toNode(r)]));
  const bare: RoleNode = { ...draft, permissions: [], groups: [], allGroups: false, limits: NO_LIMITS };
  byId.set(draft.id, bare);
  return roleEffective(bare, byId);
}

export interface LimitResolution { value: number | null; source: 'user' | 'role' | 'none'; role?: string; via?: string }

export interface ResolvedAccess {
  roles: RoleNode[];
  /** Every granted permission → its sources ("user", "manager", "base via manager"). */
  permissions: Map<string, string[]>;
  /** Only what the roles grant — the user dialog locks these rows. */
  fromRoles: Map<string, string[]>;
  admin: boolean;
  allGroupsSource: string | null;
  groups: Map<number, string[]>;
  groupsFromRoles: Map<number, string[]>;
  limits: Record<LimitKindKey, LimitResolution>;
}

/**
 * The user rules: permissions and groups are unions over roles (with inheritance) and the user's
 * own grants; each limit is the user's own value, else the highest-ranked role's (its own, else its
 * nearest ancestor's), else none.
 */
export function resolveUser(
  roles: RoleDto[], selected: string[], extraPermissions: string[], extraGroups: number[], individual: RoleLimits,
): ResolvedAccess {
  const byId = new Map(roles.map((r) => [r.id, toNode(r)]));
  const assigned = roles.filter((r) => selected.includes(r.name)).map(toNode).sort(byRank);
  const add = <K,>(m: Map<K, string[]>, k: K, s: string) => m.set(k, [...(m.get(k) ?? []), s]);
  const permissions = new Map<string, string[]>();
  const fromRoles = new Map<string, string[]>();
  const groups = new Map<number, string[]>();
  const groupsFromRoles = new Map<number, string[]>();
  let allGroupsSource: string | null = null;
  const limits = {} as Record<LimitKindKey, LimitResolution>;

  extraPermissions.forEach((p) => add(permissions, p, 'individual'));
  extraGroups.forEach((g) => add(groups, g, 'individual'));
  LIMIT_KINDS.forEach(({ key, field }) => { if (individual[field] != null) limits[key] = { value: individual[field], source: 'user' }; });

  const label = (origin: string, via: RoleNode) => (origin === via.name ? origin : t('{origin} via {role}', { origin, role: via.name }));
  for (const r of assigned) {
    const eff = roleEffective(r, byId);
    eff.permissions.forEach((origin, p) => { add(permissions, p, label(origin, r)); add(fromRoles, p, label(origin, r)); });
    eff.groups.forEach((origin, g) => { add(groups, g, label(origin, r)); add(groupsFromRoles, g, label(origin, r)); });
    if (allGroupsSource == null && eff.allGroupsFrom) allGroupsSource = label(eff.allGroupsFrom, r);
    LIMIT_KINDS.forEach(({ key }) => {
      const l = eff.limits[key];
      if (l && !limits[key]) limits[key] = { value: l.value, source: 'role', role: l.from, via: l.from === r.name ? undefined : r.name };
    });
  }
  if (allGroupsSource == null && extraPermissions.includes('ADMIN')) allGroupsSource = 'individual';
  LIMIT_KINDS.forEach(({ key }) => { if (!limits[key]) limits[key] = { value: null, source: 'none' }; });
  return {
    roles: assigned, permissions, fromRoles, admin: permissions.has('ADMIN'), allGroupsSource, groups, groupsFromRoles, limits,
  };
}

export function describeLimit(l: LimitResolution, fmt: (n: number) => string): string {
  if (l.value == null) return t('no limit');
  if (l.source === 'user') return t('{amount}/day · individual', { amount: fmt(l.value) });
  return l.via ? t('{amount}/day · from {role} via {via}', { amount: fmt(l.value), role: l.role!, via: l.via })
    : t('{amount}/day · from {role}', { amount: fmt(l.value), role: l.role! });
}
