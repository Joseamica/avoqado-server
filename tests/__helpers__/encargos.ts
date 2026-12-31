/** Encargos contra Postgres real: negocio, sucursales con los ajustes prendidos, clientes y cotizaciones de prueba. */
import { randomUUID } from 'crypto'
import type { Prisma } from '@prisma/client'
import cuid from 'cuid'
import { guardarAjustes, leerAjustes } from '@/services/workOrders/ajustes.service'
import { aprobarPorPersonal, mandar as mandarCotizacion } from '@/services/workOrders/cotizacion.service'
import type { AjustesInput, BorradorInput, CrearInput, PiezaInput } from '@/services/workOrders/tipos'
import prisma from '@/utils/prismaClient'

export const pieza = (cambios: Partial<PiezaInput> = {}): PiezaInput => ({
  title: 'Pieza',
  fields: [],
  lines: [{ concept: 'Trabajo', quantity: 1, unitPrice: 100 }],
  ...cambios,
})

export const borrador = (cambios: Partial<BorradorInput> = {}): BorradorInput => ({
  ivaTratamiento: 'IVA_16',
  pieces: [pieza()],
  depositAmount: 0,
  validUntil: '2099-12-31',
  promisedOn: null,
  promisedTime: null,
  terms: null,
  ...cambios,
})

export const alta = (customerId: string, cambios: Partial<CrearInput> = {}): CrearInput => ({
  altaKey: randomUUID(),
  customerId,
  draft: borrador(),
  ...cambios,
})

/** Sólo `Date` es simulado: los temporizadores siguen reales, que Prisma los usa. */
export const reloj = (iso: string) =>
  jest.useFakeTimers({
    now: new Date(iso),
    doNotFake: [
      'hrtime',
      'nextTick',
      'performance',
      'queueMicrotask',
      'setImmediate',
      'clearImmediate',
      'setInterval',
      'clearInterval',
      'setTimeout',
      'clearTimeout',
    ],
  })

export function escenarioDeEncargos() {
  const venueIds: string[] = []
  const staffIds: string[] = []
  let orgId: string | undefined

  const negocio = async () => {
    orgId ??= (
      await prisma.organization.create({
        data: { name: 'ITEST Encargos', email: `itest-encargos-${randomUUID()}@example.test`, phone: '5550000000' },
      })
    ).id
    return orgId
  }

  const ajustar = async (venueId: string, cambios: Partial<AjustesInput> = {}) => {
    const { version, enabled, fields, stages } = await leerAjustes(venueId, { verCostos: false })
    return guardarAjustes(
      venueId,
      {
        enabled: enabled || version === 0,
        preset: 'general',
        itemNoun: 'pieza',
        depositPercent: 50,
        validityDays: 7,
        ivaTratamiento: 'IVA_16',
        terms: null,
        howToPay: null,
        contactPhone: null,
        satProductKey: null,
        satUnitKey: null,
        fields: version === 0 ? [{ label: 'Medidas', visibleToCustomer: false }] : fields,
        stages: version === 0 ? [{ name: 'Por empezar' }] : stages.map(({ id, name }) => ({ id, name })),
        expectedVersion: version,
        ...cambios,
      },
      { staffId: await persona(), verCostos: false },
    )
  }

  /** Con Encargos prendido, un dato privado («Medidas») y una etapa. */
  const sucursal = async (timezone = 'America/Mexico_City') => {
    const nombre = `itest-encargos-${randomUUID()}`
    const { id } = await prisma.venue.create({ data: { organizationId: await negocio(), name: nombre, slug: nombre, timezone } })
    venueIds.push(id)
    await ajustar(id)
    return id
  }

  /** Con `venueId`, además trabaja en esa sucursal. */
  const persona = async (venueId?: string, activa = true) => {
    const { id } = await prisma.staff.create({
      data: { email: `itest-encargos-${randomUUID()}@example.test`, firstName: 'Persona', lastName: 'Prueba' },
    })
    staffIds.push(id)
    if (venueId) await prisma.staffVenue.create({ data: { staffId: id, venueId, role: 'MANAGER', active: activa } })
    return id
  }

  const cliente = async (venueId: string, cambios: Partial<Prisma.CustomerUncheckedCreateInput> = {}) =>
    (await prisma.customer.create({ data: { venueId, firstName: 'Cliente', lastName: 'Prueba', ...cambios } })).id

  const foto = async (itemId: string) => {
    const nombre = randomUUID()
    const { id } = await prisma.workOrderFile.create({
      data: { itemId, clientKey: nombre, path: `private/test/encargos/${nombre}.png`, mimeType: 'image/png', sizeBytes: 1 },
    })
    return id
  }

  const mandar = async (workOrderId: string) => {
    const { venueId, version } = await prisma.workOrder.findUniqueOrThrow({ where: { id: workOrderId } })
    await mandarCotizacion(venueId, workOrderId, version, { staffId: await persona(), verCostos: false, verLiga: true })
  }

  /** El personal aprueba lo más nuevo que falta. */
  const aprobar = async (workOrderId: string) => {
    const { venueId, version } = await prisma.workOrder.findUniqueOrThrow({ where: { id: workOrderId } })
    const { number } = await prisma.workOrderQuote.findFirstOrThrow({ where: { workOrderId }, orderBy: { number: 'desc' } })
    await aprobarPorPersonal(
      venueId,
      workOrderId,
      { expectedVersion: version, quoteNumber: number },
      { staffId: await persona(), verCostos: false, verLiga: true },
    )
  }

  /** `n` encargos de un jalón, como los deja el servicio: para llenar la lista y el tablero. Aprobados si traen etapa. */
  const muchos = async (venueId: string, n: number, { stageId, piezas = 1 }: { stageId?: string; piezas?: number } = {}) => {
    const customerId = await cliente(venueId)
    const { _max } = await prisma.workOrder.aggregate({ where: { venueId }, _max: { number: true } })
    const ahora = new Date()
    const filas = Array.from({ length: n }, (_, i) => ({ id: cuid(), quoteId: cuid(), number: (_max.number ?? 0) + i + 1 }))
    const items = filas.flatMap(f => Array.from({ length: piezas }, (_, position) => ({ ...f, itemId: cuid(), position })))
    await prisma.workOrder.createMany({
      data: filas.map(({ id, number }) => ({
        id,
        number,
        venueId,
        customerId,
        customerName: `Cliente ${number}`,
        altaKey: cuid(),
        publicToken: cuid(),
        ivaTratamiento: 'IVA_16',
      })),
    })
    await prisma.workOrderQuote.createMany({
      data: filas.map(f => ({
        id: f.quoteId,
        workOrderId: f.id,
        number: 1,
        ivaTratamiento: 'IVA_16',
        total: 100,
        depositAmount: 0,
        validUntil: ahora,
        ...(stageId && { sentAt: ahora, acceptedAt: ahora, acceptedVia: 'STAFF' }),
      })),
    })
    await prisma.workOrderItem.createMany({
      data: items.map(i => ({
        id: i.itemId,
        workOrderId: i.id,
        title: `Pieza ${i.position}`,
        ...(stageId && { stageId, addedAt: ahora }),
      })),
    })
    await prisma.workOrderQuoteItem.createMany({
      data: items.map(i => ({
        quoteId: i.quoteId,
        itemId: i.itemId,
        position: i.position,
        title: `Pieza ${i.position}`,
        total: 100,
        fields: [],
      })),
    })
    if (stageId)
      await prisma.$executeRaw`
        UPDATE "WorkOrder" w SET status = 'ACCEPTED', "currentQuoteId" = q.id, "acceptedQuoteId" = q.id
        FROM "WorkOrderQuote" q WHERE q."workOrderId" = w.id AND w.id = ANY(${filas.map(f => f.id)})`
    return items.map(i => i.itemId)
  }

  const limpiar = async () => {
    // Sin fixture no se limpia nada: un filtro con ids undefined borraría tablas enteras.
    if (orgId && venueIds.length > 0) {
      const deEstas = { venueId: { in: venueIds } }
      await prisma.activityLog.deleteMany({ where: deEstas })
      await prisma.workOrder.deleteMany({ where: deEstas })
      await prisma.customer.deleteMany({ where: deEstas })
      await prisma.venue.deleteMany({ where: { id: { in: venueIds } } })
    }
    if (staffIds.length > 0) await prisma.staff.deleteMany({ where: { id: { in: staffIds } } })
    if (orgId) await prisma.organization.deleteMany({ where: { id: orgId } })
    await prisma.$disconnect()
  }

  return { sucursal, ajustar, persona, cliente, foto, mandar, aprobar, muchos, limpiar }
}
