/**
 * CRUD de PRINT_STATIONS para el dashboard (admin del negocio).
 *
 * - Feature GRATIS/core — sin gating de tier. Permiso: printers:read / printers:manage.
 * - Todo scoped por venueId (aislamiento multi-tenant, sin excepciones).
 * - Toda mutación escribe ActivityLog (fire-and-forget, con `previous` para reversibilidad).
 * - I9: máximo UN default por venue (índice único parcial en DB) — al marcar un default
 *   se limpia el anterior en la MISMA transacción para no violar el índice.
 * - v1.2: impresoras NETWORK, BLUETOOTH y POS_INTERNAL son servibles. Las dos primeras
 *   las rutea el gateway de impresión del POS Android (transporte BT/SPP incluido);
 *   POS_INTERNAL es la impresora integrada del propio POS (Sunmi) — cada aparato la
 *   resuelve a SU cabezal, la comanda sale donde se cobró y no lleva dirección.
 *   USB_SPOOLER (POS de escritorio/Windows) y TERMINAL_INTERNAL (impresora interna del
 *   PAX) siguen rechazadas — el gateway Android no puede servir esas rutas ("rechazar
 *   rutas no servibles", spec v3).
 * - El preview delega en el MISMO motor puro que consumirá la app (simulador honesto).
 */
import { Prisma, PrinterConnectionType } from '@prisma/client'
import { BadRequestError, ForbiddenError, NotFoundError } from '../../errors/AppError'
import logger from '../../config/logger'
import prisma from '../../utils/prismaClient'
import { withDeadlockRetry } from '../../utils/serializableRetry'
import { logAction } from './activity-log.service'
import { leerSoloVale, type SoloVale } from './routingSoloVale'
import { assertNoGroupedProducts } from '../product-variants/groupOwnedFields'
import { groupOwnedFieldError, isGroupWriterViolation } from '../product-variants/variantErrors'
import { isActiveSuperAdmin } from '../../mcp/scope'
import { venueHasFeatureAccess } from '../access/basePlan.service'
import { PANTALLA_ABIERTA_A_CLIENTES } from '../kds/kitchenDisplayRelease'
import { buildPrintConfig, routingConfigFrom } from '../printing/printConfig.service'
import { fraseDelCandado } from '@/mcp/planGate'
import { buildTicketPlans, RoutingItemInput } from '../printing/printRouting.engine'
import {
  BLUETOOTH_ADDRESS_MESSAGE,
  isValidBluetoothAddress,
  isValidNetworkAddress,
  NETWORK_ADDRESS_MESSAGE,
  POS_INTERNAL_ADDRESS_MESSAGE,
} from '../../schemas/dashboard/printStation.schema'
import type {
  AssignRoutingInput,
  CreatePrinterInput,
  CreateStationInput,
  PreviewRoutingInput,
  RoutingQuery,
  UpdatePrinterInput,
  UpdateStationInput,
  UpsertGatewayInput,
} from '../../schemas/dashboard/printStation.schema'

async function assertVenue(venueId: string): Promise<void> {
  const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { id: true } })
  if (!venue) throw new NotFoundError('Venue no encontrado')
}

// Motivo por el que el gateway de impresión del POS (Android) no puede servir estos tipos
// de conexión — cada uno pertenece a un cliente distinto que no es el gateway Android.
const UNSERVICEABLE_CONNECTION_MESSAGES: Partial<Record<PrinterConnectionType, string>> = {
  USB_SPOOLER:
    'El gateway de impresión del POS (Android) no puede imprimir por USB — ese tipo de conexión es exclusivo del POS de escritorio (Windows).',
  TERMINAL_INTERNAL:
    'El gateway de impresión del POS (Android) no puede usar la impresora interna del terminal — TERMINAL_INTERNAL es exclusiva de la app del PAX.',
}

function assertServiceableConnectionType(connectionType: PrinterConnectionType): void {
  const message = UNSERVICEABLE_CONNECTION_MESSAGES[connectionType]
  if (message) throw new BadRequestError(message)
}

function assertValidAddressShape(connectionType: PrinterConnectionType, address: string | null | undefined): void {
  // POS_INTERNAL no lleva dirección: aceptar una aquí es exactamente el error que
  // originó este tipo (una "impresora de barra" NETWORK con la IP del propio POS).
  if (connectionType === 'POS_INTERNAL' && address) {
    throw new BadRequestError(POS_INTERNAL_ADDRESS_MESSAGE)
  }
  if (!address) return
  if (connectionType === 'NETWORK' && !isValidNetworkAddress(address)) {
    throw new BadRequestError(NETWORK_ADDRESS_MESSAGE)
  }
  if (connectionType === 'BLUETOOTH' && !isValidBluetoothAddress(address)) {
    throw new BadRequestError(BLUETOOTH_ADDRESS_MESSAGE)
  }
}

// ── Printers ────────────────────────────────────────────────────────
export async function listPrinters(venueId: string) {
  await assertVenue(venueId)
  return prisma.printer.findMany({ where: { venueId }, orderBy: { name: 'asc' } })
}

export async function createPrinter(venueId: string, input: CreatePrinterInput, performedBy?: string) {
  await assertVenue(venueId)
  const connectionType = (input.connectionType ?? 'NETWORK') as PrinterConnectionType
  // Solo NETWORK y BLUETOOTH son ruteables por el gateway de impresión del POS Android.
  assertServiceableConnectionType(connectionType)
  // Shape ya validada en Zod (createPrinterSchema.superRefine) cuando ambos campos
  // llegan en el mismo body — se revalida aquí también por si el caller es interno/script.
  assertValidAddressShape(connectionType, input.address ?? null)
  const printer = await prisma.printer.create({
    data: {
      venueId,
      name: input.name,
      connectionType,
      address: input.address ?? null,
      stableKey: input.stableKey ?? null,
      paperWidthMm: input.paperWidthMm ?? 80,
      leftMarginChars: input.leftMarginChars ?? 0,
      charset: input.charset ?? 'CP858',
    },
  })
  void logAction({
    staffId: performedBy ?? null,
    venueId,
    action: 'PRINTER_CREATED',
    entity: 'Printer',
    entityId: printer.id,
    data: { name: printer.name, connectionType: printer.connectionType, address: printer.address } as Prisma.InputJsonValue,
  })
  return printer
}

export async function updatePrinter(venueId: string, printerId: string, input: UpdatePrinterInput, performedBy?: string) {
  const previous = await prisma.printer.findFirst({ where: { id: printerId, venueId } })
  if (!previous) throw new NotFoundError('Impresora no encontrada')
  // El tipo efectivo puede venir del input o (si no se envía) del registro existente —
  // Zod no ve `previous`, así que la validación de forma de dirección vive aquí.
  const effectiveConnectionType = (input.connectionType ?? previous.connectionType) as PrinterConnectionType
  assertServiceableConnectionType(effectiveConnectionType)
  const effectiveAddress = input.address === undefined ? previous.address : input.address
  assertValidAddressShape(effectiveConnectionType, effectiveAddress)
  const printer = await prisma.printer.update({
    where: { id: printerId },
    data: {
      name: input.name ?? undefined,
      connectionType: input.connectionType ?? undefined,
      address: input.address === undefined ? undefined : input.address,
      stableKey: input.stableKey === undefined ? undefined : input.stableKey,
      paperWidthMm: input.paperWidthMm ?? undefined,
      leftMarginChars: input.leftMarginChars ?? undefined,
      charset: input.charset ?? undefined,
      active: input.active ?? undefined,
    },
  })
  void logAction({
    staffId: performedBy ?? null,
    venueId,
    action: 'PRINTER_UPDATED',
    entity: 'Printer',
    entityId: printer.id,
    data: {
      changes: input,
      previous: { name: previous.name, active: previous.active, address: previous.address },
    } as Prisma.InputJsonValue,
  })
  return printer
}

export async function deletePrinter(venueId: string, printerId: string, performedBy?: string) {
  const printer = await prisma.printer.findFirst({ where: { id: printerId, venueId } })
  if (!printer) throw new NotFoundError('Impresora no encontrada')
  // FK SetNull en PrintStation.printerId / PrintJob.printerId → borrar no huérfana datos.
  await prisma.printer.delete({ where: { id: printerId } })
  void logAction({
    staffId: performedBy ?? null,
    venueId,
    action: 'PRINTER_DELETED',
    entity: 'Printer',
    entityId: printerId,
    data: { name: printer.name } as Prisma.InputJsonValue,
  })
  return { id: printerId, deleted: true }
}

// ── Print stations ──────────────────────────────────────────────────
export async function listStations(venueId: string) {
  await assertVenue(venueId)
  return prisma.printStation.findMany({
    where: { venueId },
    orderBy: [{ displayOrder: 'asc' }, { name: 'asc' }],
    include: { printer: { select: { id: true, name: true, active: true, lastStatus: true } } },
  })
}

async function assertPrinterInVenue(venueId: string, printerId: string | null | undefined): Promise<void> {
  if (!printerId) return
  const printer = await prisma.printer.findFirst({ where: { id: printerId, venueId }, select: { id: true } })
  if (!printer) throw new BadRequestError('La impresora seleccionada no pertenece a esta sucursal')
}

/**
 * «No lleva comanda» (`sendsComanda=false`) se elige sólo al crear y nunca cambia, así que basta con mirar la fila leída: sin
 * impresora, empaque, predeterminada ni pantalla. La predeterminada sostiene el papel de respaldo (Codex r1 #1, r2 #1).
 */
function assertCabeEnSinComanda(
  sendsComanda: boolean,
  pide: { printerId?: string | null; isPacking?: boolean; isDefault?: boolean; hasKitchenDisplay?: boolean },
): void {
  if (sendsComanda !== false) return // sólo `false` es «No lleva comanda», igual que `esSinComanda` de print-config
  if (pide.printerId || pide.isPacking || pide.isDefault || pide.hasKitchenDisplay) {
    throw new BadRequestError(
      'Una estación «No lleva comanda» no lleva impresora, empaque, pantalla de cocina ni puede ser la predeterminada.',
      'ESTACION_SIN_COMANDA_INCOMPATIBLE',
    )
  }
}

export async function createStation(venueId: string, input: CreateStationInput, performedBy?: string) {
  await assertVenue(venueId)
  const sendsComanda = input.sendsComanda ?? true
  assertCabeEnSinComanda(sendsComanda, input)
  await assertPrinterInVenue(venueId, input.printerId ?? null)

  const station = await prisma.$transaction(async tx => {
    // Igual que `isDefault`: UNA por venue. Se apaga la anterior en la misma transacción,
    // porque el índice único parcial de la base rechazaría la segunda.
    if (input.isPacking) {
      await tx.printStation.updateMany({ where: { venueId, isPacking: true }, data: { isPacking: false } })
    }
    if (input.isDefault) {
      // I9: solo un default por venue → limpiar el anterior antes de crear.
      await tx.printStation.updateMany({ where: { venueId, isDefault: true }, data: { isDefault: false } })
    }
    return tx.printStation.create({
      data: {
        venueId,
        name: input.name,
        printerId: input.printerId ?? null,
        copies: input.copies ?? 1,
        isDefault: input.isDefault ?? false,
        isPacking: input.isPacking ?? false,
        displayOrder: input.displayOrder ?? 0,
        sendsComanda,
      },
    })
  })
  void logAction({
    staffId: performedBy ?? null,
    venueId,
    action: 'PRINT_STATION_CREATED',
    entity: 'PrintStation',
    entityId: station.id,
    data: {
      name: station.name,
      printerId: station.printerId,
      isDefault: station.isDefault,
      isPacking: station.isPacking,
      sendsComanda: station.sendsComanda,
    } as Prisma.InputJsonValue,
  })
  return station
}

export async function updateStation(venueId: string, stationId: string, input: UpdateStationInput, performedBy?: string) {
  const previous = await prisma.printStation.findFirst({ where: { id: stationId, venueId } })
  if (!previous) throw new NotFoundError('Estación no encontrada')
  assertCabeEnSinComanda(previous.sendsComanda, input)
  await assertPrinterInVenue(venueId, input.printerId ?? null)

  const station = await prisma.$transaction(async tx => {
    if (input.isPacking === true) {
      await tx.printStation.updateMany({ where: { venueId, isPacking: true, NOT: { id: stationId } }, data: { isPacking: false } })
    }
    if (input.isDefault === true) {
      await tx.printStation.updateMany({ where: { venueId, isDefault: true, NOT: { id: stationId } }, data: { isDefault: false } })
    }
    return tx.printStation.update({
      where: { id: stationId },
      data: {
        name: input.name ?? undefined,
        printerId: input.printerId === undefined ? undefined : input.printerId,
        copies: input.copies ?? undefined,
        isDefault: input.isDefault ?? undefined,
        isPacking: input.isPacking ?? undefined,
        displayOrder: input.displayOrder ?? undefined,
        active: input.active ?? undefined,
      },
    })
  })
  void logAction({
    staffId: performedBy ?? null,
    venueId,
    action: 'PRINT_STATION_UPDATED',
    entity: 'PrintStation',
    entityId: station.id,
    data: {
      changes: input,
      previous: { name: previous.name, isDefault: previous.isDefault, isPacking: previous.isPacking, active: previous.active },
    } as Prisma.InputJsonValue,
  })
  return station
}

/**
 * Aviso que acompaña a la casilla mientras la puerta de lanzamiento siga cerrada (`PANTALLA_ABIERTA_A_CLIENTES`). La
 * casilla pide `printers:manage`, pero PRENDER pasa por esa puerta y por el plan; apagar siempre se puede.
 */
export const KITCHEN_DISPLAY_NOT_READY_NOTICE =
  'La pantalla de cocina todavía no está lista para clientes. La etapa 3 se construye por fases ' +
  '(docs/superpowers/specs/2026-09-27-kds-etapa-3-design.md); hasta pasar su puerta de calidad sólo Avoqado la prende.'

/** Lo que impide dejar así la pantalla de esa estación. La corre también la vista previa del asistente (hz:3d4be3d8:D1). */
export async function exigirPantallaPosible(
  venueId: string,
  estacion: { sendsComanda: boolean; hasKitchenDisplay: boolean },
  enabled: boolean,
  performedBy?: string,
): Promise<void> {
  assertCabeEnSinComanda(estacion.sendsComanda, { hasKitchenDisplay: enabled })
  if (enabled && !estacion.hasKitchenDisplay) await assertPuedePrenderPantalla(venueId, performedBy)
}

/**
 * Prende o apaga «Se atiende con pantalla de cocina» en UNA estación (etapa 3: permiso `printers:manage` en la ruta).
 * PRENDER pasa por la puerta de lanzamiento y por el plan Pro; apagar siempre se puede. Al pasar de apagada a
 * prendida se sella `kitchenDisplaySince`: la pantalla sólo enseña lo que llegue desde ese momento.
 */
export async function setKitchenDisplay(venueId: string, stationId: string, enabled: boolean, performedBy?: string) {
  const previous = await prisma.printStation.findFirst({ where: { id: stationId, venueId } })
  if (!previous) throw new NotFoundError('Estación no encontrada')
  const prende = enabled && !previous.hasKitchenDisplay
  await exigirPantallaPosible(venueId, previous, enabled, performedBy)
  const station = await prisma.printStation.update({
    where: { id: stationId },
    data: { hasKitchenDisplay: enabled, ...(prende ? { kitchenDisplaySince: new Date() } : {}) },
  })
  void logAction({
    staffId: performedBy ?? null,
    venueId,
    action: 'PRINT_STATION_KITCHEN_DISPLAY_SET',
    entity: 'PrintStation',
    entityId: station.id,
    data: { enabled, previous: previous.hasKitchenDisplay } as Prisma.InputJsonValue,
  })
  return station
}

/** Ola r6 (seguimiento): con planes libres, el plan que la compra le vendería a ese negocio; apagado o con la v1, el de develop. */
export function mensajePantallaSinPlan(venueId: string): Promise<string> {
  return fraseDelCandado('KITCHEN_DISPLAY', venueId, {
    conPlan: plan => `La pantalla de cocina es del plan ${plan}. Mejora tu plan para prenderla.`,
    retirada: 'La pantalla de cocina ya no se incluye en los planes.',
    escribenos: 'La pantalla de cocina no viene en tu plan. Escríbenos para agregarla.',
  })
}

async function assertPuedePrenderPantalla(venueId: string, performedBy?: string): Promise<void> {
  // SUPERADMIN (en la base, no en el token) prende antes del lanzamiento: pilotos y QA de Avoqado.
  if (performedBy && (await isActiveSuperAdmin(performedBy))) return
  if (!PANTALLA_ABIERTA_A_CLIENTES) {
    throw new ForbiddenError(
      'La pantalla de cocina todavía no está disponible para clientes. Pídele a Avoqado que la active.',
      'KITCHEN_DISPLAY_NOT_RELEASED',
    )
  }
  if (!(await venueHasFeatureAccess(venueId, 'KITCHEN_DISPLAY'))) {
    throw new ForbiddenError(await mensajePantallaSinPlan(venueId), 'KITCHEN_DISPLAY_REQUIRES_PRO')
  }
}

export async function deleteStation(venueId: string, stationId: string, performedBy?: string) {
  const station = await prisma.printStation.findFirst({ where: { id: stationId, venueId } })
  if (!station) throw new NotFoundError('Estación no encontrada')
  // FK SetNull en MenuCategory/Product/ProductGroup/OrderItem/PrintJob.printStationId. Codex #4: el negocio primero, como el
  // motor de variantes (cerco → padre → variantes): sin él, el SET NULL esperaba al padre bloqueado mientras la variante
  // nueva, por su FK, esperaba a esta estación: deadlock.
  // hz:e82938e1:D40 (Codex d40-r4 #2): anular una cuenta separada crea un folio de cocina que copia esta estación mientras el SET NULL
  // de aquí espera esa comanda: Postgres corta una de las dos (40P01). La anulación ya se repite sola; el borrado también.
  await withDeadlockRetry(
    async tx => {
      await tx.$queryRaw`SELECT id FROM "Venue" WHERE id = ${venueId} FOR SHARE`
      // Para el historial de cocina (hz:nube0000:na45839e): sus comandas, también las canceladas, se quedan con el nombre. Se sueltan aquí
      // mismo y no en el SET NULL, que las reescribiría a todas otra vez; en SQL, para no mover `updatedAt`.
      await tx.$executeRaw`
        UPDATE "KdsOrder" SET "stationName" = ${station.name}, "printStationId" = NULL
         WHERE "venueId" = ${venueId} AND "printStationId" = ${stationId}`
      await tx.$executeRaw`
        UPDATE "KdsCancelledOrder" SET "stationName" = ${station.name}, "printStationId" = NULL
         WHERE "venueId" = ${venueId} AND "printStationId" = ${stationId}`
      await tx.printStation.delete({ where: { id: stationId } })
    },
    { etiqueta: 'deleteStation' },
  )
  void logAction({
    staffId: performedBy ?? null,
    venueId,
    action: 'PRINT_STATION_DELETED',
    entity: 'PrintStation',
    entityId: stationId,
    data: { name: station.name, wasDefault: station.isDefault } as Prisma.InputJsonValue,
  })
  return { id: stationId, deleted: true }
}

// ── Gateway ─────────────────────────────────────────────────────────
export async function getGateway(venueId: string) {
  await assertVenue(venueId)
  return prisma.printGateway.findUnique({ where: { venueId } })
}

export async function upsertGateway(venueId: string, input: UpsertGatewayInput, performedBy?: string) {
  await assertVenue(venueId)
  const gateway = await prisma.printGateway.upsert({
    where: { venueId },
    create: { venueId, terminalId: input.terminalId, address: input.address ?? null, active: input.active ?? true },
    update: {
      terminalId: input.terminalId,
      address: input.address === undefined ? undefined : input.address,
      active: input.active ?? undefined,
    },
  })
  void logAction({
    staffId: performedBy ?? null,
    venueId,
    action: 'PRINT_GATEWAY_UPSERTED',
    entity: 'PrintGateway',
    entityId: gateway.id,
    data: { terminalId: gateway.terminalId, active: gateway.active } as Prisma.InputJsonValue,
  })
  return gateway
}

// ── Routing (category/product → station) ────────────────────────────
const NADA_SOLO_VALE: SoloVale = { categoryIds: new Set(), areas: [] }

/** «Sólo vale» decora el Ruteo; si su lectura falla, el Ruteo se ve como siempre (y queda en el log). */
async function soloValeSinRomper(venueId: string): Promise<SoloVale> {
  try {
    return await leerSoloVale(venueId)
  } catch (error) {
    logger.warn('[Ruteo] no se pudo calcular «Sólo vale»; se muestra como siempre', { venueId, error })
    return NADA_SOLO_VALE
  }
}

export async function getRouting(venueId: string, query: RoutingQuery = {}) {
  await assertVenue(venueId)
  const hasDefault = (await prisma.printStation.count({ where: { venueId, active: true, isDefault: true } })) > 0
  // Misma cascada del motor: sólo una estación activa del propio venue resuelve la categoría.
  const sinRuta: Prisma.MenuCategoryWhereInput[] = [{ printStationId: null }, { printStation: { isNot: { venueId, active: true } } }]
  const [unroutedCategories, soloVale] = await Promise.all([
    hasDefault ? 0 : prisma.menuCategory.count({ where: { venueId, deletedAt: null, OR: sinRuta } }),
    // La lista de productos de una categoría no lo usa: no se recalcula al desplegarla ni al paginarla (Codex r1 #4).
    query.section === 'products' ? NADA_SOLO_VALE : soloValeSinRomper(venueId),
  ])
  // Aparatos claros: de las «sin ruta», cuántas son «Sólo vale» (su área no manda comanda). Campos nuevos y opcionales: sólo
  // salen si el negocio tiene alguna; `unroutedCategories` no cambia de significado (lo leen dashboards viejos y el MCP).
  const conSoloVale = soloVale.areas.length > 0
  const areaTicketOnlyUnrouted =
    hasDefault || !conSoloVale
      ? 0
      : await prisma.menuCategory.count({ where: { venueId, deletedAt: null, id: { in: [...soloVale.categoryIds] }, OR: sinRuta } })
  const summary = {
    unroutedCategories,
    hasDefault,
    ...(conSoloVale && { areaTicketOnlyUnrouted, areasWithoutComanda: soloVale.areas }),
  }
  if (query.section === 'summary') return { categories: [], products: [], ...summary }

  const categoryWhere: Prisma.MenuCategoryWhereInput = {
    venueId,
    deletedAt: null, // una categoría eliminada ya no se rutea ni se enseña
    ...(query.section && query.search ? { name: { contains: query.search, mode: 'insensitive' } } : {}),
  }
  const productWhere: Prisma.ProductWhereInput = {
    venueId,
    deletedAt: null,
    ...(query.section && query.search ? { name: { contains: query.search, mode: 'insensitive' } } : {}),
    ...(query.section && query.categoryId ? { categoryId: query.categoryId } : {}),
  }
  const categoryPage = (skip: number, take: number) =>
    prisma.menuCategory
      .findMany({
        where: categoryWhere,
        select: { id: true, name: true, printStationId: true, _count: { select: { products: { where: { venueId, deletedAt: null } } } } },
        orderBy: [{ displayOrder: 'asc' }, { id: 'asc' }],
        skip: skip,
        take: take,
      })
      .then(rows =>
        rows.map(({ _count, ...category }) => ({
          ...category,
          productCount: _count.products,
          ...(soloVale.categoryIds.has(category.id) && { areaTicketOnly: true }),
        })),
      )
  const productPage = (skip: number, take: number) =>
    prisma.product
      .findMany({
        where: productWhere,
        // Variantes: la impresora de una talla es de su padre; el dashboard necesita saber cuáles son variantes (campos planos, opcionales).
        select: {
          id: true,
          name: true,
          categoryId: true,
          printStationId: true,
          productGroupId: true,
          productGroup: { select: { name: true } },
        },
        orderBy: [{ name: 'asc' }, { id: 'asc' }],
        skip: skip,
        take: take,
      })
      .then(rows => rows.map(({ productGroup, ...product }) => ({ ...product, productGroupName: productGroup?.name ?? null })))

  if (query.section) {
    const page = Math.max(1, Math.floor(query.page ?? 1))
    const pageSize = Math.min(100, Math.max(1, Math.floor(query.pageSize ?? 50)))
    const skip = (page - 1) * pageSize
    if (query.section === 'categories') {
      const [categories, total] = await Promise.all([categoryPage(skip, pageSize), prisma.menuCategory.count({ where: categoryWhere })])
      return { categories, products: [], ...summary, pagination: { page, pageSize, total, totalPages: Math.ceil(total / pageSize) } }
    }
    const [products, total] = await Promise.all([productPage(skip, pageSize), prisma.product.count({ where: productWhere })])
    return { categories: [], products, ...summary, pagination: { page, pageSize, total, totalPages: Math.ceil(total / pageSize) } }
  }

  // ponytail: legacy O(catálogo), páginas internas de 100; retirar tras desplegar backend → dashboard y migrar clientes viejos.
  const categories = [],
    products = []
  for (let skip = 0; ; skip += 100) {
    const rows = await categoryPage(skip, 100)
    categories.push(...rows)
    if (rows.length < 100) break
  }
  for (let skip = 0; ; skip += 100) {
    const rows = await productPage(skip, 100)
    products.push(...rows)
    if (rows.length < 100) break
  }
  return { categories, products, ...summary }
}

export async function assignRouting(venueId: string, input: AssignRoutingInput, performedBy?: string) {
  await assertVenue(venueId)

  // Validar que todas las estaciones destino existan y sean de este venue.
  const targetStationIds = [
    ...(input.categories ?? []).map(c => c.printStationId),
    ...(input.products ?? []).map(p => p.printStationId),
  ].filter((id): id is string => !!id)
  if (targetStationIds.length > 0) {
    const found = await prisma.printStation.findMany({
      where: { venueId, id: { in: [...new Set(targetStationIds)] } },
      select: { id: true },
    })
    const foundIds = new Set(found.map(s => s.id))
    const missing = [...new Set(targetStationIds)].filter(id => !foundIds.has(id))
    if (missing.length > 0) throw new BadRequestError('Una o más estaciones destino no pertenecen a esta sucursal')
  }

  let categoriesUpdated = 0
  let productsUpdated = 0
  await prisma
    .$transaction(async tx => {
      // Variantes (A9): la impresora de una talla es la de su padre; se cambia desde ese producto, no en la matriz de ruteo.
      await assertNoGroupedProducts(
        tx,
        venueId,
        (input.products ?? []).map(p => p.id),
        'la impresora',
      )
      for (const entry of input.categories ?? []) {
        // venueId en el where = aislamiento multi-tenant (ignora ids ajenos).
        const r = await tx.menuCategory.updateMany({
          where: { id: entry.id, venueId, deletedAt: null }, // una eliminada no se rutea
          data: { printStationId: entry.printStationId },
        })
        categoriesUpdated += r.count
      }
      for (const entry of input.products ?? []) {
        const r = await tx.product.updateMany({ where: { id: entry.id, venueId }, data: { printStationId: entry.printStationId } })
        productsUpdated += r.count
      }
    })
    .catch(e => {
      // Lo agruparon entre la revisión y la escritura: el trigger del escritor único lo frena; 409, nunca 500.
      if (isGroupWriterViolation(e)) throw groupOwnedFieldError('con variantes')
      throw e
    })

  void logAction({
    staffId: performedBy ?? null,
    venueId,
    action: 'PRINT_ROUTING_ASSIGNED',
    entity: 'PrintStation',
    entityId: venueId,
    data: { categoriesUpdated, productsUpdated } as Prisma.InputJsonValue,
  })
  return { categoriesUpdated, productsUpdated }
}

// ── Simulator (preview) ─────────────────────────────────────────────
export async function previewRouting(venueId: string, input: PreviewRoutingInput) {
  const config = await buildPrintConfig(venueId)
  const stationName = new Map(config.stations.map(s => [s.id, s.name]))
  const sinComanda = new Set(config.stations.filter(s => s.sendsComanda === false).map(s => s.id))

  const productIds = [...new Set(input.items.map(i => i.productId))]
  const products = await prisma.product.findMany({
    where: { id: { in: productIds }, venueId },
    select: { id: true, name: true, printStationId: true, category: { select: { printStationId: true } } },
  })
  const productById = new Map(products.map(p => [p.id, p]))

  const missing = productIds.filter(id => !productById.has(id))
  if (missing.length > 0) throw new BadRequestError('Uno o más productos no pertenecen a esta sucursal')

  const items: RoutingItemInput[] = input.items.map((i, idx) => {
    const p = productById.get(i.productId)!
    return {
      orderItemId: `preview_${idx}`,
      productId: p.id,
      productStationId: p.printStationId ?? null,
      categoryStationId: p.category?.printStationId ?? null,
      productName: p.name,
      quantity: i.quantity,
      modifiers: [],
      notes: null,
    }
  })

  const plans = buildTicketPlans(items, routingConfigFrom(config))
  return {
    plans: plans.map(plan => ({
      stationId: plan.stationId,
      stationName: plan.stationId ? (stationName.get(plan.stationId) ?? null) : null,
      unrouted: plan.unrouted,
      // «No lleva comanda»: el simulador dice que ahí no sale papel ni pantalla.
      sendsComanda: !(plan.stationId && sinComanda.has(plan.stationId)),
      lines: plan.lines.map(l => ({ productName: l.productName, quantity: l.quantity })),
    })),
    unrouted: plans.some(p => p.unrouted),
  }
}
