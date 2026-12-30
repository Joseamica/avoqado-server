/** hz:3d4be3d8:D1 · Existencias, catálogo, citas y personal: el asistente no pide un «sí» para algo que el SERVIDOR rechaza. */
const mockJornada = { overtimeMinutes: 30 }
jest.mock('@/services/dashboard/attendance.dashboard.service', () => ({
  ...jest.requireActual('@/services/dashboard/attendance.dashboard.service'),
  // La jornada ya medida: cuánto trabajó de más lo decide el reporte, y aquí sólo importa contra qué se compara lo que se pide.
  getAttendanceReport: async () => ({
    rows: [
      {
        staffVenueId: 'jornada',
        date: '2026-12-01',
        name: 'Ana QA',
        overtimeFingerprint: 'h',
        overtimeApprovedUpdatedAt: null,
        ...mockJornada,
      },
    ],
  }),
}))

import { registerCatalogInBulkTools } from '@/mcp/tools/catalogInBulk'
import { registerCustomerTools } from '@/mcp/tools/customers'
import { registerInterVenueTransferTools } from '@/mcp/tools/interVenueTransfers'
import { registerInventoryTools } from '@/mcp/tools/inventory'
import { registerMenuTools } from '@/mcp/tools/menu'
import { registerPrinterTools } from '@/mcp/tools/printers'
import { registerReservationTools } from '@/mcp/tools/reservations'
import { registerRhTools } from '@/mcp/tools/rh'
import { registerShopifyTools } from '@/mcp/tools/shopify'
import { registerStaffTools } from '@/mcp/tools/staff'
import { createInterVenueTransfer, dispatchInterVenueTransfer } from '@/services/dashboard/interVenueTransfer.service'
import prisma from '@/utils/prismaClient'
import type { Prisma } from '@prisma/client'
import { randomUUID } from 'node:crypto'
import { categoria } from '../../commission/_mundoComisiones'
import { mundoDelAsistente } from './_mundo'
import { sinSiEnVano } from './_sinSiEnVano'

let otra = ''
let moduloNuevo: string | undefined
afterAll(async () => {
  if (!mundo.m) return
  const organizationId = mundo.m.orgId
  const where = { venueId: { in: [mundo.m.venueId, otra] } }
  await prisma.interVenueTransfer.deleteMany({ where: { organizationId } })
  await prisma.rawMaterialMovement.deleteMany({ where })
  await prisma.rawMaterial.deleteMany({ where })
  await prisma.shopifyLocationLink.deleteMany({ where })
  await prisma.shopifyStore.deleteMany({ where: { organizationId } })
  await prisma.reservation.deleteMany({ where })
  await prisma.classSession.deleteMany({ where })
  await prisma.reservationSettings.deleteMany({ where })
  await prisma.timeEntry.deleteMany({ where })
  await prisma.staffAssignment.deleteMany({ where })
  await prisma.staffPosition.deleteMany({ where })
  await prisma.invitation.deleteMany({ where: { organizationId } })
  await prisma.printStation.deleteMany({ where })
  await prisma.product.deleteMany({ where })
  await prisma.productGroup.deleteMany({ where })
  await prisma.catalogVenueRollout.deleteMany({ where })
  await prisma.organizationModule.deleteMany({ where: { organizationId } })
  if (moduloNuevo) await prisma.module.deleteMany({ where: { id: moduloNuevo, organizationModules: { none: {} } } })
  if (otra) await prisma.venue.delete({ where: { id: otra } })
})
const mundo = mundoDelAsistente('sin-si-op', (s, scope) => {
  for (const registrar of [
    registerCatalogInBulkTools,
    registerCustomerTools,
    registerInterVenueTransferTools,
    registerInventoryTools,
    registerMenuTools,
    registerPrinterTools,
    registerReservationTools,
    registerRhTools,
    registerShopifyTools,
    registerStaffTools,
  ])
    registrar(s, scope)
})

const HORA = 3_600_000
let n = 0
const v = () => ({ venueId: mundo.m.venueId })
const producto = async (name: string, datos: Partial<Prisma.ProductUncheckedCreateInput> = {}) =>
  prisma.product.create({ data: { ...v(), name, sku: `SSV-${++n}`, price: 150, categoryId: await categoria(mundo.m), ...datos } })
const insumo = (name: string, datos: Partial<Prisma.RawMaterialUncheckedCreateInput> = {}) =>
  prisma.rawMaterial.create({
    data: {
      ...{ ...v(), name, sku: `SSV-I-${++n}`, category: 'OTHER', unit: 'UNIT', unitType: 'COUNT' },
      ...{ currentStock: 10, minimumStock: 0, reorderPoint: 0, costPerUnit: 30, avgCostPerUnit: 30, ...datos },
    },
  })
const suLugar = (staffId: string) =>
  prisma.staffVenue.findUniqueOrThrow({ where: { staffId_venueId: { staffId, venueId: mundo.m.venueId } } })

// ─── Existencias y catálogo ────────────────────────────────────────────────────────────────────────────────
sinSiEnVano(
  mundo,
  'adjust_stock',
  'quita más de lo que hay',
  { error: 'No alcanza el inventario: hay 5 y el ajuste quita 6. Si alguien vendió o ajustó mientras tanto, actualiza la pantalla.' },
  async () => {
    const p = await producto('Playera azul', { trackInventory: true, inventoryMethod: 'QUANTITY' })
    await prisma.inventory.create({ data: { ...v(), productId: p.id, currentStock: 5 } })
    return { pide: { name: p.name, delta: -6, type: 'adjustment', reason: 'Corrección de conteo' }, corregido: { delta: -5 } }
  },
)
sinSiEnVano(
  mundo,
  'update_raw_material',
  'un insumo comprado a $0',
  {
    error: 'El costo por unidad debe ser mayor a cero. Si lo hacen ustedes y su costo ya va en la receta, marca «Lo hacemos aquí».',
    code: 'COST_REQUIRED',
  },
  async () => {
    const { id: rawMaterialId } = await insumo('Harina')
    return { pide: { rawMaterialId, costPerUnit: 0 }, corregido: { costPerUnit: 25 } }
  },
)
sinSiEnVano(
  mundo,
  'set_raw_material_presentations',
  'dos presentaciones de compra',
  { error: 'Sólo una presentación puede ser la unidad de compra' },
  async () => {
    const { id: rawMaterialId } = await insumo('Vasos')
    const caja = { name: 'Caja', factorToBase: 12, isPurchase: true }
    const paquete = { name: 'Paquete', factorToBase: 6 }
    return {
      pide: { rawMaterialId, presentations: [caja, { ...paquete, isPurchase: true }] },
      corregido: { presentations: [caja, paquete] },
    }
  },
)
sinSiEnVano(
  mundo,
  'receive_inter_venue_transfer',
  'el traslado no ha salido',
  { error: 'No se puede recibir este traslado: ya está aprobado.' },
  async () => {
    const slug = `sin-si-otra-${Date.now()}`
    const datos = { organizationId: mundo.m.orgId, name: 'Almacén', slug, timezone: 'America/Mexico_City', seatCapExempt: true }
    otra = (await prisma.venue.create({ data: datos })).id
    const [de, a] = [await insumo('Café en grano', { venueId: otra, currentStock: 5 }), await insumo('Café en grano', { currentStock: 0 })]
    await prisma.stockBatch.create({
      data: {
        ...{ venueId: otra, rawMaterialId: de.id, batchNumber: 'L-1', unit: 'UNIT', costPerUnit: 30 },
        ...{ initialQuantity: 5, remainingQuantity: 5, receivedDate: new Date() },
      },
    })
    const t = await createInterVenueTransfer(
      otra,
      {
        ...{ mode: 'PUSH', sourceVenueId: otra, destinationVenueId: mundo.m.venueId },
        items: [{ sourceRawMaterialId: de.id, destinationRawMaterialId: a.id, quantity: 1 }],
      },
      mundo.m.owner,
    )
    const items = [{ itemId: t!.items[0].id, quantity: 1 }]
    return {
      pide: { transferId: t!.id, idempotencyKey: randomUUID(), items },
      corregido: async () => {
        await dispatchInterVenueTransfer(otra, t!.id, { items, idempotencyKey: randomUUID() } as never, mundo.m.owner)
        return {}
      },
    }
  },
  'con-llave',
)
sinSiEnVano(
  mundo,
  'set_product_iva',
  'la talla hereda el IVA de su familia',
  { error: 'Este dato se edita en el producto «Playera», no en cada variante.' },
  async () => {
    await prisma.venueIvaPorProducto.upsert({ where: v(), create: v(), update: {} })
    const { id: categoryId } = await prisma.menuCategory.create({ data: { ...v(), name: 'Ropa', slug: `ropa-${mundo.m.key}` } })
    await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT set_config('avoqado.product_group_writer', 'on', true)`
      const { id: productGroupId } = await tx.productGroup.create({ data: { ...v(), name: 'Playera', categoryId } })
      await tx.product.create({
        data: { ...v(), name: 'Playera · M', sku: `SSV-${++n}`, price: 150, categoryId, productGroupId, variantKey: 'M' },
      })
    })
    const suelta = await producto('Gorra suelta')
    return { pide: { name: 'Playera · M', iva: 'IVA_0' }, corregido: { name: suelta.name } }
  },
)
sinSiEnVano(
  mundo,
  'create_products',
  'el catálogo maestro manda en esta sucursal',
  { error: 'Este producto debe crearse o activarse desde el Catálogo maestro.', code: 'CATALOG_GOVERNANCE_REQUIRED' },
  async () => {
    const { orgId: organizationId, owner, venueId } = mundo.m
    const config = {
      ...{ schemaVersion: 1, catalogCoreEnabled: true, identifiersEnabled: false, regionalPricingEnabled: false },
      governanceMode: 'ENFORCED',
    }
    const code = 'MASTER_CATALOG'
    let modulo = await prisma.module.findUnique({ where: { code } })
    if (!modulo) {
      modulo = await prisma.module.create({ data: { code, name: 'Catálogo maestro', scope: 'ORGANIZATION_ONLY', defaultConfig: config } })
      moduloNuevo = modulo.id
    }
    await prisma.organizationModule.create({ data: { organizationId, moduleId: modulo.id, enabled: true, enabledBy: owner, config } })
    await prisma.venue.update({ where: { id: venueId }, data: { catalogGovernanceEnforcedAt: new Date() } })
    const rollout = await prisma.catalogVenueRollout.create({
      data: { organizationId, venueId, governanceState: 'ENFORCED', createdById: owner, updatedById: owner },
    })
    const { id } = await prisma.menuCategory.create({ data: { ...v(), name: `Tazas ${++n}`, slug: `tazas-${mundo.m.key}` } })
    const { name: category } = await prisma.menuCategory.findUniqueOrThrow({ where: { id } })
    return {
      pide: { items: [{ name: 'Taza roja', price: 150, category, sku: `TAZA-${n}` }] },
      corregido: async () => {
        await prisma.catalogVenueRollout.update({ where: { id: rollout.id }, data: { governanceState: 'PAUSED' } })
        return {}
      },
    }
  },
)
it('create_products · la vista previa no espera a quien tiene tomada la sucursal', async () => {
  const { name: category } = await prisma.menuCategory.findFirstOrThrow({ where: v() })
  await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM "Venue" WHERE id = ${mundo.m.venueId} FOR UPDATE`
    const vista = mundo.c.call('create_products', { ...v(), items: [{ name: 'Taza azul', price: 150, category, sku: `TAZA-${++n}` }] })
    const espera = new Promise(r => setTimeout(r, 3000, 'sigue esperando').unref())
    expect(await Promise.race([vista, espera])).toMatchObject({ requiresConfirmation: true })
  })
})
sinSiEnVano(
  mundo,
  'shopify_resync',
  'la tienda todavía se está conectando',
  {
    error: 'La conexión con Shopify no está activa: el cuadre corre solo cuando termine de conectarse o vuelva el permiso.',
    code: 'SHOPIFY_NO_ACTIVA',
  },
  async () => {
    const store = await prisma.shopifyStore.create({
      data: {
        ...{ organizationId: mundo.m.orgId, shopDomain: `${mundo.m.key}.myshopify.com`, appKey: 'PILOTO', scopes: 'read_products' },
        accessTokenCiphertext: Buffer.from('x'),
      },
    })
    const link = await prisma.shopifyLocationLink.create({
      data: { ...v(), storeId: store.id, shopifyLocationId: 'gid://shopify/Location/1', locationName: 'Centro', status: 'CONNECTING' },
    })
    return {
      pide: {},
      corregido: async () => {
        await prisma.shopifyLocationLink.update({ where: { id: link.id }, data: { status: 'ACTIVE' } })
        return {}
      },
    }
  },
)
sinSiEnVano(
  mundo,
  'set_print_station_kitchen_display',
  'la estación no recibe comandas',
  { error: 'Una estación «No lleva comanda» no lleva impresora, empaque, pantalla de cocina ni puede ser la predeterminada.' },
  async () => {
    const { id: stationId } = await prisma.printStation.create({ data: { ...v(), name: 'Barra', sendsComanda: false } })
    return {
      pide: { stationId, enabled: true },
      corregido: async () => {
        await prisma.printStation.update({ where: { id: stationId }, data: { sendsComanda: true } })
        return {}
      },
    }
  },
)

// ─── Citas y clientes ──────────────────────────────────────────────────────────────────────────────────────
sinSiEnVano(
  mundo,
  'change_reservation_class',
  'ya está en esa clase',
  { error: 'La reserva ya está en esa clase.', code: 'ALREADY_IN_CLASS' },
  async () => {
    const yoga = await producto('Yoga', { type: 'CLASS', duration: 60 })
    const sesion = (horas: number) => {
      const startsAt = new Date(Date.now() + horas * HORA)
      const datos = { startsAt, endsAt: new Date(+startsAt + HORA), duration: 60 }
      return prisma.classSession.create({ data: { ...v(), productId: yoga.id, ...datos, capacity: 20 } })
    }
    const [actual, siguiente] = [await sesion(48), await sesion(72)]
    const { startsAt, endsAt } = actual
    const confirmationCode = `RES-${mundo.m.key.slice(-8)}`
    await prisma.reservation.create({
      data: {
        ...{ ...v(), confirmationCode, status: 'CONFIRMED', channel: 'WEB', productId: yoga.id, classSessionId: actual.id },
        ...{ startsAt, endsAt, blockedEndsAt: endsAt, duration: 60, guestName: 'Ana Prueba' },
      },
    })
    return { pide: { confirmationCode, classSessionId: actual.id }, corregido: { classSessionId: siguiente.id } }
  },
)
sinSiEnVano(
  mundo,
  'configure_reservations',
  'aprobar clientes sin pedirles cuenta',
  { error: 'Para aprobar clientes primero activa "Requerir cuenta" en Reservaciones > Configuración: sin cuenta no hay a quién aprobar.' },
  async () => {
    await prisma.reservationSettings.upsert({ where: v(), create: v(), update: {} })
    return { pide: { requireCustomerApproval: true }, corregido: { requireAccount: true } }
  },
)
sinSiEnVano(
  mundo,
  'set_service_staff',
  'una persona inactiva',
  { error: 'Uno o más profesionistas no son miembros activos de esta sucursal' },
  async () => {
    const { id: productId } = await producto('Corte', { type: 'APPOINTMENTS_SERVICE', duration: 60 })
    const bea = await suLugar(mundo.m.bea)
    await prisma.staffVenue.update({ where: { id: bea.id }, data: { active: false } })
    return {
      pide: { productId, staffVenueIds: [bea.id] },
      corregido: async () => {
        await prisma.staffVenue.update({ where: { id: bea.id }, data: { active: true } })
        return {}
      },
    }
  },
)
sinSiEnVano(
  mundo,
  'update_customer_contact',
  'el correo es de otra ficha',
  { error: expect.stringMatching(/^Ya existe un cliente con el correo beto-/) },
  async () => {
    const email = `beto-${Date.now()}@example.test`
    await prisma.customer.create({ data: { ...v(), firstName: 'Beto', lastName: 'Ruiz', email } })
    await prisma.customer.create({ data: { ...v(), firstName: 'Ana', lastName: 'López' } })
    return { pide: { search: 'Ana López', email }, corregido: { email: `ana-${email}` } }
  },
)

// ─── Personal ──────────────────────────────────────────────────────────────────────────────────────────────
sinSiEnVano(
  mundo,
  'approve_overtime',
  'más minutos que los medidos',
  { error: 'No puedes autorizar más de lo trabajado: se midieron 30 minutos' },
  async () => ({
    pide: { staffVenueId: 'jornada', date: '2026-12-01', minutesApproved: 31 },
    corregido: { minutesApproved: 30 },
  }),
  'solo-vista',
)
sinSiEnVano(
  mundo,
  'add_time_entry',
  'la salida es antes de la entrada',
  { error: 'La salida tiene que ser después de la entrada.', code: 'SALIDA_ANTES_DE_ENTRADA' },
  async () => {
    // Ya era del equipo ese día.
    await prisma.staffVenue.update({ where: { id: (await suLugar(mundo.m.ana)).id }, data: { startDate: new Date('2026-11-01') } })
    return {
      pide: { staffId: mundo.m.ana, clockIn: '2026-12-03T18:00', clockOut: '2026-12-03T09:00', reason: 'Olvidó checar' },
      corregido: { clockIn: '2026-12-03T09:00', clockOut: '2026-12-03T18:00' },
    }
  },
)
const checada = (dia: string, datos: Partial<Prisma.TimeEntryUncheckedCreateInput> = {}) =>
  prisma.timeEntry.create({
    data: {
      ...{ ...v(), staffId: mundo.m.ana, status: 'CLOCKED_OUT', totalHours: 9 },
      ...{ clockInTime: new Date(`${dia}T09:00:00-06:00`), clockOutTime: new Date(`${dia}T18:00:00-06:00`), ...datos },
    },
  })
sinSiEnVano(
  mundo,
  'correct_break',
  'termina antes de empezar',
  { error: 'El fin del descanso tiene que ser después de su inicio.', code: 'FIN_ANTES_DEL_INICIO' },
  async () => {
    const { id: timeEntryId } = await checada('2026-12-04')
    const { id: breakId } = await prisma.timeEntryBreak.create({
      data: { timeEntryId, startTime: new Date('2026-12-04T14:30:00-06:00'), endTime: new Date('2026-12-04T15:30:00-06:00') },
    })
    return {
      pide: { timeEntryId, breakId, end: '2026-12-04T14:00', reason: 'Corregir la hora' },
      corregido: { end: '2026-12-04T15:00' },
    }
  },
)
sinSiEnVano(
  mundo,
  'add_break',
  'cae después de su salida',
  { error: 'El descanso tiene que quedar entre la entrada (09:00) y la salida (18:00).', code: 'DESCANSO_FUERA_DEL_TURNO' },
  async () => {
    const { id: timeEntryId } = await checada('2026-12-06')
    return {
      pide: { timeEntryId, start: '2026-12-06T18:00', end: '2026-12-06T18:30', reason: 'No lo marcó' },
      corregido: { start: '2026-12-06T14:00', end: '2026-12-06T14:30' },
    }
  },
)
sinSiEnVano(
  mundo,
  'remove_added_time_entry',
  'ya está aprobada',
  { error: 'Esa checada ya está aprobada: regrésala a pendiente antes de quitarla.', code: 'CHECADA_APROBADA' },
  async () => {
    const { id: timeEntryId } = await checada('2026-12-05', { agregadaAMano: true, validationStatus: 'APPROVED' } as never)
    return {
      pide: { timeEntryId },
      corregido: async () => {
        await prisma.timeEntry.update({ where: { id: timeEntryId }, data: { validationStatus: 'PENDING' } })
        return {}
      },
    }
  },
)
sinSiEnVano(
  mundo,
  'update_staff_member',
  'la dueña está protegida',
  { error: 'No se puede desactivar a un propietario del negocio. Debe modificarse a nivel negocio.' },
  async () => {
    const datos = { email: `${mundo.m.key}-duena@example.test`, firstName: 'Dueña', lastName: 'Protegida', active: true }
    const { id: staffId } = await prisma.staff.create({ data: datos })
    await prisma.staffVenue.create({ data: { ...v(), staffId, role: 'OWNER', active: true } })
    await prisma.staffOrganization.create({ data: { staffId, organizationId: mundo.m.orgId, role: 'OWNER', isPrimary: true } })
    return { pide: { name: 'Dueña Protegida', active: false }, corregido: { name: 'bea QA' } }
  },
)
sinSiEnVano(mundo, 'invite_staff', 'sin correo ni PIN', { error: 'El correo es obligatorio para esta invitación' }, async () => ({
  pide: { firstName: 'Ana', lastName: 'López', role: 'cashier' },
  corregido: { email: `cajera-${Date.now()}@example.test` },
}))
const puesto = (name: string) => prisma.staffPosition.create({ data: { ...v(), name, suggestedRole: 'CASHIER' } })
sinSiEnVano(
  mundo,
  'create_position',
  'ya hay un puesto activo con ese nombre',
  { error: 'Ya existe un puesto llamado «Caja» en esta sucursal.' },
  async () => {
    await puesto('Caja')
    return { pide: { name: 'Caja', suggestedRole: 'CASHIER' }, corregido: { name: 'Caja de noche' } }
  },
)
const asignada = async () => {
  const { id: positionId } = await puesto(`Puesto ${++n}`)
  const datos = { positionId, effectiveFrom: new Date('2026-12-10'), tracksAttendance: true }
  return prisma.staffAssignment.create({ data: { ...v(), staffId: mundo.m.ana, ...datos } })
}
sinSiEnVano(
  mundo,
  'change_staff_assignment',
  'desde antes de que empezara',
  { error: 'La fecha del cambio debe ser posterior al inicio de la asignación.' },
  async () => {
    const { id: assignmentId } = await asignada()
    return { pide: { assignmentId, tracksAttendance: false, fecha: '2026-12-09' }, corregido: { fecha: '2026-12-11' } }
  },
)
sinSiEnVano(
  mundo,
  'end_staff_assignment',
  'termina antes de que empezara',
  { error: 'No puede terminar antes de que empezara.' },
  async () => {
    const { id: assignmentId } = await asignada()
    return { pide: { assignmentId, fecha: '2026-12-09' }, corregido: { fecha: '2026-12-11' } }
  },
)
