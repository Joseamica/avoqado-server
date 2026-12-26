# Permission System Policy — MANDATORY before merging

The Avoqado permission system spans 4 repos (`avoqado-server`, `avoqado-web-dashboard`, `avoqado-tpv`, `avoqado-android`). Drift between
them causes silent 403s, hidden UI, or — worst — accidentally granted access. This document captures the rules and the tooling that prevents
it.

## Source of truth

**`avoqado-server/src/lib/permissions.ts`** is the single source of truth. Three exports matter:

| Export                               | Purpose                                                                  |
| ------------------------------------ | ------------------------------------------------------------------------ |
| `DEFAULT_PERMISSIONS`                | What each `StaffRole` gets out of the box                                |
| `PERMISSION_DEPENDENCIES`            | Implicit deps + namespace aliases (e.g. `tpv-orders:comp → orders:comp`) |
| `INDIVIDUAL_PERMISSIONS_BY_RESOURCE` | Toggles exposed in the dashboard's custom-role editor                    |

A permission is only "real" if it appears in at least one of these.

## 🔴 «Lo que se ve es lo que se guarda» — reglas para todo permiso nuevo (hz:e255fb63:D3, 2-dic-2026)

Un rol guardaba «fábrica + agregados − quitados» y el SERVIDOR volvía a sumar dependencias al evaluar: un permiso que el dueño
quitaba REVIVÍA al guardar otra casilla, y 52 dependencias regalaban permisos de CAMBIAR sin que el dueño los viera marcados. Se
corrige con la LISTA EXACTA (proyecto «Permisos como Square», `docs/proyectos/permisos-como-square.md` del workspace). Para no tener
que arreglarlo otra vez, todo permiso nuevo (o cambio a uno) cumple esto:

1. **Un nombre concreto por acción, y la ruta pide ESE nombre.** Nunca proteger una escritura con un permiso de lectura (exportar,
   reintentar un cobro, liquidar) ni varias acciones con un permiso general (`tpv:command` para bloquear Y borrar): un permiso por
   acción, y el botón del panel, del POS y de la TPV pide el MISMO nombre que su ruta (si el botón pide otro, el dueño ve prendido
   algo que no funciona, o al revés).
2. **Casilla o lista de «fuera del catálogo».** Si el dueño debe poder darlo o quitarlo: `INDIVIDUAL_PERMISSIONS_BY_RESOURCE`. Si
   no (sólo llega por comodín o es de plataforma): `PERMISOS_FUERA_DEL_CATALOGO` en `src/lib/permisosDelRol.ts`. La prueba
   `tests/unit/architecture/lectorUnicoDeRoles.test.ts` falla si una ruta pide un nombre que no esté en ninguno.
3. **Decidir a quién le llega.** En un rol ya guardado como lista exacta, un permiso nuevo empieza APAGADO (salvo «Todos los
   permisos» y los comodines que lo cubran). Si a algunos puestos ya guardados se les debe dar (p. ej. un permiso que se parte de
   otro), una migración de datos IDEMPOTENTE lo decide, para las filas heredadas Y las exactas. Al terminar, actualiza
   `tests/unit/architecture/permisosConocidos.json` (la prueba `catalogoDePermisos.test.ts` falla hasta que lo hagas).
4. **Una dependencia sólo si la acción de verdad no funciona sin la otra**, probado con la ruta o la pantalla que la usa (no «suele
   ir junto»). La dependencia se VE en el editor y se prende o apaga JUNTO con lo que la necesita, con aviso; nunca se suma en
   silencio al evaluar. Si dos permisos «se necesitan entre sí», son uno solo o están mal partidos: arréglalo, no los ates.
5. **Nunca quitar un nombre conocido** (las terminales comparan nombres exactos) ni renombrar a secas: un renombre es nombre nuevo
   + migración de datos que se lo da a quien tenía el viejo (filas heredadas y exactas) + el viejo se queda. El alias en
   `PERMISSION_DEPENDENCIES` (abajo) ya NO alcanza para una lista exacta.
6. **Toda lectura de `VenueRolePermission` pasa por el lector único** (`SELECT_FILA_DE_ROL` + `efectivosDeFila`/`filaConcede`) y
   toda escritura toma `candadoDelPuesto` dentro de su transacción. Lo vigila la misma prueba de arquitectura.
7. **Las apps deciden por PERMISO, no por puesto.** Un candado nuevo del POS o de la TPV usa la lista del servidor; si además exige
   un puesto (un piso a propósito), el editor debe decir qué puestos pueden usar esa casilla.

Un **Conjunto de Permisos** también es lista exacta desde hz:58b9ff48:D2: `evaluatePermissionList` y `resolveStaffVenuePermissions` no
le suman dependencias, y un renombre (regla 5) migra también `PermissionSet.permissions`. El cálculo viejo con dependencias sólo se
pide por nombre (`concedeConDependencias`): filas heredadas y la fábrica de quien otorga.

## Adding a new permission (`resource:action`)

Run through this checklist in order. Don't ship without it.

1. **Catalog** — rule 2 above: add to `INDIVIDUAL_PERMISSIONS_BY_RESOURCE` if the owner must be able to give or take it from the role
   editor; if it only arrives by a wildcard or is platform-only, declare it in `PERMISOS_FUERA_DEL_CATALOGO` instead.
2. **Defaults** — add to `DEFAULT_PERMISSIONS` for at least one role. Without this, nobody (except SUPERADMIN via `*:*`) can satisfy it →
   endpoint dead-on-arrival.
3. **Dependencies** — only if the action really fails without the other permission (rule 4 above): add to
   `PERMISSION_DEPENDENCIES`. It is shown in the role editor and toggled together with what needs it; never silent.
   (Until phase 6 of «Permisos como Square», `PERMISSION_DEPENDENCIES` still feeds the OLD calculation of legacy rows and factory
   roles: changing an existing entry changes what those roles can do today. Measure it with a production snapshot first.)
   The map the role EDITOR will use is `DEPENDENCIAS_DEL_EDITOR` (`src/lib/dependenciasDelEditor.ts`, phase 2): a real new
   dependency goes THERE too (no cycles, no pair a chain already gives; `tests/unit/lib/dependenciasDelEditor.test.ts`).
4. **Backend gate** — use the _exact_ same string in `checkPermission('resource:action')`.
5. **Frontend gate** — same string in `<PermissionGate permission="resource:action">` and `hasPermission('resource:action')` calls.
6. **TPV gate** — same string in `permissionsRepository.hasPermission("resource:action")`.
7. **Android** — for a new gate, use `RoleManager.hasVenuePermission("resource:action", fallbackRoles = …)`: it reads the EFFECTIVE
   permission list the server sends for the venue (custom roles and Permission Sets included); the role set is ONLY a fallback for an
   app that received no list at all (an exact list never arrives empty: an empty one travels as `sin-permisos:ninguno`). Never add a
   new gate that decides by `role in setOf(...)` alone (rule 7). iOS mirrors it in `RoleManager.swift`
   (`hasVenuePermission(_:fallbackRoles:)`) in its turn: note it in its ficha (iOS va después, `../AGENTS.md`).
8. **Audit** — run `npm run audit:permissions` from `avoqado-server`. Must exit 0.

## Renaming a permission

NEVER rename directly (rule 5 above). If only the text shown in the editor changes, keep the identifier and change the label. If the
action really changes name or splits in two:

1. Add the new name (catalog or `PERMISOS_FUERA_DEL_CATALOGO`) and move routes/UI to it in the same commit.
2. In the same change, an IDEMPOTENT data migration gives the new name to every stored role that had the old one — legacy rows
   (`permissions`/`deniedPermissions`) AND exact lists (`exactPermissions`) — and decides what each old operation needs.
3. The old name stays forever (installed terminals compare exact names); test that turning each part off in the editor really
   hides the old button too.

The old trick of a bidirectional alias in `PERMISSION_DEPENDENCIES` does NOT reach an exact list: never rely on it.

## Endpoints with sub-actions (commandType-style)

If your endpoint accepts a `type` / `kind` / `action` field in the body and the permission depends on it (e.g. `POST /tpv-commands` accepts
LOCK, RESTART, WIPE), **do NOT** gate with a single generic `checkPermission('resource:write')`. That's how we ended up with WIPE accessible
to anyone who could LOCK.

Instead, create a per-type middleware:

```typescript
const checkCommandTypePermission = (req, res, next) => {
  const perm = `tpv-commands:${req.body.commandType.toLowerCase()}`
  return checkPermission(perm)(req, res, next)
}

router.post(
  '/venues/:venueId/tpv-commands',
  authenticateTokenMiddleware,
  validateRequest(sendCommandSchema), // validate body BEFORE perm check
  checkCommandTypePermission,
  tpvCommandController.sendCommand,
)
```

## Custom `VenueRolePermission` overrides

The wildcard expansion in `evaluatePermissionList` differs from `hasPermission`:

- `hasPermission(role, customPerms, requiredPerm)` — if the role has a wildcard in defaults (e.g. ADMIN's `tpv:*`), the wildcard check
  `${resource}:*` short-circuits.
- `evaluatePermissionList(effectivePerms, requiredPerm)` — wildcards must be present in the _effective_ list. Custom-role editors save the
  _expanded_ list, so `tpv:*` becomes `[tpv:read, tpv:create, ...]` and `tpv:wipe` is NOT in there → 403.

Practical rule: any new permission you add to the catalog **must** be reachable via either an explicit literal or a wildcard in role
defaults. The audit script catches this automatically (PHANTOM error).

## Android / iOS: two generations of gates (verified 9-oct-2026)

- **New (use this):** `RoleManager.hasVenuePermission(...)` in Android (`core/domain/RoleManager.kt`) and iOS (`RoleManager.swift`) reads the
  effective venue permission list from the server, so custom `VenueRolePermission` overrides ARE honored, with a role-set fallback when
  the list arrives empty.
- **Old (debt):** many getters still use role-string sets (`RoleManager.canCreateProducts = role in setOf("MANAGER", "ADMIN", ...)`), and
  those ignore custom overrides: if a venue denies a default permission, that UI still shows the option.

For the remaining role-set getters:

- Document the role set in code comments (which `DEFAULT_PERMISSIONS` it mirrors).
- The audit script does not cross-check Android string gates against the catalog; it only flags it as informational.
- If you add a new feature to Android, do NOT add a role-set getter: use `hasVenuePermission` (rule 7 above and recipe step 7). The
  existing role-set getters are debt that phase 4 of «Permisos como Square» converts to permissions.

## Automated checks

| Layer                 | Trigger                                         | Command                                                |
| --------------------- | ----------------------------------------------- | ------------------------------------------------------ |
| Local (before commit) | Manual                                          | `npm run audit:permissions` from `avoqado-server/`     |
| Local strict mode     | Pre-PR                                          | `npm run audit:permissions:strict` (fails on WARN too) |
| CI on every PR        | Auto when permissions.ts or routes/\*\* changes | `.github/workflows/permissions-audit.yml`              |
| CI weekly cron        | Monday 09:00 UTC                                | Same workflow with schedule                            |

The script (`scripts/audit-permissions.ts`) also reads `avoqado-web-dashboard` and `avoqado-tpv`, next to the main checkout, even from a
worktree. If one is missing it says so and exits 2; in CI only `avoqado-server` is checked out, so there it only warns and the local run
covers cross-repo drift. It prints which copy it read: the main checkouts can be weeks old. To compare against the matching worktree of the
other repo: `AVQ_DASHBOARD_DIR=<path> AVQ_TPV_DIR=<path> npm run audit:permissions`.

## What the audit catches

| Code                  | Severity | Meaning                                                                                                                           |
| --------------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `PHANTOM`             | ERROR    | Backend `checkPermission('X')` where no non-SUPERADMIN role can satisfy X — endpoint dead for everyone except SUPERADMIN.         |
| `DASHBOARD_PHANTOM`   | ERROR    | Dashboard `<PermissionGate permission="X">` where no role can satisfy X — UI gate always false.                                   |
| `TPV_PHANTOM`         | ERROR    | TPV `hasPermission("X")` where no role can satisfy X.                                                                             |
| `CATALOG_GAP`         | WARN     | Backend uses X but X is missing from `INDIVIDUAL_PERMISSIONS_BY_RESOURCE` — cannot be assigned individually from the role editor. |
| `DASHBOARD_DEAD_GATE` | WARN     | Dashboard gates X but no backend endpoint checks X.                                                                               |
| `TPV_CLIENT_ONLY`     | WARN     | TPV gates X but no backend endpoint enforces it. Defense-in-depth recommended.                                                    |
| `NAME_DRIFT`          | WARN     | Two permissions in the same resource are 1 edit apart (likely typo).                                                              |
| `SUPERADMIN_ONLY`     | WARN     | Only SUPERADMIN can satisfy X (via `*:*`). Add to `SUPERADMIN_ONLY_ALLOWLIST` if intentional.                                     |

## When you find an audit warning

- `CATALOG_GAP` — the route asks for a name the owner cannot assign: give it a checkbox (`INDIVIDUAL_PERMISSIONS_BY_RESOURCE`) or,
  if it must only arrive by a wildcard or is platform-only, declare it in `PERMISOS_FUERA_DEL_CATALOGO` (rule 2).
- `DASHBOARD_DEAD_GATE` — either remove the UI gate (the action it protects doesn't exist server-side) or add the missing backend route.
- `TPV_CLIENT_ONLY` — the server must enforce the same name the TPV button asks for (rule 1). Do NOT add a bridge alias in
  `PERMISSION_DEPENDENCIES`: it only works for legacy rows and factory roles; an exact list does not apply it (a CASHIER could
  see the courtesy button and get a 403).
- `NAME_DRIFT` — confirm both names are intentional. If not, fix it as a rename (section «Renaming a permission» and rule 5): new name
  + idempotent data migration for legacy AND exact rows + the old name stays. Never rely on an alias in `PERMISSION_DEPENDENCIES`.

## History — what motivated this policy

Found during the 2026-05-22 permission audit:

- 2 phantom permissions in backend (`shifts:manage`, `role-permissions:update`) silently blocked ADMIN/OWNER access to legitimate features.
  Mindform PROD affected.
- 3 name drifts (`features:write` vs `features:update`, `tpv-commands:*` vs `tpv:command:*`, `commissions:process_payout` vs
  `commissions:payout`) caused hidden UI buttons and unreachable endpoints. Mindform PROD had inconsistent perms across ADMIN/MANAGER.
- 22 permissions in backend missing from the catalog → couldn't be granted individually.
- 1 cross-repo drift in TPV (`MenuViewModel.kt` checking `orders:comp` instead of the `tpv-orders:comp` name the dashboard uses) → Fatima
  Flores couldn't apply courtesy at Mindform.

All of these would have been caught by `npm run audit:permissions` on the PR that introduced them.
