#!/usr/bin/env tsx
/**
 * Permission System Audit
 * =======================
 *
 * Cross-repo consistency checker. Runs in `avoqado-server` and (optionally) reads sibling
 * repos `avoqado-web-dashboard` and `avoqado-tpv` to detect drift between
 * the canonical permission catalog and the actual gates used by clients.
 *
 * What it checks:
 *   ❌ PHANTOM            backend checkPermission('X') where X cannot be satisfied by any role
 *   ❌ TPV PHANTOM        TPV hasPermission('X') where X is not satisfiable
 *   ⚠️  CATALOG GAP        backend uses X but X is missing from INDIVIDUAL_PERMISSIONS_BY_RESOURCE
 *                        (can't be assigned individually from the dashboard role editor)
 *   ⚠️  DEAD UI GATE       dashboard PermissionGate uses X but no backend endpoint checks X
 *   ⚠️  SUPERADMIN-ONLY    backend uses X and only SUPERADMIN (via *:*) can satisfy
 *   ⚠️  NAME DRIFT         two permission strings within Levenshtein distance 1 — likely typo
 *
 * Exit codes:
 *   0 = aligned (no ERRORs; warnings tolerated)
 *   1 = at least one ERROR (PHANTOM or TPV PHANTOM)
 *   2 = audit script itself failed, or a client repo was not found (outside CI)
 *
 * Usage:
 *   npm run audit:permissions                # from avoqado-server
 *   tsx scripts/audit-permissions.ts --strict  # also fail on warnings
 *   tsx scripts/audit-permissions.ts --json    # machine-readable output
 *
 * Client repos are looked up next to the MAIN checkout, also from a worktree (scripts/lib/appsHermanas.ts).
 * AVQ_DASHBOARD_DIR / AVQ_TPV_DIR point at another copy, e.g. the matching worktree of the other repo.
 */

import { execFileSync } from 'child_process'
import * as fs from 'fs'
import * as path from 'path'
import { StaffRole } from '@prisma/client'
import { DEFAULT_PERMISSIONS, hasPermission } from '../src/lib/permissions'
import { carpetaDeLaApp } from './lib/appsHermanas'
import { compareCatalogVenueDefaults } from './lib/auditCatalogPermissionDefaults'

// ────────────────────────────────────────────────────────────────────────────
// Config
// ────────────────────────────────────────────────────────────────────────────

const ROOT = path.resolve(__dirname, '..')

interface ClientRepo {
  name: string
  /** null = no se encontró: se dice, nunca se cuenta como 0 (hz:125405d5:D2) */
  dir: string | null
  scanDir: string
  fileExt: string[]
  patterns: { kind: string; regex: RegExp }[]
}

const AUDITED_CLIENTS: ClientRepo[] = [
  {
    name: 'avoqado-web-dashboard',
    dir: carpetaDeLaApp('avoqado-web-dashboard', ROOT),
    scanDir: 'src',
    fileExt: ['.tsx', '.ts'],
    patterns: [
      { kind: 'PermissionGate', regex: /<PermissionGate[^>]*permission=["']([a-z][a-zA-Z0-9_:.-]+:[a-z][a-zA-Z0-9_-]+)["']/g },
      { kind: 'hasPermission', regex: /hasPermission\(["']([a-z][a-zA-Z0-9_:.-]+:[a-z][a-zA-Z0-9_-]+)["']\)/g },
    ],
  },
  {
    name: 'avoqado-tpv',
    dir: carpetaDeLaApp('avoqado-tpv', ROOT),
    scanDir: 'app/src',
    fileExt: ['.kt'],
    patterns: [{ kind: 'hasPermission', regex: /hasPermission\(["]([a-z][a-zA-Z0-9_:.-]+:[a-z][a-zA-Z0-9_-]+)["]\)/g }],
  },
  // avoqado-android no se revisa: usa nombres de puesto (RoleManager), no la lista de permisos.
]

// Permissions intentionally restricted to SUPERADMIN — silenced from "SUPERADMIN-ONLY" warnings.
const SUPERADMIN_ONLY_ALLOWLIST = new Set<string>([
  // Truly SUPERADMIN-only (system internals, crypto config):
  'system:config',
  'system:manage',
  'system:test',
  'venue-crypto:manage',
  // TODO(tpv-commands): tpv-commands:* endpoints currently gated by a single generic
  // perm that nobody except SUPERADMIN holds. The intended granular checks per
  // commandType (lock/maintenance/restart/wipe/etc.) require a new middleware that
  // infers permission from `req.body.commandType`. Allowlisted here so this audit
  // doesn't block CI while that work is scoped. Remove from allowlist when the
  // granular middleware lands.
  // (7-oct-2026) The three command-LOG reads — GET /tpv-commands, /history and /:commandId — moved to
  // `tpv:command` (what opens the dashboard's «Comandos remotos» panel); they 403'd the OWNER. Pinned in
  // tests/unit/routes/tpvCommands.routes.permissions.test.ts.
  // (hz:58b9ff48:D1) bulk/scheduled/geofence moved to their checkbox (`tpv:command:bulk|schedule|geofence`)
  // plus `tpv:command`; no route asks for `tpv-commands:read|bulk|schedule|geofence` anymore.
  'tpv-commands:write',
  // Fix A1 (audit, spec §10.4 — confused-deputy): creating/linking a delivery channel binds an
  // EXTERNAL Deliverect resource to this venue; the local venueId scoping doesn't prove ownership
  // of that resource. Gated in delivery-channels.routes.ts (POST create + PATCH update when the
  // body touches externalLocationId/externalAccountId) — intentionally NOT in DEFAULT_PERMISSIONS
  // for any role (only SUPERADMIN passes via *:*). Deliberately absent from
  // INDIVIDUAL_PERMISSIONS_BY_RESOURCE too (unlike platform-billing:*) — this route has no parent
  // authorizeRole([SUPERADMIN]) gate, so keeping it out of the catalog is defense-in-depth against
  // the role-editor's privilege-escalation guard (rolePermission.service.ts only blocks granting
  // '*:*'/'system:*', not other SUPERADMIN-only perms).
  'delivery-channels:connect',
  // Platform billing CFDI (Avoqado factura a sus propios clientes) — founder-only back-office,
  // mounted under /api/v1/superadmin/* (authorizeRole([SUPERADMIN])). Intentionally SUPERADMIN-only.
  'platform-billing:view',
  'platform-billing:configure',
  'platform-billing:issue',
  'platform-billing:delete',
])

// Permissions intentionally absent from INDIVIDUAL_PERMISSIONS_BY_RESOURCE.
// Reasons fall into two buckets: (1) SUPERADMIN-only system internals, and
// (2) destructive/financial operations where a default wildcard (`payments:*`,
// `orders:*`, etc.) is the only way to grant access — splitting them off into
// individual toggles would let an admin accidentally assign delete/destroy
// rights to a custom role without realizing what they're doing.
const CATALOG_GAP_ALLOWLIST = new Set<string>([
  // Destructive/financial — intentionally only via wildcard in DEFAULT_PERMISSIONS:
  'payments:delete', // ADMIN+ via `payments:*`. Splitting off would let a custom role
  // delete payments without owning the rest of payments management.
  'payments:update', // Same reasoning.
  'orders:delete',
  'reviews:delete',
  // Sin casilla hasta que exista la función (hz:30cef9bc:D1, 18-dic-2026): nada ejecuta las reglas de programar ni de geovallas.
  // ADMIN+ via `tpv:*`. Vuelven al editor cuando haya ejecutor y pantalla.
  'tpv:command:schedule',
  'tpv:command:geofence',
  'settlements:write', // Confirms settlement incidents (financial reconciliation).
  // ADMIN+ via `settlements:*` is the deliberate floor. If a
  // venue needs more granular control later, split into
  // `settlements:confirm-incident`, `settlements:create-payout`, etc.
  'venues:manage', // Toggles Google OAuth integrations, venue-level config (1280, 1352,
  // 1377, 1510, 1582 in dashboard.routes.ts). ADMIN+ via `venues:*` is
  // the floor — if a client needs IT staff who can configure
  // integrations without full venue management, decompose into
  // `venues:integrations` etc. and add those to the catalog.
  'financialConnections:manage', // Connect/read/disconnect the venue's BANK ACCOUNTS
  // (self-connect, balance lookup). OWNER-only on purpose: it is
  // the ONLY grant in DEFAULT_PERMISSIONS (`financialConnections:*`
  // on OWNER) and the routes say so out loud
  // (dashboard.routes.ts "financialConnections:manage, OWNER-only").
  // Putting it in the catalog would let an OWNER delegate bank-account
  // linking to a custom role — a deliberate product decision, not a
  // catalog omission. If that delegation is ever wanted, drop this
  // line and add it to INDIVIDUAL_PERMISSIONS_BY_RESOURCE instead.
])

const ARG_STRICT = process.argv.includes('--strict')
const ARG_JSON = process.argv.includes('--json')

// ────────────────────────────────────────────────────────────────────────────
// Helpers
// ────────────────────────────────────────────────────────────────────────────

// Lo que sale en una prueba no es una puerta de la app.
const CARPETAS_APARTE = new Set(['node_modules', 'build', 'dist', 'test', 'androidTest', '__tests__'])

function walkDir(dir: string, ext: string[], cb: (file: string) => void): void {
  if (!fs.existsSync(dir)) return
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || CARPETAS_APARTE.has(entry.name)) {
      continue
    }
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walkDir(full, ext, cb)
    else if (ext.some(e => entry.name.endsWith(e))) cb(full)
  }
}

function levenshtein(a: string, b: string): number {
  const m = a.length
  const n = b.length
  if (Math.abs(m - n) > 2) return 99 // early prune
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0))
  for (let i = 0; i <= m; i++) dp[i][0] = i
  for (let j = 0; j <= n; j++) dp[0][j] = j
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost)
    }
  }
  return dp[m][n]
}

// ────────────────────────────────────────────────────────────────────────────
// Extraction
// ────────────────────────────────────────────────────────────────────────────

interface PermUsage {
  perm: string
  location: string
  kind: string
}

function extractBackendGates(): PermUsage[] {
  const usages: PermUsage[] = []
  walkDir(path.join(ROOT, 'src/routes'), ['.ts'], file => {
    const content = fs.readFileSync(file, 'utf8')
    const matches = content.matchAll(/checkPermission\(['"`]([a-z][a-zA-Z0-9_:.-]+:[a-z][a-zA-Z0-9_-]+)['"`]\s*[,)]/g)
    for (const m of matches) {
      usages.push({ perm: m[1], location: path.relative(ROOT, file), kind: 'checkPermission' })
    }
    for (const m of content.matchAll(/checkTodosLosPermisos\(\s*\[([^\]]+)\]/g)) {
      for (const p of m[1].matchAll(/['"`]([^'"`]+)['"`]/g)) {
        usages.push({ perm: p[1], location: path.relative(ROOT, file), kind: 'checkTodosLosPermisos' })
      }
    }
  })
  return usages
}

function extractCatalog(): {
  individual: Set<string>
  defaults: Map<StaffRole, string[]>
  dependencyKeys: Set<string>
  dependencies: Map<string, string[]>
} {
  const permissionsSrc = fs.readFileSync(path.join(ROOT, 'src/lib/permissions.ts'), 'utf8')

  const catalogMatch = permissionsSrc.match(/INDIVIDUAL_PERMISSIONS_BY_RESOURCE[^=]*=\s*\{([\s\S]+?)\n\}/)
  if (!catalogMatch) {
    console.error('FATAL: Could not parse INDIVIDUAL_PERMISSIONS_BY_RESOURCE from permissions.ts')
    process.exit(2)
  }
  const individual = new Set<string>(Array.from(catalogMatch[1].matchAll(/'([a-z][a-zA-Z0-9_:.-]+:[a-z][a-zA-Z0-9_-]+)'/g)).map(m => m[1]))

  // PERMISSION_DEPENDENCIES — full map of `'X': ['Y', 'Z']` entries. Two uses:
  //  1. `dependencyKeys` set silences TPV_CLIENT_ONLY when a bridge exists.
  //  2. `dependencies` map enables reachability check: a perm P missing from the
  //     catalog is still grantable via the editor if some catalog perm K has P
  //     in K's dependency expansion (e.g. assigning `features:update` from the
  //     catalog gives the user `features:write` too via the bidirectional alias).
  const depsMatch = permissionsSrc.match(/PERMISSION_DEPENDENCIES[^=]*=\s*\{([\s\S]+?)\n\}/)
  const dependencyKeys = new Set<string>()
  const dependencies = new Map<string, string[]>()
  if (depsMatch) {
    // Parse `'key:name': ['val1', 'val2', ...],` — the array may span SEVERAL lines
    // (most entries in permissions.ts are multi-line, one dep per line with a comment).
    // Parsing only single-line entries made ~40 real bridges invisible to the audit and
    // produced false TPV_CLIENT_ONLY warnings for perms that DO have a bridge
    // (`shifts:create` → `tpv-shifts:create`, 2026-08-17).
    const entry = /^[ \t]*'([a-z][a-zA-Z0-9_:.-]+:[a-z][a-zA-Z0-9_-]+)'\s*:\s*\[([\s\S]*?)\]/gm
    for (const m of depsMatch[1].matchAll(entry)) {
      const key = m[1]
      const values = Array.from(m[2].matchAll(/'([a-z][a-zA-Z0-9_:.-]+:[a-z][a-zA-Z0-9_-]+)'/g)).map(v => v[1])
      dependencyKeys.add(key)
      dependencies.set(key, values)
    }
  }

  const defaultsMap = new Map<StaffRole, string[]>()
  for (const role of Object.keys(DEFAULT_PERMISSIONS) as StaffRole[]) {
    defaultsMap.set(role, DEFAULT_PERMISSIONS[role])
  }
  return { individual, defaults: defaultsMap, dependencyKeys, dependencies }
}

/**
 * Returns true if `perm` is assignable from the dashboard role editor either
 * directly (it's listed in INDIVIDUAL_PERMISSIONS_BY_RESOURCE) or indirectly
 * via a PERMISSION_DEPENDENCIES alias from some catalog entry that expands to
 * include it (e.g. `features:update` in catalog has alias deps to
 * `features:write`, so assigning `features:update` grants both).
 */
function isAssignableFromCatalog(perm: string, catalog: Set<string>, dependencies: Map<string, string[]>): boolean {
  if (catalog.has(perm)) return true
  for (const [key, values] of dependencies) {
    if (catalog.has(key) && values.includes(perm)) return true
  }
  return false
}

/**
 * Strip JSDoc / block comments + line comments from a source file before scanning.
 * Without this, `<PermissionGate permission="analytics:export">` inside a JSDoc-style
 * example block gets scraped as a real gate → false-positive DASHBOARD_DEAD_GATE.
 */
function stripComments(src: string): string {
  // Remove /* ... */ blocks (including JSDoc /** ... */)
  let out = src.replace(/\/\*[\s\S]*?\*\//g, '')
  // Remove // line comments
  out = out.replace(/(^|[^:])\/\/[^\n]*/g, '$1')
  return out
}

function extractClientGates(client: ClientRepo): PermUsage[] {
  const usages: PermUsage[] = []
  const { dir } = client
  if (!dir) return usages
  walkDir(path.join(dir, client.scanDir), client.fileExt, file => {
    const raw = fs.readFileSync(file, 'utf8')
    // Strip comments before scanning so JSDoc examples like
    //   /** Usage: <PermissionGate permission="analytics:export">...*\/
    // don't get reported as a real gate.
    const content = stripComments(raw)
    for (const { kind, regex } of client.patterns) {
      for (const m of content.matchAll(regex)) {
        usages.push({
          perm: m[1],
          location: `${client.name}:${path.relative(dir, file)}`,
          kind,
        })
      }
    }
  })
  // Una carpeta sin una sola puerta no es la app: contarla como revisada sería el mismo verde falso.
  if (usages.length === 0) client.dir = null
  return usages
}

// ────────────────────────────────────────────────────────────────────────────
// Issue model + reporters
// ────────────────────────────────────────────────────────────────────────────

type Severity = 'ERROR' | 'WARN'
interface Issue {
  severity: Severity
  code: string
  perm: string
  message: string
  occurrences?: string[]
}

/** Qué copia de cada app se leyó: la carpeta principal puede ir semanas atrás de su base. */
function copiaLeida({ dir }: ClientRepo): string {
  if (!dir) return 'NO REVISADA: no la encontré'
  try {
    const commit = execFileSync('git', ['-C', dir, 'log', '-1', '--format=%h del %cs'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    return `${dir} (${commit.trim()})`
  } catch {
    return dir
  }
}

function reportText(issues: Issue[], stats: Record<string, number>): void {
  console.log(`\n┌─ Permission System Audit ─────────────────────────────────`)
  console.log(`│ Backend gates:     ${stats.backend}`)
  console.log(`│ Catalog entries:   ${stats.individual}`)
  const [dashboard, tpv] = AUDITED_CLIENTS
  console.log(`│ Dashboard gates:   ${dashboard.dir ? stats.dashboard : '—'} · ${copiaLeida(dashboard)}`)
  console.log(`│ TPV gates:         ${tpv.dir ? stats.tpv : '—'} · ${copiaLeida(tpv)}`)
  console.log(`│ Roles in defaults: ${stats.roles}`)
  console.log(`└───────────────────────────────────────────────────────────\n`)

  const errors = issues.filter(i => i.severity === 'ERROR')
  const warns = issues.filter(i => i.severity === 'WARN')

  if (errors.length === 0 && warns.length === 0) {
    const faltan = AUDITED_CLIENTS.filter(c => !c.dir).map(c => c.name)
    console.log(
      faltan.length
        ? `⚠️  Sin problemas en el servidor, pero NO se revisó: ${faltan.join(', ')}.`
        : '✅ No issues found — permission system fully aligned.',
    )
    return
  }

  if (errors.length > 0) {
    console.log(`❌ ${errors.length} ERROR${errors.length === 1 ? '' : 'S'}:`)
    for (const e of errors) {
      console.log(`  [${e.code}] ${e.perm}`)
      console.log(`         ${e.message}`)
      if (e.occurrences) [...new Set(e.occurrences)].slice(0, 3).forEach(o => console.log(`         • ${o}`))
    }
    console.log()
  }

  if (warns.length > 0) {
    console.log(`⚠️  ${warns.length} WARNING${warns.length === 1 ? '' : 'S'}:`)
    for (const w of warns) {
      console.log(`  [${w.code}] ${w.perm}`)
      console.log(`         ${w.message}`)
      if (w.occurrences) [...new Set(w.occurrences)].slice(0, 3).forEach(o => console.log(`         • ${o}`))
    }
    console.log()
  }
}

function reportJson(issues: Issue[], stats: Record<string, number>): void {
  console.log(JSON.stringify({ stats, noRevisadas: AUDITED_CLIENTS.filter(c => !c.dir).map(c => c.name), issues }, null, 2))
}

// ────────────────────────────────────────────────────────────────────────────
// Main
// ────────────────────────────────────────────────────────────────────────────

function main(): void {
  const backendUsages = extractBackendGates()
  const { individual: catalogIndividual, dependencyKeys, dependencies } = extractCatalog()

  const dashboardUsages = extractClientGates(AUDITED_CLIENTS[0])
  const tpvUsages = extractClientGates(AUDITED_CLIENTS[1])

  const allRoles = Object.keys(DEFAULT_PERMISSIONS) as StaffRole[]
  const backendPermsByName = new Map<string, PermUsage[]>()
  for (const u of backendUsages) {
    if (!backendPermsByName.has(u.perm)) backendPermsByName.set(u.perm, [])
    backendPermsByName.get(u.perm)!.push(u)
  }
  const backendPermsSet = new Set(backendPermsByName.keys())
  const dashboardPermsSet = new Set(dashboardUsages.map(u => u.perm))
  const tpvPermsSet = new Set(tpvUsages.map(u => u.perm))

  const issues: Issue[] = []

  // H1 venue defaults are a cross-repo authority, not merely UI gate names.
  // Compare the exact role matrix when the optional dashboard sibling exists.
  //
  // The GENERATED artifact holds the data: `defaultPermissions.ts` stopped being a
  // hand-written map and became a re-export of it. Reading the shim parses zero roles,
  // which the comparator can't tell apart from "the dashboard dropped every grant" —
  // that's how this check spent time reporting 7 precise, confident, WRONG drifts while
  // the generated file had the matrix exactly right. Keep the legacy path as a fallback
  // for checkouts predating the generator.
  const dashboardDefaultsPath = [
    'src/lib/permissions/generated/defaultPermissions.generated.ts',
    'src/lib/permissions/defaultPermissions.ts',
  ]
    .map(relative => path.join(AUDITED_CLIENTS[0].dir ?? '', relative))
    .find(candidate => fs.existsSync(candidate))

  if (dashboardDefaultsPath) {
    const dashboardDefaultsSource = fs.readFileSync(dashboardDefaultsPath, 'utf8')
    const drift = compareCatalogVenueDefaults(DEFAULT_PERMISSIONS as unknown as Record<string, readonly string[]>, dashboardDefaultsSource)
    for (const item of drift) {
      issues.push({
        severity: 'ERROR',
        code: item.code,
        perm: item.code === 'DASHBOARD_DEFAULTS_UNPARSEABLE' ? dashboardDefaultsPath : `${item.permission}@${item.role}`,
        message:
          item.code === 'DASHBOARD_DEFAULTS_UNPARSEABLE'
            ? 'Found no role blocks in the dashboard defaults file — this audit cannot tell "unreadable" from "everything drifted", so it refuses to guess. The file moved or changed shape: point this check at whichever file now holds the literal role → permissions map.'
            : `Expected direct default=${item.expected}, found ${item.actual}. Server and dashboard must mirror the frozen H1 role matrix.`,
      })
    }
  }

  // ── Check 1: every backend perm satisfiable by a non-SUPERADMIN role
  // SUPERADMIN always passes via *:* short-circuit, so we exclude them when looking
  // for "phantom" permissions (strings that don't exist in catalog/defaults/deps —
  // they only pass for SUPERADMIN because of the wildcard, not because anyone has
  // them literally). This is exactly the bug we shipped with `shifts:manage` and
  // `role-permissions:update`.
  const nonSARoles = allRoles.filter(r => r !== 'SUPERADMIN')
  for (const [perm, occurrences] of backendPermsByName) {
    const grantingNonSA = nonSARoles.filter(r => hasPermission(r, null, perm))
    if (grantingNonSA.length === 0) {
      if (SUPERADMIN_ONLY_ALLOWLIST.has(perm)) {
        // Intentionally SUPERADMIN-only — silent.
        continue
      }
      issues.push({
        severity: 'ERROR',
        code: 'PHANTOM',
        perm,
        message: `Backend checks this permission but NO non-SUPERADMIN role can satisfy it (only SUPERADMIN passes via *:* short-circuit). Either add to DEFAULT_PERMISSIONS for at least one role, fix the string, or add to SUPERADMIN_ONLY_ALLOWLIST if intentional.`,
        occurrences: occurrences.map(o => o.location),
      })
    }
  }

  // ── Check 2: every backend perm assignable from the role editor
  // A perm is "assignable" if it's literally in the catalog OR a catalog entry
  // has it in its PERMISSION_DEPENDENCIES expansion (alias path). Silenced
  // categories: SUPERADMIN-only (intentionally no toggle) and explicit allowlist.
  for (const perm of backendPermsSet) {
    if (isAssignableFromCatalog(perm, catalogIndividual, dependencies)) continue
    if (CATALOG_GAP_ALLOWLIST.has(perm)) continue
    if (SUPERADMIN_ONLY_ALLOWLIST.has(perm)) continue

    issues.push({
      severity: 'WARN',
      code: 'CATALOG_GAP',
      perm,
      message: `Backend checks this but it cannot be assigned from the role editor — neither in INDIVIDUAL_PERMISSIONS_BY_RESOURCE directly nor reachable via PERMISSION_DEPENDENCIES alias from a catalog entry. Add it to the catalog, add an alias to an existing catalog entry, or add to CATALOG_GAP_ALLOWLIST.`,
    })
  }

  // ── Check 3: dashboard PermissionGate strings backed by backend
  for (const perm of dashboardPermsSet) {
    if (!backendPermsSet.has(perm)) {
      // OK if at least some role can satisfy via dependencies (some gates are pure UI)
      const grantingRoles = allRoles.filter(r => hasPermission(r, null, perm))
      if (grantingRoles.length === 0) {
        issues.push({
          severity: 'ERROR',
          code: 'DASHBOARD_PHANTOM',
          perm,
          message: `Dashboard gate references a permission no role can satisfy. Likely a typo or stale string.`,
          occurrences: dashboardUsages
            .filter(u => u.perm === perm)
            .map(u => u.location)
            .slice(0, 3),
        })
      } else {
        issues.push({
          severity: 'WARN',
          code: 'DASHBOARD_DEAD_GATE',
          perm,
          message: `Dashboard gates this but no backend endpoint checks it. Either gate-only UI by design, or backend gate missing.`,
          occurrences: dashboardUsages
            .filter(u => u.perm === perm)
            .map(u => u.location)
            .slice(0, 3),
        })
      }
    }
  }

  // ── Check 4: TPV hasPermission strings backed by backend AND satisfiable
  for (const perm of tpvPermsSet) {
    const grantingRoles = allRoles.filter(r => hasPermission(r, null, perm))
    if (grantingRoles.length === 0) {
      issues.push({
        severity: 'ERROR',
        code: 'TPV_PHANTOM',
        perm,
        message: `TPV client checks this permission but no role can satisfy it.`,
        occurrences: tpvUsages
          .filter(u => u.perm === perm)
          .map(u => u.location)
          .slice(0, 3),
      })
    } else if (!backendPermsSet.has(perm)) {
      // If perm is a key in PERMISSION_DEPENDENCIES, the developer wired up an
      // intentional bridge (e.g. `tpv-orders:comp` → `orders:comp`). Don't warn —
      // the bridge IS the contract.
      if (dependencyKeys.has(perm)) continue

      // No bridge: TPV gates client-side but nothing on the backend honors the
      // same name and nothing in deps expands to it. Either add a bridge or
      // tighten the backend gate to match the client's expectation.
      issues.push({
        severity: 'WARN',
        code: 'TPV_CLIENT_ONLY',
        perm,
        message: `TPV gates this client-side but no backend endpoint checks the same name and no PERMISSION_DEPENDENCIES bridge exists. Add a bridge (e.g. tpv-orders:comp → orders:comp) or wire the backend gate to the same string.`,
        occurrences: tpvUsages
          .filter(u => u.perm === perm)
          .map(u => u.location)
          .slice(0, 3),
      })
    }
  }

  // ── Check 5: name drift (Levenshtein) across all known permissions
  const allKnown = new Set<string>([...backendPermsSet, ...catalogIndividual, ...dashboardPermsSet, ...tpvPermsSet])
  const knownList = [...allKnown].sort()
  const driftSeen = new Set<string>()
  for (let i = 0; i < knownList.length; i++) {
    for (let j = i + 1; j < knownList.length; j++) {
      const a = knownList[i]
      const b = knownList[j]
      const dKey = `${a}|${b}`
      if (driftSeen.has(dKey)) continue
      driftSeen.add(dKey)
      // Only flag same resource (left of colon) — different resources with similar names are coincidence
      if (a.split(':')[0] !== b.split(':')[0]) continue
      const d = levenshtein(a, b)
      if (d > 0 && d <= 1) {
        issues.push({
          severity: 'WARN',
          code: 'NAME_DRIFT',
          perm: `${a} ⇄ ${b}`,
          message: `Permission names are 1 edit apart and share a resource — likely typo. Confirm both are intentional.`,
        })
      }
    }
  }

  const stats = {
    backend: backendPermsSet.size,
    individual: catalogIndividual.size,
    dashboard: dashboardPermsSet.size,
    tpv: tpvPermsSet.size,
    roles: allRoles.length,
  }

  if (ARG_JSON) reportJson(issues, stats)
  else reportText(issues, stats)

  const hasErrors = issues.some(i => i.severity === 'ERROR')
  const hasWarns = issues.some(i => i.severity === 'WARN')
  if (hasErrors) process.exit(1)
  if (ARG_STRICT && hasWarns) process.exit(1)
  // En el CI sólo está el servidor. En una Mac, una app que falta es una revisión a medias, no un verde.
  if (!process.env.CI && AUDITED_CLIENTS.some(c => !c.dir)) {
    console.error('✖ Faltó revisar una app. Apunta AVQ_DASHBOARD_DIR o AVQ_TPV_DIR a su carpeta.')
    process.exit(2)
  }
  process.exit(0)
}

main()
