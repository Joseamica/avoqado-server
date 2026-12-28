# Critical Warnings - Always Apply

These patterns prevent the most common bugs. Violating any of these causes production issues.

## authContext (NOT req.user)

```typescript
// CORRECT
const { venueId, userId } = (req as any).authContext
const { venueId, userId: staffId } = (req as any).authContext // rename ok

// WRONG - these don't exist
const { staffId } = (req as any).authContext // undefined!
const user = (req as any).user // undefined!
```

Fields: `{ userId: string, orgId: string, venueId: string, role: StaffRole }` Source: `src/middlewares/authenticateToken.middleware.ts`

## Tenant Isolation

EVERY database query MUST filter by `venueId` or `orgId`. No exceptions.

## 🔴 Campos que una fila completa NO trae (`serverOnlyOmit` en `src/utils/prismaClient.ts`)

`StaffVenue.pin`, las llaves de Google, las ligas del KYC y otros llegan `undefined` si nadie los pide, y TypeScript no avisa. Pídelos por su
nombre: `select: { pin: true }` u `omit: { pin: false }`. Sin pedirlos fallan callados: en un `where`, `undefined` quita la condición; en un
`if`, dice «no tiene PIN» de quien sí tiene.

## Money = Decimal, Never Float — and PESOS 1:1 (NOT cents)

```typescript
amount: new Prisma.Decimal(100.5) // CORRECT
amount: 100.5 // WRONG - precision loss
```

Always use `prisma.$transaction()` for money operations.

### 🔴 Units: the whole platform works in PESOS, major units, 1:1 — `1.00` = one peso

We do **NOT** do the Stripe thing where 1 peso = 100. Internally a peso is literally `1` (`Decimal(x,2)`). Every service, query, MCP tool
I/O, dashboard field and report is in **pesos (major units)**. **Never `* 100` for storage, queries, business logic, or any MCP/API
response.**

**`* 100` (cents / minor units) is allowed ONLY at an external boundary, then immediately back to pesos:**

| Boundary                             | Helper / field                                                                                                                           |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Stripe                               | `toStripeAmount` (`src/services/payments/providers/money.ts`) = `decimal.mul(100).round(0)`                                              |
| Refund service (internal cents)      | `toCents`                                                                                                                                |
| CFDI / fiscal                        | `totalCents`                                                                                                                             |
| MercadoPago · AngelPay · B4BIT       | all cents at the provider call                                                                                                           |
| Accounting ledger                    | `JournalEntry.totalDebitCents` / `JournalLine.debitCents` are cents **internally**; convert **÷100** for any display / MCP output        |
| **Launch campaigns** (Stripe-mirror) | `LaunchCampaign*` columns, `planPricing.constants.ts` and `launchOfferMath.ts` hold cents **internally** — see the named exception below |

### 🔴 The ONE named exception where cents survive past the boundary: launch-campaign offers

`LaunchCampaign.advertisedPriceCents`, `…discountAmountCents`, `…listPriceCentsSnapshot`, every `LaunchCampaignRedemption` amount, and the
constants in `src/services/access/planPricing.constants.ts` are stored and computed in **integer cents**, because each one **is** a Stripe
field (`price.unit_amount`, `coupon.amount_off`) — there is no peso value to round-trip to, and converting would reintroduce the float error
the ledger rule exists to prevent. The public offer payload built by `buildLaunchOfferView` (`…Cents` keys) therefore also carries cents:
**that is deliberate and reviewed — do not "fix" it to pesos.** Two things bound the exception:

1. **The consumer converts for DISPLAY.** Landing, dashboard and superadmin divide by 100 to render. The `…Cents` suffix on every key is
   what makes that impossible to get wrong by accident.
2. 🔴 **MCP tools are NOT part of the exception.** Any launch-campaign MCP tool reports **pesos**, like every other tool — the LLM-facing
   surface has one unit and it is the peso. Convert ÷100 at the tool boundary, exactly as the ledger tools do.

If you find yourself writing `Math.round(amount * 100)` anywhere that is NOT one of those boundaries, it's a bug. Verify money to the cent
with `scripts/mcp-money-reconcile.ts` (MCP totals == DB).

## Webhook Mounting Order

Stripe webhooks MUST mount BEFORE `express.json()` in `src/app.ts`. Raw body required for signature verification.

## Firebase Storage Paths

Always use `buildStoragePath()` from `src/services/storage.service.ts`. Always use `venue.slug` (not `venueId`).

```typescript
const path = buildStoragePath(`venues/${venue.slug}/kyc/${doc}.pdf`)
// "prod/venues/my-venue/kyc/INE.pdf" or "dev/venues/..."
```

## Timezone: Prisma = UTC, Raw SQL = Mexico Local

Local PostgreSQL has `timezone = 'America/Mexico_City'`; **production (Render) runs `timezone = 'UTC'`** (measured with `SHOW timezone` on
2026-09-01). Columns are `timestamp without time zone` in both.

- **Prisma stores REAL UTC** — `new Date()` in JS → UTC in DB (verified: 1:10 PM Mexico → `19:10` in DB)
- **Raw SQL `NOW()`** → stores the SESSION zone's wall clock: Mexico local time on the local DB, UTC in prod — never mix it with
  Prisma-written rows; use `(NOW() AT TIME ZONE 'UTC')` when a manual fix must sit next to Prisma values
- For Prisma date range queries, use `fromZonedTime()` to convert venue-local → UTC:

```typescript
import { fromZonedTime } from 'date-fns-tz'
// Pass a STRING (not new Date(...)) so it is read in the VENUE tz, NOT the Node host tz:
// "Feb 6 Mexico midnight" → 2026-02-06T06:00:00Z (real UTC)
const dayStart = fromZonedTime(`${dateStr}T00:00:00.000`, venueTz)
const dayEnd = fromZonedTime(`${dateStr}T23:59:59.999`, venueTz) // INCLUSIVE end-of-day
```

### 🔴 Raw SQL: a `Date` bind is `timestamptz` — ALWAYS `utcTs` / `utcTsParam` (`src/utils/sqlDates.ts`), never bare or `::timestamp`

Bound bare into `$queryRaw` / `$queryRawUnsafe`, a Date is converted with the SESSION zone before it is compared against our
`timestamp without time zone` columns (which store UTC): the filter shifts **6 hours** wherever the session zone is not UTC — locally
always; in prod only if Render's default ever changes — and `${from}` and `${from}::timestamp` are equally wrong. `utcTs` is
session-independent (proved under both zones in `tests/integration/dashboard/org-stock-date-binds.integration.test.ts`). 🔴 The BUCKET bug
(a single `AT TIME ZONE tz` over a UTC column) is wrong in BOTH environments — that one was live in prod. Audit 2026-09-01: ~90 binds in 25
files (sales reports, settlement to aggregators, the nightly email, **the reservation locks**, the SIM-custody `UPDATE`). Buckets:
`((col AT TIME ZONE 'UTC') AT TIME ZONE tz)` via `localWallClock*` — a SINGLE `AT TIME ZONE tz` reads the UTC value as local and puts a
20:00 sale on the next day. Guard test: `tests/unit/architecture/rawSqlDateBindGuard.test.ts` (a bare bind fails the suite). Details:
`docs/auditorias/2026-09-01-auditoria-binds-fecha-sql-timezone.md`.

### 🔴 A bare `YYYY-MM-DD` is a RUNTIME-TZ trap (real LIVE prod money bug, 2026-06-15)

`parseISO('2026-06-02')`, `new Date('2026-06-02')`, **and even** `fromZonedTime(new Date('2026-06-02T00:00:00'), tz)` all resolve to
**midnight in the Node HOST timezone**, not the venue's. **Prod sets no `TZ` (check Dockerfile/render.yaml — none) → Node runs UTC**, so
`parseISO('2026-06-02')` = jun-2 00:00Z = jun-1 18:00 Mexico → a venue-local day range shifts a WHOLE DAY earlier (income statements / sales
reports wrong). It hides in dev because dev hosts often run `TZ=America/Mexico_City`. This bit `parseDbDateRange` (income statement —
dashboard **and** MCP) and `parseDateRange` (MCP analytics). Fixes: `c41b03d6`, `a8aa70a0`.

**For a venue-local day range, NEVER let the runtime parse a bare date. Use ONE of:**

- `fromZonedTime(\`${date}T00:00:00.000\`, venueTz)`/`…T23:59:59.999` — pass a **STRING** (host-tz-independent). ✅
- `venueStartOfDay(tz, new Date(\`${date}T12:00:00\`))`/`venueEndOfDay(tz, …)` — the **noon anchor** keeps the calendar day under any host
  tz. ✅
- `parseDbDateRange(from, to, venueTz)` (now host-tz-safe) for direct queries; `getVenueChartData()` (`src/mcp/chartData.ts`) for the
  `getChartData` path.

**Verify under prod's tz**, not just yours: run date tests with `TZ=UTC npx jest …`. For money, `scripts/mcp-money-reconcile.ts` proves MCP
totals == DB to the cent. (Setting `TZ=America/Mexico_City` in the deploy is belt-and-suspenders, but the CODE must be host-tz-independent
regardless — never rely on the env.)

- Frontend: dates arrive as UTC → `useVenueDateTime()` or browser locale converts for display
- **NEVER add `timeZone: 'UTC'` to frontend formatting** — displays raw UTC instead of local
- See `memory/datetime-fixes.md` for full reference

## Database Migrations

🔴 La base local `av-db-25` es UNA sola para todas las sesiones (ver `../CLAUDE.md`, sección de la base compartida). Corregido el
9-oct-2026: antes aquí decía «ALWAYS `npx prisma migrate dev`», que contra esa base puede proponer un reset y vaciarla.

```bash
# NEVER contra av-db-25
npx prisma db push
npx prisma migrate dev / migrate reset     # pueden proponer reset con drift y vaciar la base compartida

# SÍ: escribir la migración y aplicarla con deploy
# 1. Carpeta nueva en prisma/migrations con timestamp MAYOR que la última (Prisma aplica por NOMBRE).
#    Escríbela a mano, o genérala contra una base DESECHABLE (createdb av-db-25-<tu-tarea>; imprime y lee la URL antes).
# 2. Confirma que SÓLO la tuya está pendiente (migrate deploy aplica TODO lo pendiente, también lo de otras sesiones).
# 3. Aplica — el prefijo NO es opcional: con USE_RENDER_DB=true, prisma.config.ts apunta a PRODUCCIÓN.
USE_RENDER_DB=false npx prisma migrate deploy
```

Receta completa (consulta de pendientes, checksum, `CONCURRENTLY` de un statement por archivo, nombres de índice): memoria del server
`migracion-a-mano-en-base-compartida`. Nunca edites un `.sql` ya aplicado.

🔴 **Permisos (hz:e255fb63:D3 y hz:a3cf9914:D29): toda fila de `VenueRolePermission` es lista exacta.** El código sólo nombra
`exactPermissions` (en pruebas, `tests/__helpers__/listaExacta.ts`). `permissions`, `deniedPermissions` y `exactSince` son `@ignore` y las
llena la base sola (`SET DEFAULT`), para que el SERVIDOR anterior siga funcionando durante la publicación; se borran en otra publicación.
Una base con filas de antes de la fase 3c (la local, una copia vieja) las convierte con el script de esa fase ANTES de traer este código
(`git show <commit anterior a hz:a3cf9914:D29>:scripts/permisos-f3-migrar-a-lista-exacta.ts`), o su migración `…_agregar` falla sin cambiar
nada.

## 🔴 Sucursal con las ventas apagadas: la BASE niega la venta nueva (hz:ddfcd1d0:D5, 7-dic-2026)

`Venue.salesEnabled = false` (un almacén, o una tienda que el dueño apagó): el disparador `ordenSoloEnSucursalQueVende`
(BEFORE INSERT en `"Order"`) niega toda `Order` con `originSystem = 'AVOQADO'`. La extensión `extensionVentasApagadas`
(`src/utils/ventasApagadas.ts`) lo traduce al mismo 403 `VENUE_SALES_DISABLED` de `assertVenueSalesEnabled`; en la cola sin red
sale REJECTED. Siguen pasando:

- lo que otro sistema ya vendió (`originSystem` ≠ AVOQADO: delivery, POS externo);
- LA orden que la transacción declaró con `declararSinVentaNuevaEnTx(tx, venueId, orderId, motivo)`
  (`src/services/shared/dineroYaRecibido.ts`) justo ANTES del `order.create`: genera antes su id (`cuid()`, v1), declara con él y
  crea la orden con ese `id`. Ninguna otra orden la puede gastar (el disparador compara sucursal e id).
  Sólo dos motivos: `dinero-capturado` (un procesador YA cobró: tarjeta con la evidencia del banco —`tarjetaConEvidenciaDelBanco`,
  nunca el «OFFLINE_APPROVED» del chip— de una terminal autenticada o del aviso firmado de AngelPay, aviso de Stripe o Mercado
  Pago; se registra y, YA registrado el cobro, se llama `avisarDineroEnSucursalSinVentas` con lo que se vio dentro: si se vio
  «prendidas», ella vuelve a leer la sucursal, porque la orden declarada no espera a un apagado en curso) y `devolucion`.

Un camino nuevo que crea una `Order` después de cobrar DEBE declararlo (una vez por orden); uno que crea una venta antes de cobrar
no declara nada. El cobro de un pedido que vendió otro sistema (Rappi con repartidor propio, POS externo) es dinero ya recibido:
el POS lo registra aunque las ventas estén apagadas, con el mismo aviso (`payCashOrder`). El cierre de la máquina de efectivo también
(`venderLoQueCobroLaMaquina`: los billetes ya entraron) declara `dinero-capturado`. Un cobro a una cuenta que ya existe con algo que
declara el propio sistema (efectivo de una venta de Avoqado, saldo de tarjeta de regalo) no inserta `Order`: lo frena
`assertVenueSalesEnabled` en su servicio, después de la salida por llave (un cobro ya guardado se devuelve).
Apagar las ventas (UPDATE de `salesEnabled` a `false`) espera a las ventas en curso de esa sucursal: no lo hagas dentro de una
transacción larga ni junto con un cambio de slug. En READ COMMITTED, con el candado consultivo compartido/exclusivo; en REPEATABLE
READ o SERIALIZABLE, con `FOR SHARE` sobre `VenueSalesSwitch`, la copia del interruptor en su propia fila que escribe SÓLO el
disparador de `Venue` (nunca la escribas desde el código). Así esas transacciones sólo esperan a quien prende o apaga las ventas,
no a quien bloquea la sucursal por otra cosa, y reciben 40001 si el interruptor cambió después de su foto: reintentan con
`withSerializableRetry` o `isRetryableDbError` (no quites ese reintento). En el protocolo con llave (`http-operation.mobile.service.ts`) el 403 se guarda como recibo REJECTED.
Pruebas de integración que siembran órdenes o cobros en una sucursal con las ventas apagadas: siembra con las ventas prendidas y
apágalas después. `Payment` tiene su disparador gemelo (`cobroSoloEnSucursalQueVende`, migración 20261208120000) con las mismas
salidas: otro sistema, devolución y el dinero ya recibido que la transacción declaró.
🔴 **Apagar sólo pasa en una sucursal SIN ESTRENAR (rumbo A, 8-dic).** `updateVenue` apaga (a mano o al volverla almacén) por
`apagarVentasSoloSinEstrenar` (`src/services/venueSalesGuard.ts`): fila de la sucursal tomada y, en la misma transacción, una lectura
`EXISTS` por cada tabla que cuenta como «ya vendió» (órdenes, cobros, caja, turnos, paquetes, tarjetas de regalo, ligas, pagos en
línea, depósitos de reserva, vales, delivery conectado, terminales de cobro `TPV_*`; la tablet del POS, impresoras y KDS no cuentan). Si una tabla nueva guarda una venta o un cobro de la
sucursal sin pasar por `Order`/`Payment`, agrégala a `exigirSucursalSinEstrenar` y a su prueba
(`tests/integration/payments/apagarSoloSucursalSinEstrenar.integration.test.ts`).

🔴 **Candados de fila en dinero e inventario (hz:46220f3c:D1, lote 1).** La base rechaza por sí sola (CHECK), como respaldo de
lo que el código ya valida: un `Payment` con importe o propina negativos que no sea `REFUND` ($0 sí vale),
`reopenedAmount`/`reopenedTipAmount` fuera de 0…lo devuelto o en un pago que no es `REFUND`, `StockBatch.remainingQuantity`
negativo, saldo negativo en `CreditItemBalance`, fondo o conteo negativo en `CashDrawerSession`, `Customer.loyaltyPoints`
negativos, un `StampEvent` `EARN` ≤ 0 o `REVERSAL` > 0, un `RawMaterialMovement` `TRANSFER_OUT` ≥ 0 o `TRANSFER_IN` < 0, un
`JournalLine` que no sea sólo cargo o sólo abono y un `JournalEntry` que no cuadre. Si una función nueva necesita escribir algo
así (p. ej. un pago de ajuste en negativo), primero se cambia el candado con su migración; no se rodea. Y el servicio lo dice
antes en llano (400): un CHECK que truena sale como 500. Lista, razones y lo que a propósito NO lleva candado (devolución en
positivo, restante mayor que la entrada, existencias negativas, total de la cuenta):
`prisma/migrations/20261208130000_candados_de_fila_lote_1_agregar`. Pruebas:
`tests/integration/esquema/candadosDeFilaLote1.integration.test.ts`.

## Schema Map — MANDATORY on EVERY `prisma/schema.prisma` edit

**ANY edit to `prisma/schema.prisma` — fields, enums, indexes, not just new models — MUST end with `npm run schema:map`, and the regenerated
`docs/SCHEMA_MAP.md` goes in the SAME commit as the schema change.** The map lists each model under its domain, with no line numbers or
counts on purpose (they made every pair of branches conflict), so a field, enum or index normally leaves it unchanged. To jump to a model:
`grep -n "^model AccountMapping " prisma/schema.prisma`. CI (`.github/workflows/schema-map.yml`) regenerates on push as a safety net, but
work here often sits in local unpushed commits for days — never leave it to CI to fix it "later".

**Additionally, when you ADD or RENAME a `model Foo {}`:**

1. Open `scripts/generate-schema-map.ts` and add (or re-key) the model name in the `MODEL_TO_DOMAIN` map — pick one of the existing domains,
   grouping it with siblings.
2. Run `npm run schema:map` to regenerate `docs/SCHEMA_MAP.md`.
3. Stage BOTH `scripts/generate-schema-map.ts` AND `docs/SCHEMA_MAP.md` along with the schema change in the SAME commit.

The script fails fast on unclassified models — leaving a new model unmapped breaks `npm run schema:map` for the next person.

**Heuristic for picking the domain**: look at where the model's `@relation` fields point. If it's tightly coupled to `Terminal` /
`TpvCommand` / `AppUpdate` → `Terminals / TPV Fleet`. If it's about `Order` / `Payment` / `MerchantAccount` → `Orders, KDS & Cash` or
`Payments & Fees`. When in doubt, `grep` an existing sibling in `MODEL_TO_DOMAIN` and copy its placement.

## Industry Config: Never Hardcode Client Names

```typescript
if (venue.slug === 'playtelecom') { ... }  // WRONG
// Use configuration-driven patterns instead
```

## Module Validation is Dynamic

The superadmin controller validates modules against the database, NOT a hardcoded list. New modules can be created without code changes.

## Zod Schemas: Spanish Only, No Business Logic

**ALL Zod error messages MUST be in Spanish.** The validation middleware (`src/middlewares/validation.ts`) shows Zod messages directly to
users. English messages appear raw in the UI.

**Zod = shape/format only. Service layer = business rules.** Never validate context-dependent logic in schemas (e.g., password strength that
only applies to new users, not existing users verifying via bcrypt).

```typescript
// ❌ WRONG - English, business logic in schema
password: z.string().min(8, 'Password must be at least 8 characters')

// ✅ CORRECT - Spanish, shape-only in schema
password: z.string().min(1, 'La contraseña es requerida').optional()
// Validate strength in service layer only for new accounts
```

## 🔴 CRITICAL — Two MCPs: keep the CUSTOMER MCP in sync (do NOT confuse them)

Avoqado has **two separate MCP servers**. Confusing them causes branch chaos:

- **Customer MCP** = `src/mcp/` — the customer-facing **product** (Streamable HTTP + OAuth, scoped by `getUserAccess()`), on **`develop`**.
  **New feature tools go HERE**, in `src/mcp/tools/`, registered in `src/mcp/server.ts`.
- **Admin MCP** = `scripts/mcp/` — an **internal** founder-ops tool (stdio), separate, only on `feat/admin-mcp` (unmerged).

**Invariants EVERY customer-MCP tool must honor** (verified to the cent across the suite — don't regress them):

1. **Money in PESOS, 1:1.** Tool inputs and outputs are major units (`150.50` = 150 pesos 50 cents). NEVER cents — see "Money = Decimal …
   PESOS 1:1" above. The ledger tools convert `…Cents` ÷100 before returning.
2. **Dates are VENUE-LOCAL.** Every date filter goes through `getVenueChartData()` (`src/mcp/chartData.ts`),
   `venueStartOfDay`/`venueEndOfDay` (noon anchor), or `parseDbDateRange(from, to, venueTz)` — NEVER a bare `new Date('YYYY-MM-DD')` /
   `parseISO`. See the "bare `YYYY-MM-DD` is a RUNTIME-TZ trap" rule above.
3. **Prove it.** New/changed money tools must pass `scripts/mcp-money-reconcile.ts` (tool totals == DB to the cent).
4. **Writes are SAFE against a vague request.** The MCP is driven by an LLM interpreting fuzzy human asks across ~hundreds of tools — so a
   mutating tool must make an unintended change hard. Required on EVERY write: `guard.requirePermission(...)` (the exact action — the AI can
   never exceed the connected user's role), `guard.venueFilter()` (own venues only), `auditMcpWrite(...)` (reversible trail), and
   **resolve-don't-guess** (ambiguous match → return the candidates and ask, like `adjust_stock`; never pick one). **High-impact or
   hard-to-reverse writes MUST be two-step confirm-gated:** first call returns `{ ok:false, requiresConfirmation:true, … }` with a
   **human-readable preview** (Spanish label + `current → new`, like `configure_reservations`), and only a second call with `confirm:true`
   executes. "High-impact" = money out, plan/billing changes, customer-visible changes (prices, menu availability), bulk effects, or
   anything not trivially reversible. Additive `create_*` and trivially-reversible single-field tweaks MAY execute directly — but when
   unsure, confirm-gate it.

**This rule targets the CUSTOMER MCP (`src/mcp/`).** Whenever you add or change a feature, model, service, endpoint, permission, or any
capability an operator should be able to read (later: act on), add/update the matching tool in `src/mcp/tools/` as part of the SAME change.
A capability not reachable through the customer MCP is unfinished. **Do NOT** add product tools to the admin MCP, and **do NOT** merge
`feat/admin-mcp` into develop just to add a tool.

## 🔴 CRITICAL — Audit every meaningful mutation with ActivityLog

Every **audit-worthy state change MUST write an `ActivityLog` row in the SAME change** — never "later". `ActivityLog` is the platform's
audit trail (who did what, when) and the `/full-testing` flow verifies backend actions against it.

**MUST log (mutations that matter):** create / update / delete of domain entities (Venue, Order, Payment, Staff, VenueFeature, Terminal,
MerchantAccount…), money ops (payments, refunds, settlements, payouts), access / permission changes, **superadmin overrides** (plan
activate/deactivate, grant-trial, adjust-end-date, feature enable/disable), and status changes (KYC, subscription, suspension).

**Do NOT log:** reads / list queries, internal computations, no-ops, or high-frequency events (TPV heartbeats, barcode scans, webhook
retries, request logging) — that bloats the table and adds noise. Audit-worthy mutations only.

```typescript
await prisma.activityLog.create({
  data: {
    action: 'SUPERADMIN_PLAN_DEACTIVATED', // SCREAMING_SNAKE verb describing the action
    entity: 'VenueFeature', // the model touched
    entityId: venueFeature.id,
    staffId: (req as any).authContext.userId, // WHO did it (authContext, NOT req.user)
    venueId, // tenant scope
    data: { featureCode, reason }, // jsonb: relevant context/params
  },
})
```

A mutating endpoint without an `ActivityLog` write is **unfinished** — treat it like permissions and the MCP: kept in lockstep, never an
afterthought. (Backend-only: client repos call the API; `avoqado-server` is what audits.)

### Siloed audit tables → DUAL-WRITE to ActivityLog (lesson: venue audit-log review, 2026-06-16)

Many mutations record their audit ONLY to a domain-specific side table, NOT to `ActivityLog` — so the owner audit trail (which reads
`ActivityLog`) is **blind** to them. When a mutation already writes to a siloed audit/event table, **ALSO `logAction(...)` at the same
spot** (do NOT remove the siloed write — dual-write):

| Mutation                                 | Siloed table (keep)                                        | ALSO log to ActivityLog                            |
| ---------------------------------------- | ---------------------------------------------------------- | -------------------------------------------------- |
| Order comp / void / discount (TPV)       | `OrderAction` (`actionType` COMP/VOID/DISCOUNT)            | `ITEM_COMPED` / `ITEM_VOIDED` / `DISCOUNT_APPLIED` |
| SIM custody assign/accept/reject/collect | `SerializedItemCustodyEvent`                               | `SIM_CUSTODY_<EVENT>`                              |
| Stock receive / adjust / batch           | `RawMaterialMovement` / `InventoryMovement` / `StockBatch` | the receive/adjust/quarantine action               |

- **Stamp `venueId` on org-level events** (e.g. SIM custody items have `venueId: null`) from the item's venue
  (`sellingVenueId ?? registeredFromVenueId ?? venueId`) — the per-venue audit screen filters `where: { venueId }`, so a null venueId is
  invisible there.
- **Thread the actor:** services have no `authContext` — give each an optional `performedBy?: string` (or `staffId?: string`) param and pass
  `authContext.userId` from the controller. Never log `staffId: null` when the actor is known (it kills accountability).
- **`logAction` is fire-and-forget** (`void logAction(...)`, never throws, OUTSIDE any `prisma.$transaction`) — so an audit failure can't
  roll back or break a money/DB op.
- **Skip routine high-volume noise** even if it's technically a mutation: `ORDER_CREATED`, routine `PAYMENT_COMPLETED`, add-item. Log the
  ANOMALIES an owner actually audits — void / comp / discount / refund / cancel / delete / role-or-permission change / cash discrepancy.
