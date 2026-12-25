import { Request, Response, NextFunction } from 'express'
import { OrgRole, StaffRole, PermissionSet, Prisma } from '@prisma/client'
import { evaluatePermissionList } from '@/lib/permissions'
import { SELECT_FILA_DE_ROL, filaConcede, type FilaDeRol } from '@/lib/permisosDelRol'
import logger from '@/config/logger'
import prisma from '@/utils/prismaClient'
import { enrichContext, getContext } from '@/observability/executionContext'
import { getVenueName } from '@/observability/venueNames'
import { logAction } from '@/services/dashboard/activity-log.service'
import { consumePermissionOverride, isManagerPinOverrideEnabled } from '@/services/mobile/permission-override.mobile.service'
import { esDemoReiniciadoEnLaApp, RESPUESTA_DEMO_REINICIADO } from '@/services/demo/candadoDemo'
import { ipDelCliente } from '@/utils/clientIp'

/** Métodos que no cambian nada: un rebote aquí no dejó daño que auditar. */
const METODOS_DE_LECTURA = new Set(['GET', 'HEAD', 'OPTIONS'])

/**
 * A3 (cierre): la ruta que se GUARDA (bitácora, `PermissionOverride.consumedRoute`) va sin query string. Una query puede traer un
 * dato secreto —el código de una tarjeta de regalo viajaba así— y esos dos lugares lo escribían sin tapar. Defensa general.
 */
function rutaSinQuery(req: Request): string | undefined {
  return req.originalUrl?.split('?')[0]
}

/**
 * ¿Esta denegación merece una fila en la bitácora que LEE EL DUEÑO?
 *
 * 🔴 Nació de un dato, no de una opinión: en el venue Testarudo Cafe los 122
 * registros que la pantalla mostraba eran `PERMISSION_DENIED`, y ninguno era un
 * intento de intrusión. Eran GETs del PROPIO dashboard — al abrir el panel, la
 * app pide `/features`, `/settlement-calendar`, `/ecommerce-merchants` y
 * `/role-config`; un rol de piso rebota las cuatro y el servidor apuntaba cuatro
 * líneas por visita. El descuento, el borrado y el cambio de precio —lo que un
 * dueño abre la bitácora a buscar— quedaban enterrados.
 *
 * La lectura rebotada NO se pierde: `logger.warn` la sigue emitiendo siempre, así
 * que la observabilidad de seguridad (Better Stack) la conserva. Lo que cambia es
 * que deja de ocupar el registro de auditoría del negocio.
 *
 * 🔴 El cruce de TENANT (`venue-access`) se audita SIEMPRE, aunque sea un GET:
 * alguien tocando el negocio de otro es justo lo que un auditor busca, y ahí el
 * daño no es haber escrito — es haber mirado.
 *
 * Ante la duda (entidad nueva, método desconocido) se AUDITA: una fila de más es
 * barata; un rastro perdido no se recupera.
 */
export function debeAuditarDenegacion({ method, entity }: { method?: string; entity: string }): boolean {
  if (entity !== 'permission') return true
  if (!method) return true
  return !METODOS_DE_LECTURA.has(method.toUpperCase())
}

type RoleResolutionSource = 'token' | 'staffVenue' | 'orgOwner' | 'none'

export interface ResolvedUserRole {
  role: StaffRole | null
  source: RoleResolutionSource
  permissionSet?: PermissionSet | null
}

/**
 * Resolve effective role for a target venue.
 *
 * Priority:
 * 1) Token role when target venue matches token venue
 * 2) Active StaffVenue role in target venue
 * 3) Active Org OWNER membership for target venue's organization
 */
/**
 * Resolve the active venueId for a permission check.
 *
 * Priority:
 * 1) `:venueId` path param (venue-scoped routes like /venues/:venueId/...)
 * 2) `x-venue-id` request header (sent by the dashboard for org-scoped routes
 *    so the user's active venue context follows their navigation, not the
 *    stale JWT venue from their last switchVenue call)
 * 3) `authContext.venueId` from the JWT (fallback for legacy clients)
 *
 * Security note: this only picks which venue to evaluate the role *in*. The
 * actual role lookup goes against the StaffVenue table (`resolveUserRoleForVenue`),
 * so a client that lies about the header still gets denied if they don't hold
 * the role in that venue.
 */
export function resolveRequestVenueId(req: Request, authContext: { venueId?: string }): string | undefined {
  const venueId = pickRequestVenueId(req, authContext)
  stampEffectiveVenueOnContext(venueId)
  return venueId
}

/** La resolución pura (params → header → token), sin efectos. */
function pickRequestVenueId(req: Request, authContext: { venueId?: string }): string | undefined {
  const fromParams = req.params?.venueId
  if (fromParams) return fromParams
  const fromHeader = req.headers?.['x-venue-id']
  if (typeof fromHeader === 'string' && fromHeader.length > 0) return fromHeader
  return authContext.venueId
}

/**
 * Corrige el tenant del log cuando la operación NO es sobre el venue del token.
 *
 * `authenticateTokenMiddleware` estampa `venueId`/`venueName` desde el JWT, que es lo correcto
 * para el 95% de los requests pero MIENTE en los dos casos que más importan al investigar:
 *
 * - **Superadmin cross-venue**: el token trae su venue "de casa" y el controlador opera sobre
 *   `req.params.venueId`. Aprobar el KYC del venue B se logueaba como venue A.
 * - **Dashboard con `x-venue-id`**: las rutas org-scoped mandan el venue activo por header
 *   precisamente porque el JWT trae el venue viejo del último `switchVenue`. El log usaba el viejo.
 *
 * Va aquí, y no en cada controlador, porque este resolver YA es la respuesta canónica a "¿de qué
 * venue es esta operación?" y corre después de que Express resolvió la ruta. Es la misma filosofía
 * del `AsyncLocalStorage`: ningún sitio de llamada tiene que acordarse de pasar el tenant.
 *
 * Sin costo en el camino normal: si el venue efectivo es el que ya trae el contexto, no hace nada
 * (ni siquiera resuelve el nombre). `getVenueName` es síncrono y tolerante a fallos por diseño.
 *
 * 🔴 NO cubre: rutas sin `checkPermission`/`checkFeatureAccess`, rutas org-only (`:orgId` sin
 * venue), **jobs** (`runInJobContext` no pone venue: un tick que recorre 39 venues debe llamar
 * `enrichContext` él mismo por venue) ni **webhooks** (Stripe/Blumon/MercadoPago no pasan por
 * autenticación). Tampoco corrige `role`, que sigue siendo el del token aunque el rol efectivo en
 * el venue destino se resuelva aparte (`resolveUserRoleForVenue`).
 */
function stampEffectiveVenueOnContext(venueId: string | undefined): void {
  if (!venueId) return
  const current = getContext()
  if (!current || current.venueId === venueId) return
  enrichContext({ venueId, venueName: getVenueName(venueId) })
}

export async function resolveUserRoleForVenue(params: {
  userId: string
  targetVenueId: string
  tokenVenueId?: string
  tokenRole?: string
  /**
   * El objeto `req` de la petición en curso, SOLO para memoizar. Opcional: sin él la
   * función se comporta igual, nada más que consulta cada vez. Pásalo siempre que lo
   * tengas a mano — ver el porqué del costo abajo.
   */
  req?: Request
  db?: Prisma.TransactionClient
}): Promise<ResolvedUserRole> {
  const { userId, targetVenueId, tokenVenueId, tokenRole, req, db = prisma } = params

  // 🔴 AQUÍ HABÍA UN ATAJO Y ERA UN HUECO DE SEGURIDAD (P1, auditoría 2026-08-18).
  //
  // Decía: si `tokenVenueId === targetVenueId && tokenRole`, devuelve el rol del JWT y
  // no consultes nada. Como eso es el caso NORMAL de la TPV y del POS, en la práctica la
  // base casi nunca se leía, y se perdían las dos cosas que sólo viven en ella:
  //
  //   · `permissionSet` — la lista propia del empleado (`StaffVenue.permissionSetId`),
  //     que es el ÚNICO camino del producto que permite RECORTAR permisos. Salía
  //     `undefined` siempre, así que el recorte no se aplicaba EN LÍNEA. Pero el replay
  //     offline sí lo carga (`services/access/access.service.ts`), o sea que la misma
  //     acción pasaba con internet y se rechazaba sin internet, y el intent acababa en
  //     cuarentena. Mismo patrón que a2c0c739, una capa más abajo.
  //
  //   · `active` — nunca se miraba. Un empleado dado de baja seguía trabajando hasta
  //     que caducara su token.
  //
  // El JWT sigue sirviendo para AUTENTICAR (quién eres); ya no para AUTORIZAR (qué
  // puedes), porque eso cambia sin que el token se entere. No lo vuelvas a poner.
  //
  // COSTO, y por qué no se disparó: esta función la llaman `validateVenueAccess`,
  // `checkPermission` y `checkTableOwnership` en la MISMA cadena, así que quitar el
  // atajo a secas serían 3 consultas por request. Se memoiza en el propio `req` (una
  // por request y por venue), que además deja la petición con MENOS consultas que antes
  // en las rutas que ya caían al camino largo. La memoria muere con el request: no hay
  // caché entre peticiones, para que dar de baja a alguien surta efecto de inmediato.
  const memoKey = `${userId}:${targetVenueId}`
  // Se guarda la consulta EN CURSO, no sólo su resultado: dos llamadas simultáneas de la misma petición (la ruta y el
  // observador de aparatos cuando el cliente aborta, Codex R4-1) comparten una sola ida a la base.
  const enMemoria = req?.__avqRoleCache?.get(memoKey)
  if (enMemoria) return enMemoria
  const resolucion = resolverRolEnLaBase(userId, targetVenueId, db)
  if (req) (req.__avqRoleCache ??= new Map()).set(memoKey, resolucion)
  void tokenVenueId
  void tokenRole
  return resolucion
}

/** La precedencia de `resolveUserRoleForVenue` (fila OWNER/SUPERADMIN → dueño de la org → fila activa), pura: la reusa el equipo de la org. */
export function roleFromMemberships(
  staffVenue: { active: boolean; role: StaffRole; permissionSetId: string | null; permissionSet: PermissionSet | null } | null,
  orgOwner: boolean,
): ResolvedUserRole {
  const permissionSet = staffVenue?.permissionSetId ? staffVenue.permissionSet : null
  if (staffVenue?.active && (staffVenue.role === StaffRole.OWNER || staffVenue.role === StaffRole.SUPERADMIN)) {
    return { role: staffVenue.role, source: 'staffVenue', permissionSet }
  }
  if (orgOwner) return { role: StaffRole.OWNER, source: 'orgOwner', permissionSet }
  if (staffVenue?.active) return { role: staffVenue.role, source: 'staffVenue', permissionSet }
  return { role: null, source: 'none' }
}

/** La consulta real de `resolveUserRoleForVenue`, sin memoria: la persona activa, su fila en la sucursal o dueño de la org. */
async function resolverRolEnLaBase(userId: string, targetVenueId: string, db: Prisma.TransactionClient): Promise<ResolvedUserRole> {
  // 🔴 H2 (Codex, 2ª pasada): la PERSONA tiene que seguir activa. Antes sólo se miraba su fila en
  // la sucursal: dar de baja la cuenta (Staff.active=false) no le quitaba el rol, cobros incluidos.
  const persona = await db.staff.findUnique({ where: { id: userId }, select: { active: true } })
  if (!persona?.active) {
    return { role: null, source: 'none' }
  }

  const staffVenue = await db.staffVenue.findUnique({
    where: {
      staffId_venueId: {
        staffId: userId,
        venueId: targetVenueId,
      },
    },
    select: {
      role: true,
      active: true,
      permissionSetId: true,
      permissionSet: true,
    },
  })

  // Una fila OWNER (o superadmin) ya es lo más alto: no hace falta preguntar por la organización (ni pagar consultas).
  if (staffVenue?.active && (staffVenue.role === StaffRole.OWNER || staffVenue.role === StaffRole.SUPERADMIN)) {
    return roleFromMemberships(staffVenue, false)
  }

  // 🔴 El DUEÑO DE LA ORGANIZACIÓN manda sobre una fila MENOR en la sucursal (P2-6, Codex, 15-oct). Antes la
  // fila ganaba: un dueño de la org que además era CAJERO en una tienda recibía 403 en `attendance:manage` y
  // `teams:update`, mientras `getUserAccess` (dashboard, apps, MCP) ya lo trataba como OWNER. Misma precedencia
  // que `getUserAccess`, con sus mismas piezas: el rol OWNER con lo que el venue le personalizó y le QUITÓ al
  // OWNER (se cargan por rol más abajo) y, si su fila trae un Conjunto de Permisos, ese conjunto.
  //
  // Costo (Codex r2, 16-oct): sin `relationJoins`, cada relación en un `select` es otra consulta SQL. Por eso la
  // fila no trae su venue, y para una fila menor la pregunta «¿es dueña de la org de ESTE venue?» es UNA sola
  // consulta (la relación va en el `where`, que Prisma resuelve dentro del mismo SQL). Fijado en
  // tests/unit/middlewares/resolveUserRole.costoPorRol.test.ts.
  if (staffVenue?.active) {
    const duena = await db.staffOrganization.findFirst({
      where: { staffId: userId, role: OrgRole.OWNER, isActive: true, organization: { venues: { some: { id: targetVenueId } } } },
      select: { id: true },
    })
    return roleFromMemberships(staffVenue, !!duena)
  }

  // Sin fila activa: el respaldo de siempre (dueño de la org del venue).
  const targetVenue = await db.venue.findUnique({
    where: { id: targetVenueId },
    select: { organizationId: true },
  })

  if (!targetVenue) {
    return { role: null, source: 'none' }
  }

  const orgMembership = await db.staffOrganization.findUnique({
    where: {
      staffId_organizationId: {
        staffId: userId,
        organizationId: targetVenue.organizationId,
      },
    },
    select: {
      role: true,
      isActive: true,
    },
  })

  // An organization owner keeps the permission set of their venue row even when that row is inactive.
  return roleFromMemberships(staffVenue, !!orgMembership?.isActive && orgMembership.role === OrgRole.OWNER)
}

/**
 * ¿Esta persona tiene el permiso EN ESTA sucursal? Para los servicios, que deciden contra la sucursal de la venta y no contra la de la
 * ruta (la ruta de organización sólo ve la org). Misma regla que `checkPermission`: SUPERADMIN activo pasa; si no, el rol de la persona
 * en la sucursal con su lista propia o los permisos del negocio (incluidos los negados). Sin suplantación: un servicio no la ve.
 */
export async function staffHasPermissionInVenue(
  p: { staffId: string; venueId: string; permission: string | readonly string[] },
  db: Prisma.TransactionClient = prisma,
): Promise<boolean> {
  const superAdmin = await db.staffVenue.findFirst({
    where: { staffId: p.staffId, role: StaffRole.SUPERADMIN, active: true, staff: { active: true } },
    select: { id: true },
  })
  if (superAdmin) return true
  const { role, permissionSet } = await resolveUserRoleForVenue({ userId: p.staffId, targetVenueId: p.venueId, db })
  if (!role) return false
  return evaluateRolePermission({ venueId: p.venueId, role, permissionSet, permission: p.permission, db })
}

/**
 * ¿Este rol, en este negocio, tiene el permiso? La evaluación de `checkPermission`, exportada tal cual (pedidos en línea, H3: el
 * latido de la bandeja exige `orders:update` efectivo). Con lista propia del empleado (`permissionSet`) se evalúa esa lista; si
 * no, el rol con los permisos personalizados del negocio (`VenueRolePermission`, también los quitados).
 */
export async function evaluateRolePermission(p: {
  venueId: string
  role: StaffRole
  permissionSet?: PermissionSet | null
  permission: string | readonly string[]
  db?: Prisma.TransactionClient
}): Promise<boolean> {
  // La fila del rol en el venue, por el lector único (heredada o lista exacta). Con lista propia no hace falta.
  const fila = p.permissionSet
    ? null
    : await (p.db ?? prisma).venueRolePermission.findUnique({
        where: { venueId_role: { venueId: p.venueId, role: p.role } },
        select: SELECT_FILA_DE_ROL,
      })
  return rolConcede({ role: p.role, permissionSet: p.permissionSet, fila, permission: p.permission })
}

/** La decisión de `evaluateRolePermission` con la fila del rol ya leída (pura): la reusa el equipo de la org, que lee todas de una vez. */
export function rolConcede(p: {
  role: StaffRole
  permissionSet?: Pick<PermissionSet, 'permissions'> | null
  fila: FilaDeRol | null | undefined
  permission: string | readonly string[]
}): boolean {
  const permissions = typeof p.permission === 'string' ? [p.permission] : p.permission
  const permissionSet = p.permissionSet
  if (permissionSet) return permissions.every(permission => evaluatePermissionList(permissionSet.permissions, permission))
  return permissions.every(permission => filaConcede(p.role, p.fila, permission))
}

/**
 * Middleware to check if user has required permission
 *
 * ⚠️ CRITICAL: Must match frontend permission logic in:
 * `avoqado-web-dashboard/src/routes/PermissionProtectedRoute.tsx`
 * `avoqado-web-dashboard/src/hooks/usePermissions.ts`
 *
 * This middleware:
 * 1. Loads custom role permissions from VenueRolePermission table
 * 2. Uses override mode for wildcard roles (OWNER/ADMIN/SUPERADMIN)
 * 3. Uses merge mode for other roles
 *
 * Usage in routes:
 * ```typescript
 * router.post(
 *   '/venues/:venueId/tpvs',
 *   authenticateTokenMiddleware,
 *   checkPermission('tpv:create'),
 *   tpvController.createTerminal
 * )
 * ```
 *
 * @param requiredPermission Permission string (format: "resource:action")
 * @returns Express middleware function
 */
/**
 * Máquina de efectivo (Codex r1 #8, decisión b del founder): permisos que SÓLO la sesión autenticada puede tener. El PIN de gerente
 * (`x-permission-override`) no los concede sobre la sesión de otra persona: emparejar la PC o declarar qué pasó con los billetes de una
 * duda quedan a nombre de quien hizo login (el gerente cambia de usuario por PIN, R5#10), nunca de la cajera con el PIN del gerente.
 * Su 403 tampoco ofrece el PIN (`overridable`).
 */
export const PERMISOS_SOLO_DE_LA_SESION: ReadonlySet<string> = new Set(['cash-machine:configure', 'cash-machine:resolve'])

/**
 * D8 (hz:1d10e3f9:D8, founder «A», 4-dic): ¿el registro es una tarjeta que el banco YA aprobó en una terminal de este negocio?
 * La TPV manda el registro DESPUÉS del cobro: un 403 por falta de `payments:create` no devuelve el dinero, sólo deja la venta
 * fuera de Avoqado. Se pide la misma evidencia que trae todo registro de tarjeta de la terminal: sesión de TERMINAL hacia el
 * negocio de su token, tarjeta COMPLETED, número de autorización o referencia del procesador, y afiliación. El cuerpo aún no pasó por el validador: aquí
 * sólo se lee; el esquema del registro corre después igual que para quien sí tiene el permiso. Efectivo y lo demás: 403.
 */
export function esTarjetaYaCobradaEnLaTerminal(req: Request, venueId: string): boolean {
  const authContext = (req as any).authContext
  const cuerpo = (req as any).body
  const texto = (v: unknown) => typeof v === 'string' && v.trim().length > 0
  // Codex r2 #1: la PAX 2.10.0 registra un aprobado SÓLO del chip (sin banco) con autorización «OFFLINE_APPROVED» y una referencia
  // «OFFLINE-<hora>» que fabrica ella. Eso no es dinero (no existe cobro offline): no cuenta como evidencia y sigue el 403.
  const delBanco = (v: unknown) => texto(v) && !/^offline/i.test((v as string).trim())
  if (!texto(authContext?.terminalSerialNumber) || authContext?.venueId !== venueId) return false
  if (!cuerpo || typeof cuerpo !== 'object') return false
  return (
    cuerpo.status === 'COMPLETED' &&
    (cuerpo.method === 'CREDIT_CARD' || cuerpo.method === 'DEBIT_CARD') &&
    // Codex r1 #2: la Nexgo puede reportar un aprobado con la autorización vacía; la referencia del procesador también cuenta.
    (delBanco(cuerpo.authorizationNumber) || delBanco(cuerpo.referenceNumber)) &&
    (texto(cuerpo.merchantAccountId) || texto(cuerpo.blumonSerialNumber))
  )
}

/**
 * hz:211a4ce9:D4 — una operación con LLAVE que el SERVIDOR ya aplicó contesta su resultado aunque quien la reenvía ya no tenga el
 * permiso (como la idempotencia de Stripe). Se pregunta SÓLO en el camino del «no», después de comprobar el acceso a la sucursal y
 * el PIN de gerente: quien tiene el permiso sigue exactamente igual (sin consultas de más ni carreras), y quien no lo tiene sólo pasa
 * si la ruta reconoce la llave como ya aplicada. La ruta deja en `req` lo que necesita su controlador; un error al preguntar es el
 * 500 de «no se pudo verificar» (el cliente reintenta), nunca un 403 que daría por rechazada una operación que quizá se aplicó.
 */
export type ReintentoYaAplicado = (req: Request, venueId: string) => Promise<boolean>

export const checkPermission = (
  requiredPermission: string,
  opciones: {
    tarjetaYaCobrada?: boolean
    reintentoYaAplicado?: ReintentoYaAplicado
    /** Gastar el `X-Permission-Override` también cuando la sesión YA tiene el permiso (ver «Permission granted» abajo): devuelve el
     *  StaffVenue de la sesión, y sólo se gasta un token que pidió esa persona (`requestedById`); null = no gastar nada. */
    gastarAutorizacionAunqueTenga?: (req: Request, res: Response) => string | null
    /** hz:1c2e2347:D5: si falta el permiso, `permiso` basta cuando `basta` lo confirma para ESTA petición (p. ej. la comanda de un
     *  pedido ya pagado: basta poder cobrarlo). El permiso pedido sigue siendo el de la ruta: superadmin, PIN y bitácora, igual.
     *  Varios en `permiso` = hacen falta TODOS juntos (hz:310453f8:D2). */
    otroPermiso?: { permiso: string | readonly string[]; basta: (req: Request, venueId: string) => Promise<boolean> }
    /** hz:14c40593:D7: lo hecho sin red lo sube la terminal con la sesión de quien está adentro. Si a ESA sesión le falta el permiso, basta
     *  que lo tenga quien lo hizo, comprobado por la ruta (`firmaDeAutor.service.ts`). Un error al preguntarlo es 500, no un «no». */
    loHizoQuienPuede?: (req: Request, venueId: string) => Promise<boolean>
  } = {},
) => {
  const middleware = async (req: Request, res: Response, next: NextFunction) => {
    try {
      // authContext should be attached by authenticateToken middleware
      const authContext = (req as any).authContext

      if (!authContext || !authContext.userId) {
        logger.warn('checkPermission: No authContext found in request')
        return res.status(401).json({
          error: 'Unauthorized',
          message: 'Authentication required',
        })
      }

      const venueId = resolveRequestVenueId(req, authContext)

      if (!venueId) {
        logger.warn('checkPermission: No venueId found in request params, x-venue-id header, or authContext')
        return res.status(400).json({
          error: 'Bad Request',
          message: 'Venue ID required',
        })
      }

      /**
       * 🔴 PIN de autorización de gerente (`X-Permission-Override`): lo gasta y lo deja en la bitácora. `true` = se gastó uno de
       * este permiso y `authContext.overrideAuthorizedBy` ya dice quién autorizó.
       */
      const gastarAutorizacion = async (userRole: string, requestedById?: string): Promise<boolean> => {
        // 🔴 PIN de autorización de gerente. Este es el ÚNICO punto de integración
        // del override: cubre las ~200 rutas con checkPermission de hoy y las que
        // vengan. Cero cambios por-acción, igual que lo resuelve Square.
        const overrideToken = PERMISOS_SOLO_DE_LA_SESION.has(requiredPermission) ? undefined : req.headers?.['x-permission-override']
        if (typeof overrideToken === 'string' && overrideToken.length > 0) {
          // D4 (Codex r1 #4): una venta puede traer varios tokens separados por coma (cortesía y descuento con aprobación). Cada
          // token está atado a UN permiso al consumirse, así que esta revisión sólo gasta el suyo y deja los demás para la suya.
          // Tope de 4: hoy una venta trae a lo más 2; sin tope, un encabezado largo serían cientos de consultas por petición.
          let consumed: Awaited<ReturnType<typeof consumePermissionOverride>> = null
          for (const token of overrideToken
            .split(',')
            .map(t => t.trim())
            .filter(Boolean)
            .slice(0, 4)) {
            consumed = await consumePermissionOverride({
              token,
              venueId,
              permission: requiredPermission,
              route: `${req.method} ${rutaSinQuery(req)}`,
              // Sólo el retiro de caja pone la llave (`ponerLlaveDelRetiro`); en las demás rutas es null.
              operationKey: (req as any).llaveDeOperacion ?? null,
              requestedById,
            })
            if (consumed) break
          }

          if (consumed) {
            ;(req as any).authContext.overrideAuthorizedBy = consumed.authorizedById

            // La acción queda en la bitácora con QUIÉN la autorizó. Es lo que se
            // lee después por el MCP `get_activity_log`.
            try {
              void logAction({
                staffId: authContext.userId,
                venueId,
                action: 'PERMISSION_OVERRIDE_USED',
                entity: 'permission',
                entityId: requiredPermission,
                data: {
                  permission: requiredPermission,
                  userRole,
                  authorizedByStaffVenueId: consumed.authorizedById,
                  method: req.method,
                  path: rutaSinQuery(req),
                },
                ipAddress: ipDelCliente(req),
                userAgent: typeof req.get === 'function' ? req.get('user-agent') : undefined,
              })
            } catch (auditErr) {
              logger.error('checkPermission: audit log construction failed (non-fatal)', auditErr)
            }

            logger.info(
              `checkPermission: '${requiredPermission}' autorizado por override (StaffVenue ${consumed.authorizedById}) en venue ${venueId}`,
            )
            return true
          }

          // Token reusado, expirado, de otro permiso o de otro venue. No es un
          // 500 ni un mensaje distinto: se cae al 403 de siempre y el POS vuelve
          // a pedir el PIN.
          try {
            void logAction({
              staffId: authContext.userId,
              venueId,
              action: 'PERMISSION_OVERRIDE_REJECTED',
              entity: 'permission',
              entityId: requiredPermission,
              data: { permission: requiredPermission, userRole, reason: 'token_invalido_o_consumido' },
              ipAddress: ipDelCliente(req),
              userAgent: typeof req.get === 'function' ? req.get('user-agent') : undefined,
            })
          } catch (auditErr) {
            logger.error('checkPermission: audit log construction failed (non-fatal)', auditErr)
          }
        }
        return false
      }

      // Check if user is SUPERADMIN (they have access to ALL venues)
      // SUPERADMIN is determined by having ANY StaffVenue with role = SUPERADMIN
      //
      // IMPERSONATION: bypass is disabled while impersonating so the middleware
      // evaluates permissions against the effective (target) role, not the real
      // SUPERADMIN's. The impersonation guard already enforces read-only so
      // writes never reach here in practice, but this also keeps GET-route
      // permission checks (e.g., checkPermission for a read-only dashboard API)
      // behaving consistently with what the target would see.
      const superAdminVenue = authContext.isImpersonating
        ? null
        : await prisma.staffVenue.findFirst({
            where: {
              staffId: authContext.userId,
              role: StaffRole.SUPERADMIN,
              // 🔴 Superadmin de verdad: fila ACTIVA de una persona ACTIVA (Codex, 24-sep).
              active: true,
              staff: { active: true },
            },
            select: { id: true },
          })

      const isSuperAdmin = !!superAdminVenue

      // SUPERADMIN has all permissions - skip further checks
      if (isSuperAdmin) {
        // Expose the effective role for downstream controllers (role assignment /
        // permission editing) — additive, does not affect this authorization.
        ;(req as any).resolvedRole = StaffRole.SUPERADMIN
        const pidio = opciones.gastarAutorizacionAunqueTenga?.(req, res)
        if (pidio) await gastarAutorizacion(StaffRole.SUPERADMIN, pidio)
        logger.debug(`checkPermission: SUPERADMIN ${authContext.userId} granted '${requiredPermission}' in venue ${venueId}`)
        return next()
      }

      const {
        role: userRole,
        source: roleSource,
        permissionSet,
      } = await resolveUserRoleForVenue({
        userId: authContext.userId,
        targetVenueId: venueId,
        tokenVenueId: authContext.venueId,
        tokenRole: authContext.role,
        req,
      })

      if (!userRole) {
        logger.warn(`checkPermission: User ${authContext.userId} has no access to venue ${venueId}`)

        // Audit: cross-venue access attempt. Wrapped in try/catch so a mocked
        // req without .get() (in unit tests) can't break the response path.
        try {
          void logAction({
            staffId: authContext.userId,
            venueId,
            action: 'PERMISSION_DENIED',
            entity: 'venue-access',
            entityId: requiredPermission,
            data: {
              permission: requiredPermission,
              reason: 'no_venue_access',
              method: req.method,
              path: rutaSinQuery(req),
            },
            ipAddress: ipDelCliente(req),
            userAgent: typeof req.get === 'function' ? req.get('user-agent') : undefined,
          })
        } catch (auditErr) {
          logger.error('checkPermission: audit log construction failed (non-fatal)', auditErr)
        }

        if (await esDemoReiniciadoEnLaApp(req, venueId)) return res.status(401).json(RESPUESTA_DEMO_REINICIADO)
        return res.status(403).json({
          error: 'Forbidden',
          message: 'No access to this venue',
        })
      }

      // Expose the venue-resolved role so downstream controllers authorize role
      // assignments / permission edits against the caller's role IN THIS VENUE,
      // never their raw JWT role (which may belong to a different venue).
      ;(req as any).resolvedRole = userRole

      const authorized = await evaluateRolePermission({ venueId, role: userRole, permissionSet, permission: requiredPermission })

      if (!authorized) {
        // Alta de tu propia huella sin el permiso (Codex windows-arreglos r3 #1): también aquí sólo la autorización que pidió esta
        // persona. En las demás rutas (y al registrar a otra persona) no hay persona fija: cualquier autorización viva, como siempre.
        if (await gastarAutorizacion(userRole, opciones.gastarAutorizacionAunqueTenga?.(req, res) ?? undefined)) return next()

        // D8: la tarjeta ya cobrada entra; el controlador deja la bitácora y el aviso al dueño (`avisarCobroSinPermiso`).
        if (opciones.tarjetaYaCobrada && esTarjetaYaCobradaEnLaTerminal(req, venueId)) {
          ;(req as any).cobroSinPermiso = { permiso: requiredPermission, rol: userRole }
          logger.warn(
            `checkPermission: '${requiredPermission}' faltaba, pero es una tarjeta ya aprobada en la terminal: se registra y se avisa al dueño`,
            { venueId, staffId: authContext.userId, userRole },
          )
          return next()
        }

        if (opciones.reintentoYaAplicado) {
          // Un error al preguntar NO es un «no» (Codex D4 r4 #1): un 403 haría que el POS marcara rechazada una operación que quizá
          // sí se aplicó. Cae al `catch` de abajo, el 500 de «no se pudo verificar» de siempre, y el POS reintenta.
          const yaAplicado = await opciones.reintentoYaAplicado(req, venueId)
          if (yaAplicado) {
            ;(req as any).reintentoSinPermiso = { permiso: requiredPermission, rol: userRole }
            logger.info(`checkPermission: '${requiredPermission}' faltaba, pero es el reintento de una operación ya aplicada`, {
              venueId,
              staffId: authContext.userId,
              userRole,
            })
            return next()
          }
        }

        if (
          opciones.otroPermiso &&
          (await evaluateRolePermission({ venueId, role: userRole, permissionSet, permission: opciones.otroPermiso.permiso })) &&
          (await opciones.otroPermiso.basta(req, venueId))
        ) {
          logger.info(`checkPermission: '${requiredPermission}' faltaba; basta '${opciones.otroPermiso.permiso}' en esta petición`, {
            venueId,
            staffId: authContext.userId,
            userRole,
          })
          return next()
        }

        if (await opciones.loHizoQuienPuede?.(req, venueId)) {
          logger.info(`checkPermission: '${requiredPermission}' faltaba a la sesión, pero lo hizo sin red quien sí puede`, {
            venueId,
            staffId: authContext.userId,
            userRole,
          })
          return next()
        }

        logger.warn(
          `checkPermission: User ${authContext.userId} (${userRole}) denied access to '${requiredPermission}' in venue ${venueId}`,
        )

        // Persist the denial to ActivityLog for post-deploy monitoring + audit.
        // Wrapped in try/catch so a mocked req without .get() (in unit tests)
        // or any unexpected synchronous failure can't leak as a 500 response.
        // logAction() itself is also fire-and-forget + try/catch internally.
        //
        // Las LECTURAS rebotadas no entran: son la propia app preguntando de más
        // y ahogaban la bitácora del dueño (ver `debeAuditarDenegacion`). El
        // `logger.warn` de arriba las conserva para observabilidad.
        if (debeAuditarDenegacion({ method: req.method, entity: 'permission' })) {
          try {
            void logAction({
              staffId: authContext.userId,
              venueId,
              action: 'PERMISSION_DENIED',
              entity: 'permission',
              entityId: requiredPermission,
              data: {
                permission: requiredPermission,
                userRole,
                roleSource,
                method: req.method,
                path: rutaSinQuery(req),
                hasPermissionSet: !!permissionSet,
              },
              ipAddress: ipDelCliente(req),
              userAgent: typeof req.get === 'function' ? req.get('user-agent') : undefined,
            })
          } catch (auditErr) {
            logger.error('checkPermission: audit log construction failed (non-fatal)', auditErr)
          }
        }

        // `overridable` es ADITIVO y sólo aparece con el switch del venue ON.
        // Nunca se toca error/message/required/userRole: apps viejas los leen.
        // El 403 de MEMBRESÍA (arriba) y el de TIER (checkFeatureAccess, otro
        // middleware) no pasan por aquí — ningún PIN los arregla.
        const overridable = !PERMISOS_SOLO_DE_LA_SESION.has(requiredPermission) && (await isManagerPinOverrideEnabled(venueId))

        return res.status(403).json({
          error: 'Forbidden',
          message: `Permission '${requiredPermission}' required`,
          required: requiredPermission,
          userRole,
          ...(overridable ? { overridable: true } : {}),
        })
      }

      // Permission granted, continue. Una ruta puede pedir que la autorización de OTRO gerente se gaste aunque la sesión ya
      // tenga el permiso (registrar tu propia huella, hz:45c542ef:D1): así la acción queda a nombre de quien autorizó. Sin una
      // autorización válida, sigue a nombre de la sesión (y la ruta decide si eso le basta).
      // Sólo la autorización que pidió ESTA persona (Codex windows-arreglos r2 #6): una pedida desde otra sesión no sirve aquí.
      const pidio = opciones.gastarAutorizacionAunqueTenga?.(req, res)
      if (pidio) await gastarAutorizacion(userRole, pidio)
      logger.debug(
        `checkPermission: User ${authContext.userId} (${userRole}) granted '${requiredPermission}' in venue ${venueId} [source=${roleSource}]`,
      )
      next()
    } catch (error) {
      logger.error('checkPermission: Error checking permission', error)
      return res.status(500).json({
        error: 'Internal Server Error',
        message: 'Failed to verify permissions',
      })
    }
  }

  // Expuesto para tests de auditoría de rutas: permite afirmar qué permiso
  // exige cada endpoint sin ejecutar el middleware.
  ;(middleware as any).requiredPermission = requiredPermission
  if (opciones.tarjetaYaCobrada) (middleware as any).tarjetaYaCobrada = true
  if (opciones.reintentoYaAplicado) (middleware as any).reintentoYaAplicado = opciones.reintentoYaAplicado
  if (opciones.otroPermiso) (middleware as any).otroPermiso = opciones.otroPermiso
  return middleware
}

/**
 * Middleware to check if user has ANY of the required permissions
 *
 * @param requiredPermissions Array of permission strings
 * @returns Express middleware function
 */
export const checkAnyPermission = (requiredPermissions: string[]) => {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const authContext = (req as any).authContext

      if (!authContext || !authContext.userId) {
        return res.status(401).json({
          error: 'Unauthorized',
          message: 'Authentication required',
        })
      }

      const venueId = resolveRequestVenueId(req, authContext)

      if (!venueId) {
        return res.status(400).json({
          error: 'Bad Request',
          message: 'Venue ID required',
        })
      }

      const { role: userRole, permissionSet } = await resolveUserRoleForVenue({
        userId: authContext.userId,
        targetVenueId: venueId,
        tokenVenueId: authContext.venueId,
        tokenRole: authContext.role,
        req,
      })

      if (!userRole) {
        if (await esDemoReiniciadoEnLaApp(req, venueId)) return res.status(401).json(RESPUESTA_DEMO_REINICIADO)
        return res.status(403).json({
          error: 'Forbidden',
          message: 'No access to this venue',
        })
      }

      // Check permission set first, then fall back to role-based
      let authorized: boolean
      if (permissionSet) {
        authorized = requiredPermissions.some(perm => evaluatePermissionList(permissionSet.permissions, perm))
      } else {
        const fila = await prisma.venueRolePermission.findUnique({
          where: { venueId_role: { venueId, role: userRole } },
          select: SELECT_FILA_DE_ROL,
        })
        authorized = requiredPermissions.some(perm => filaConcede(userRole, fila, perm))
      }

      if (!authorized) {
        logger.warn(
          `checkAnyPermission: User ${authContext.userId} (${userRole}) denied access. Required one of: ${requiredPermissions.join(', ')}`,
        )

        return res.status(403).json({
          error: 'Forbidden',
          message: `One of these permissions required: ${requiredPermissions.join(', ')}`,
          required: requiredPermissions,
          userRole,
        })
      }

      logger.debug(`checkAnyPermission: User ${authContext.userId} (${userRole}) granted access`)
      next()
    } catch (error) {
      logger.error('checkAnyPermission: Error checking permissions', error)
      return res.status(500).json({
        error: 'Internal Server Error',
        message: 'Failed to verify permissions',
      })
    }
  }
}

/**
 * Middleware to check if user has ALL of the required permissions
 *
 * @param requiredPermissions Array of permission strings
 * @returns Express middleware function
 */
export const checkAllPermissions = (requiredPermissions: string[]) => {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const authContext = (req as any).authContext

      if (!authContext || !authContext.userId) {
        return res.status(401).json({
          error: 'Unauthorized',
          message: 'Authentication required',
        })
      }

      const venueId = resolveRequestVenueId(req, authContext)

      if (!venueId) {
        return res.status(400).json({
          error: 'Bad Request',
          message: 'Venue ID required',
        })
      }

      const { role: userRole, permissionSet } = await resolveUserRoleForVenue({
        userId: authContext.userId,
        targetVenueId: venueId,
        tokenVenueId: authContext.venueId,
        tokenRole: authContext.role,
        req,
      })

      if (!userRole) {
        if (await esDemoReiniciadoEnLaApp(req, venueId)) return res.status(401).json(RESPUESTA_DEMO_REINICIADO)
        return res.status(403).json({
          error: 'Forbidden',
          message: 'No access to this venue',
        })
      }

      // Check permission set first, then fall back to role-based
      let authorized: boolean
      if (permissionSet) {
        authorized = requiredPermissions.every(perm => evaluatePermissionList(permissionSet.permissions, perm))
      } else {
        const fila = await prisma.venueRolePermission.findUnique({
          where: { venueId_role: { venueId, role: userRole } },
          select: SELECT_FILA_DE_ROL,
        })
        authorized = requiredPermissions.every(perm => filaConcede(userRole, fila, perm))
      }

      if (!authorized) {
        logger.warn(
          `checkAllPermissions: User ${authContext.userId} (${userRole}) denied access. Required all of: ${requiredPermissions.join(', ')}`,
        )

        return res.status(403).json({
          error: 'Forbidden',
          message: `All of these permissions required: ${requiredPermissions.join(', ')}`,
          required: requiredPermissions,
          userRole,
        })
      }

      logger.debug(`checkAllPermissions: User ${authContext.userId} (${userRole}) granted access`)
      next()
    } catch (error) {
      logger.error('checkAllPermissions: Error checking permissions', error)
      return res.status(500).json({
        error: 'Internal Server Error',
        message: 'Failed to verify permissions',
      })
    }
  }
}
