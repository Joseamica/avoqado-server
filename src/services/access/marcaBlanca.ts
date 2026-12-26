/**
 * Marca blanca (`WHITE_LABEL_DASHBOARD`): qué módulo aplica a una sucursal, qué funciones puede usar cada puesto y qué permisos
 * quita el filtro. Pura, sin Prisma en tiempo de ejecución: la usan `getUserAccess`, el editor de «Roles y permisos» y el script
 * de la fase 3 de «Permisos como Square» (hz:e255fb63:D3), que no puede cargar Prisma antes de elegir la base. Una sola regla.
 */
import { StaffRole, type Prisma } from '@prisma/client'
import { quitarDeLista } from '../../lib/permisosDelRol'
import { concedeConDependencias, permissionListGrants } from '../../lib/permissions'

/**
 * Feature access configuration from white-label module config
 */
export interface FeatureAccess {
  allowedRoles: StaffRole[]
  dataScope: 'venue' | 'user-venues' | 'organization'
}

/**
 * Individual feature access result
 */
export interface FeatureAccessResult {
  allowed: boolean
  reason?: 'FEATURE_NOT_ENABLED' | 'ROLE_NOT_ALLOWED' | 'MODULE_DISABLED'
  dataScope: 'venue' | 'user-venues' | 'organization'
}

/**
 * Default feature access when not specified in white-label config
 * This is the SINGLE place for these defaults - do not duplicate elsewhere
 */
export const DEFAULT_FEATURE_ACCESS: FeatureAccess = {
  allowedRoles: [StaffRole.OWNER, StaffRole.ADMIN, StaffRole.MANAGER],
  dataScope: 'user-venues',
}

/**
 * Map core Avoqado permissions to white-label feature codes
 *
 * CENTRALIZED MAPPING: This is the SINGLE SOURCE OF TRUTH for permission-to-feature mapping.
 * When white-label is enabled, permissions are filtered based on feature access.
 *
 * Example: User has 'tpv:read' permission, but if AVOQADO_TPVS feature is disabled
 * or user's role doesn't have access to it, the permission is removed.
 */
export const PERMISSION_TO_FEATURE_MAP: Record<string, string> = {
  // TPV Management
  'tpv:read': 'AVOQADO_TPVS',
  'tpv:write': 'AVOQADO_TPVS',
  'tpv:create': 'AVOQADO_TPVS',
  'tpv:delete': 'AVOQADO_TPVS',

  // Team Management
  'teams:read': 'AVOQADO_TEAM',
  'teams:write': 'AVOQADO_TEAM',
  'teams:invite': 'AVOQADO_TEAM',
  'teams:delete': 'AVOQADO_TEAM',

  // Upsell "¿Algo más?" — sin esto, en modo white-label los permisos de upsell
  // pasarían el filtro de feature access aunque el venue no tenga la función.
  'upsells:read': 'UPSELL',
  'upsells:create': 'UPSELL',
  'upsells:update': 'UPSELL',
  'upsells:delete': 'UPSELL',

  // Delivery (Uber Eats, Rappi, DiDi) — función PREMIUM. Mismo motivo que `upsells:*`
  // de arriba: sin esta entrada, en modo white-label los permisos de delivery pasan el
  // filtro de feature access aunque el venue no tenga la función pagada, y el frontend
  // pinta la pantalla como si la tuviera. `:connect` es SUPERADMIN-only (y SUPERADMIN se
  // salta el filtro), pero se mapea igual: el día que se le dé a otro rol, el candado
  // ya está puesto en vez de faltando.
  'delivery-channels:read': 'DELIVERY_CHANNELS',
  'delivery-channels:manage': 'DELIVERY_CHANNELS',
  'delivery-channels:request': 'DELIVERY_CHANNELS',
  'delivery-channels:connect': 'DELIVERY_CHANNELS',

  // Pases (TotalPass/Wellhub) — función AGGREGATOR_PASSES (Pro). Sin esto, en white-label el permiso pasaría el filtro.
  'reservations:manage-passes': 'AGGREGATOR_PASSES',

  // Tarjetas de regalo — función GIFT_CARDS (Pro). SÓLO vender: cobrar con saldo, consultar y administrar lo ya vendido
  // siguen aunque la función se apague (spec §6: el saldo es una deuda del negocio con su cliente).
  'giftCards:sell': 'GIFT_CARDS',

  // Menu Management
  'menu:read': 'AVOQADO_MENU',
  'menu:write': 'AVOQADO_MENU',
  'menu:create': 'AVOQADO_MENU',
  'menu:update': 'AVOQADO_MENU',
  'menu:delete': 'AVOQADO_MENU',
  'menu:import': 'AVOQADO_MENU',

  // Orders
  'orders:read': 'AVOQADO_ORDERS',
  'orders:write': 'AVOQADO_ORDERS',
  'orders:create': 'AVOQADO_ORDERS',
  'orders:delete': 'AVOQADO_ORDERS',
  // Pedidos en línea: siguen a la función de pedidos de la marca blanca (no hay un código propio en `enabledFeatures`; uno
  // inventado dejaría sin permiso a todos). El plan (`ONLINE_ORDERING`) lo revisa aparte `checkFeatureAccess` en la ruta.
  'online-orders:manage': 'AVOQADO_ORDERS',
  'online-orders:pause': 'AVOQADO_ORDERS',

  // Payments
  'payments:read': 'AVOQADO_PAYMENTS',
  'payments:write': 'AVOQADO_PAYMENTS',
  'payments:refund': 'AVOQADO_PAYMENTS',
  'payments:routing-read': 'AVOQADO_PAYMENTS', // MERCHANT_ROUTING_RULES: ver reglas de enrutamiento
  'payments:routing-manage': 'AVOQADO_PAYMENTS', // MERCHANT_ROUTING_RULES: editar reglas de enrutamiento

  // Inventory
  'inventory:read': 'AVOQADO_INVENTORY',
  'inventory:write': 'AVOQADO_INVENTORY',
  'inventory:create': 'AVOQADO_INVENTORY',
  'inventory:update': 'AVOQADO_INVENTORY',
  'inventory:adjust': 'AVOQADO_INVENTORY',
  // 🔴 AVOQADO_INVENTORY (la función activada en la config white-label), NO INVENTORY_TRACKING
  // (el plan): este mapa filtra contra `config.enabledFeatures`. El plan lo revisa aparte
  // `checkFeatureAccess('INVENTORY_TRACKING')` en la ruta.
  'inventory:log-waste': 'AVOQADO_INVENTORY',
  'inventory:delete': 'AVOQADO_INVENTORY',
  'inventory:org-manage': 'SERIALIZED_INVENTORY',
  'inventory-transfers:read': 'AVOQADO_INVENTORY',
  'inventory-transfers:request': 'AVOQADO_INVENTORY',
  'inventory-transfers:approve': 'AVOQADO_INVENTORY',
  'inventory-transfers:dispatch': 'AVOQADO_INVENTORY',
  'inventory-transfers:receive': 'AVOQADO_INVENTORY',
  'attendance:org-manage': 'STORES_ANALYSIS',

  // Customers
  'customers:read': 'AVOQADO_CUSTOMERS',
  'customers:write': 'AVOQADO_CUSTOMERS',

  // Reviews
  'reviews:read': 'AVOQADO_REVIEWS',
  'reviews:write': 'AVOQADO_REVIEWS',

  // Reports
  'reports:read': 'AVOQADO_REPORTS',
  'reports:export': 'AVOQADO_REPORTS',

  // Shifts
  'shifts:read': 'AVOQADO_SHIFTS',
  'shifts:write': 'AVOQADO_SHIFTS',

  // Commissions
  'commissions:read': 'AVOQADO_COMMISSIONS',
  'commissions:write': 'AVOQADO_COMMISSIONS',
  'commissions:approve': 'AVOQADO_COMMISSIONS',
  'commissions:payout': 'AVOQADO_COMMISSIONS',

  // Promotions (Discounts & Coupons)
  'discounts:read': 'AVOQADO_PROMOTIONS',
  'discounts:write': 'AVOQADO_PROMOTIONS',
  'coupons:read': 'AVOQADO_PROMOTIONS',
  'coupons:write': 'AVOQADO_PROMOTIONS',

  // Balance/Settlements
  'settlements:read': 'AVOQADO_BALANCE',
  'settlements:write': 'AVOQADO_BALANCE',

  // Reservations
  'reservations:read': 'AVOQADO_RESERVATIONS',
  'reservations:write': 'AVOQADO_RESERVATIONS',
  // Fase 1: aprobar clientes es parte de reservaciones, no del CRM. En modo white-label se
  // filtra junto con el resto de reservaciones — si no, el permiso sobreviviría a un venue
  // que no tiene la función y aparecería un botón que no lleva a ningún lado.
  'customers:approve': 'AVOQADO_RESERVATIONS',

  // Referral Program
  'referral:read': 'REFERRAL_PROGRAM',
  'referral:configure': 'REFERRAL_PROGRAM',
  'referral:override-existing-customer': 'REFERRAL_PROGRAM',
  'referral:void-manual': 'REFERRAL_PROGRAM',
  'referral:export-csv': 'REFERRAL_PROGRAM',
  'referral:fulfill-courtesy': 'REFERRAL_PROGRAM',

  // Facturación CFDI (Pro-tier feature)
  'cfdi:configure': 'CFDI',
  'cfdi:issue': 'CFDI',
  'cfdi:view': 'CFDI',
}

/** El módulo de marca blanca que aplica a una sucursal, o `null` si no tiene. */
export type ModuloDeMarcaBlanca = { config: unknown } | null

/**
 * Precedencia: la fila de la SUCURSAL manda (apagada = sin marca blanca; no hereda de la organización); si no hay, la de su
 * ORGANIZACIÓN (quien llama ya la leyó sólo si está encendida).
 */
export function moduloDeMarcaBlanca(
  deLaSucursal: { enabled: boolean; config: unknown } | null | undefined,
  deLaOrganizacion: { config: unknown } | null | undefined,
): ModuloDeMarcaBlanca {
  if (deLaSucursal) return deLaSucursal.enabled ? { config: deLaSucursal.config } : null
  return deLaOrganizacion ? { config: deLaOrganizacion.config } : null
}

/** Lo que el filtro necesita saber de una sucursal y un puesto. Es lo que guarda la foto de la fase 3 por fila. */
export interface MarcaBlancaDelPuesto {
  whiteLabelEnabled: boolean
  featureAccess: Record<string, Pick<FeatureAccessResult, 'allowed'> & Partial<FeatureAccessResult>>
}

/** Las funciones de la configuración y si el puesto puede usarlas (SUPERADMIN siempre). */
export function accesoPorFuncion(
  modulo: ModuloDeMarcaBlanca,
  role: StaffRole,
): { whiteLabelEnabled: boolean; enabledFeatures: string[]; featureAccess: Record<string, FeatureAccessResult> } {
  const enabledFeatures: string[] = []
  const featureAccess: Record<string, FeatureAccessResult> = {}
  const config = modulo?.config as { enabledFeatures?: Array<{ code: string; source: string; access?: FeatureAccess }> } | null | undefined
  for (const feature of config?.enabledFeatures ?? []) {
    enabledFeatures.push(feature.code)
    // Get access config (use defaults if not specified)
    const accessConfig: FeatureAccess = feature.access || DEFAULT_FEATURE_ACCESS
    const isRoleAllowed = role === StaffRole.SUPERADMIN || accessConfig.allowedRoles.map(r => String(r)).includes(String(role))
    featureAccess[feature.code] = {
      allowed: isRoleAllowed,
      reason: isRoleAllowed ? undefined : 'ROLE_NOT_ALLOWED',
      dataScope: accessConfig.dataScope,
    }
  }
  return { whiteLabelEnabled: !!modulo, enabledFeatures, featureAccess }
}

/**
 * CENTRALIZED PERMISSION FILTERING FOR WHITE-LABEL: con marca blanca (y fuera de SUPERADMIN) se quita cada permiso cuya función
 * no está encendida o no es para el puesto. Un permiso que no está en `PERMISSION_TO_FEATURE_MAP` se conserva (de sistema).
 *
 * «Todos los permisos» (`*:*`) se abre en lo conocido menos lo que la sucursal le APAGA AL PUESTO (función en su configuración
 * sin el puesto en `allowedRoles`), con `quitarDeLista`; así no se salta esa restricción (hz:1d10e3f9:D5). Lo que la configuración
 * ni menciona lo conserva, como los puestos de fábrica: la configuración de telecom sólo nombra sus 5 pantallas, y quitarle por eso
 * pedidos, cobros o inventario dejaría a «Todos los permisos» con menos que un ADMIN de fábrica. `recurso:*` y `*:acción` pasan
 * enteros como hoy: abrirlos cambiaría a los puestos de fábrica, y un `*:acción` abierto ganaría dependencias en el asistente.
 */
export function filtrarPorMarcaBlanca(permisos: string[], role: StaffRole, marca: MarcaBlancaDelPuesto): string[] {
  if (!marca.whiteLabelEnabled || role === StaffRole.SUPERADMIN) return permisos
  const sueltos = permisos.filter(permission => {
    if (permission === '*:*') return false
    const featureCode = PERMISSION_TO_FEATURE_MAP[permission]
    if (!featureCode) return true
    return marca.featureAccess[featureCode]?.allowed === true
  })
  if (!permisos.includes('*:*')) return sueltos
  const apagados = apagadosAlPuesto(role, marca)
  const llave = apagados.join(',')
  let abiertos = todoMenos.get(llave)
  if (!abiertos) {
    const s = new Set(['*:*'])
    quitarDeLista(s, apagados)
    abiertos = [...s]
    // ponytail: ~5 ms por apertura; se recuerda por lo apagado, que son pocas combinaciones (tope 200).
    if (todoMenos.size >= 200) todoMenos.clear()
    todoMenos.set(llave, abiertos)
  }
  return [...new Set([...sueltos, ...abiertos])]
}

const todoMenos = new Map<string, string[]>()

/** Los permisos del mapa cuya función la configuración NOMBRA sin este puesto en `allowedRoles` (lo que la sucursal le apaga). */
export function apagadosAlPuesto(role: StaffRole, marca: MarcaBlancaDelPuesto): string[] {
  if (!marca.whiteLabelEnabled || role === StaffRole.SUPERADMIN) return []
  return Object.keys(PERMISSION_TO_FEATURE_MAP).filter(p => marca.featureAccess[PERMISSION_TO_FEATURE_MAP[p]]?.allowed === false)
}

/**
 * Para OPERAR desde un aparato (cola sin red del POS, operaciones de caja de la TPV, cobro con cripto): con «Todos los permisos» la
 * marca blanca no frena nada, como en línea, donde `checkPermission` no la mira. D5 recorta lo que se ve y se consulta (panel, MCP,
 * asistente); sin esto, una ronda o un «Liberar» que en línea pasaban se rechazaban o se leían como de cocina al reconectar (Codex
 * r3). Con piezas sueltas devuelve false y manda `hasPermission`, como hoy.
 */
export function operaConTodosLosPermisos(access: { apagadosPorMarcaBlanca?: string[] }): boolean {
  return (access.apagadosPorMarcaBlanca?.length ?? 0) > 0
}

/**
 * Cómo autoriza el asistente sobre la lista de `getUserAccess`: lista exacta, tal cual; si no, vuelve a sumar dependencias
 * (`concedeConDependencias`), como siempre, salvo lo que la sucursal le apaga al puesto (`apagados`, que `getUserAccess` sólo
 * llena con «Todos los permisos»): ahí el asistente contesta como el panel y el MCP (hz:1d10e3f9:D5). Con piezas sueltas `apagados`
 * llega vacío y nada cambia.
 */
export function concedeElAsistente(lista: string[], exacta: boolean, apagados: readonly string[], permiso: string): boolean {
  if (exacta) return permissionListGrants(lista, permiso)
  // Mismo orden que antes de D5: sin nada apagado, sólo el cálculo viejo (y lo que concede directo siempre lo concede también).
  return concedeConDependencias(lista, permiso) && (!apagados.includes(permiso) || permissionListGrants(lista, permiso))
}

/**
 * El módulo de marca blanca de cada sucursal, por lotes (3 consultas acotadas). `db` puede ser el cliente o una transacción.
 * La precedencia la decide `moduloDeMarcaBlanca`.
 */
export async function leerMarcaBlancaDeSucursales(
  db: Pick<Prisma.TransactionClient, 'venue' | 'venueModule' | 'organizationModule'>,
  venueIds: readonly string[],
): Promise<Map<string, ModuloDeMarcaBlanca>> {
  const ids = [...new Set(venueIds)]
  if (ids.length === 0) return new Map()
  const [venues, deSucursal] = await Promise.all([
    db.venue.findMany({ where: { id: { in: ids } }, select: { id: true, organizationId: true }, take: ids.length }),
    db.venueModule.findMany({
      where: { venueId: { in: ids }, module: { code: 'WHITE_LABEL_DASHBOARD' } },
      select: { venueId: true, enabled: true, config: true },
      take: ids.length,
    }),
  ])
  const porSucursal = new Map(deSucursal.map(m => [m.venueId, m]))
  const orgs = [...new Set(venues.filter(v => !porSucursal.has(v.id) && v.organizationId).map(v => v.organizationId))]
  const deOrg = orgs.length
    ? await db.organizationModule.findMany({
        where: { organizationId: { in: orgs }, enabled: true, module: { code: 'WHITE_LABEL_DASHBOARD' } },
        select: { organizationId: true, config: true },
        take: orgs.length,
      })
    : []
  const porOrg = new Map(deOrg.map(m => [m.organizationId, m]))
  return new Map(venues.map(v => [v.id, moduloDeMarcaBlanca(porSucursal.get(v.id), porOrg.get(v.organizationId))]))
}
