/**
 * Una venta que el back-office regresa («Revisar») y quien vendió vuelve a subir cuenta con la fecha de ESA subida, en la lista,
 * el resumen, los reportes y las alertas; la primera queda en `originalCreatedAt`. Con esa fecha se pagan incentivos, así que
 * lo que NO se regresó no se mueve. Contra Postgres real, por los servicios de verdad.
 *   TEST_DATABASE_URL='postgresql://…/avoqado_<tarea>_test_<fecha>' \
 *     npx jest --selectProjects=integration --runInBand --runTestsByPath tests/integration/playtelecom/saleDateOnResubmit.integration.test.ts
 */
import { randomUUID } from 'crypto'
import cuid from 'cuid'
import type { SaleVerificationStatus } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { createOrUpdateProofOfSale, setNumberFromTerminal, type TerminalCapture } from '@/services/tpv/sale-verification.service'
import {
  getSaleVerificationsSummary,
  listSaleVerificationsWithDetails,
  reviewSaleVerification,
} from '@/services/dashboard/sale-verification.dashboard.service'
import {
  editOrgSaleVerification,
  getOrgSalesSummary,
  getSalesByMonth,
  listOrgSaleVerifications,
  reopenOrgSaleVerification,
} from '@/services/dashboard/sale-verification.org.dashboard.service'
import { findDuplicatesForSales, findVerificationIdsWithNumberAlert } from '@/services/playtelecom/linkingNumber.duplicates'

jest.mock('@/communication/sockets', () => ({ __esModule: true, default: { broadcastToUser: jest.fn() } }))
jest.mock('@/services/alerts/opsAlert.service', () => ({ sendOpsAlert: jest.fn() }))

const tag = `fecha-${randomUUID()}`
const ORG = cuid()
const VENDIDA = new Date('2026-11-30T16:15:00.000Z') // 30-nov, 10:15 en el negocio
const NOVIEMBRE = { fromDate: new Date('2026-11-01T06:00:00.000Z'), toDate: new Date('2026-12-01T05:59:59.999Z') }
let venueId = ''
let sinModuloId = ''
let promotor = ''
let oficina = ''
let moduleId = ''
let moduloMio = false
let seq = 0

const hoy = () => ({ fromDate: new Date(Date.now() - 3_600_000), toDate: new Date(Date.now() + 3_600_000) })
const captura = (n = ++seq, capturedAt = new Date()): TerminalCapture => ({
  seq: n,
  deviceId: 'AVQD-1',
  idempotencyKey: randomUUID(),
  capturedAt,
})
const atrasada = () => captura(++seq, new Date(VENDIDA.getTime() + 60_000)) // tomada al vender, antes de que la regresaran

async function venta(v: { status?: SaleVerificationStatus; port?: boolean; photos?: string[]; venue?: string; linking?: string } = {}) {
  const venue = v.venue ?? venueId
  const order = await prisma.order.create({
    data: { venueId: venue, orderNumber: randomUUID(), subtotal: 100, taxAmount: 0, total: 100, createdAt: VENDIDA },
  })
  const payment = await prisma.payment.create({
    data: {
      venueId: venue,
      orderId: order.id,
      amount: 100,
      method: 'CASH',
      status: 'COMPLETED',
      feePercentage: 0,
      feeAmount: 0,
      netAmount: 100,
      createdAt: VENDIDA,
    },
  })
  return prisma.saleVerification.create({
    data: {
      venueId: venue,
      paymentId: payment.id,
      staffId: promotor,
      photos: v.photos ?? ['https://x/v1.jpg'],
      status: v.status ?? 'PENDING',
      isPortabilidad: !!v.port,
      serialNumbers: [`ICC-${randomUUID()}`],
      linkingNumber: v.linking ?? null,
      linkingNumberSource: v.linking ? 'TPV' : null,
      createdAt: VENDIDA,
    },
  })
}

const fila = (id: string) =>
  prisma.saleVerification.findUniqueOrThrow({
    where: { id },
    select: { status: true, createdAt: true, originalCreatedAt: true, payment: { select: { createdAt: true } } },
  })
const regresar = (id: string) =>
  reviewSaleVerification(venueId, {
    saleVerificationId: id,
    reviewedById: oficina,
    decision: 'REJECT',
    rejectionReasons: ['OTHER'],
    reviewNotes: 'Falta la foto completa de la vinculación',
  })
const aprobar = (id: string) => reviewSaleVerification(venueId, { saleVerificationId: id, reviewedById: oficina, decision: 'APPROVE' })
const subir = (
  sv: { id: string; paymentId: string },
  foto: string,
  o: { capture?: TerminalCapture; label?: 'Vinculacion' | 'Portabilidad'; venue?: string; arrivedAt?: Date } = {},
) =>
  createOrUpdateProofOfSale(o.venue ?? venueId, sv.paymentId, [foto], promotor, sv.id, undefined, o.label ?? 'Vinculacion', {
    orgId: ORG,
    capture: o.capture,
    arrivedAt: o.arrivedAt,
  })
const ids = async (rango: { fromDate: Date; toDate: Date }) =>
  (await listOrgSaleVerifications(ORG, { ...rango, pageNumber: 1, pageSize: 100 })).data.map(r => r.id)
const espera = (ms = 15) => new Promise(r => setTimeout(r, ms))

beforeAll(async () => {
  await prisma.organization.create({ data: { id: ORG, name: tag, email: `${ORG}@example.test`, phone: '5500000000' } })
  venueId = (await prisma.venue.create({ data: { organizationId: ORG, name: `${tag} A`, slug: `${tag}-a` } })).id
  sinModuloId = (await prisma.venue.create({ data: { organizationId: ORG, name: `${tag} B`, slug: `${tag}-b` } })).id
  promotor = (await prisma.staff.create({ data: { email: `p-${tag}@example.test`, firstName: 'Ana', lastName: 'Promotora' } })).id
  oficina = (await prisma.staff.create({ data: { email: `o-${tag}@example.test`, firstName: 'Back', lastName: 'Office' } })).id
  for (const venue of [venueId, sinModuloId]) {
    await prisma.staffVenue.create({ data: { staffId: oficina, venueId: venue, role: 'OWNER' } })
  }
  const ya = await prisma.module.findUnique({ where: { code: 'SERIALIZED_INVENTORY' }, select: { id: true } })
  moduloMio = !ya
  moduleId = ya?.id ?? (await prisma.module.create({ data: { code: 'SERIALIZED_INVENTORY', name: 'Serializado', defaultConfig: {} } })).id
  await prisma.organizationModule.create({
    data: { organizationId: ORG, moduleId, enabled: true, enabledBy: oficina, config: { features: { linkingNumber: true } } },
  })
  // La tienda B lo tiene apagado aunque la organización lo tenga prendido.
  await prisma.venueModule.create({ data: { venueId: sinModuloId, moduleId, enabled: false, enabledBy: oficina } })
})

afterAll(async () => {
  const venues = [venueId, sinModuloId].filter(Boolean)
  await prisma.activityLog.deleteMany({ where: { OR: [{ organizationId: ORG }, { venueId: { in: venues } }] } })
  if (venues.length) {
    await prisma.saleVerification.deleteMany({ where: { venueId: { in: venues } } })
    await prisma.payment.deleteMany({ where: { venueId: { in: venues } } })
    await prisma.order.deleteMany({ where: { venueId: { in: venues } } })
    await prisma.venueModule.deleteMany({ where: { venueId: { in: venues } } })
    await prisma.staffVenue.deleteMany({ where: { venueId: { in: venues } } })
  }
  await prisma.organizationModule.deleteMany({ where: { organizationId: ORG } })
  if (moduloMio && moduleId) await prisma.module.deleteMany({ where: { id: moduleId } })
  await prisma.venue.deleteMany({ where: { organizationId: ORG } })
  await prisma.staff.deleteMany({ where: { id: { in: [promotor, oficina].filter(Boolean) } } })
  await prisma.organization.deleteMany({ where: { id: ORG } })
  await prisma.$disconnect()
})

describe('la fecha de una venta regresada que se vuelve a subir', () => {
  it.each([
    ['terminal nueva', true],
    ['terminal vieja, sin captura', false],
  ])('cuenta la hora en que se volvió a subir y guarda la primera (%s); aprobarla no la mueve y el cobro no se toca', async (_n, nueva) => {
    const sv = await venta()
    await regresar(sv.id)
    expect((await fila(sv.id)).createdAt).toEqual(VENDIDA) // regresarla todavía no cambia nada

    const antes = Date.now()
    await subir(sv, 'https://x/v2.jpg', nueva ? { capture: captura() } : {})
    const subida = await fila(sv.id)
    expect(subida.status).toBe('PENDING')
    expect(subida.createdAt.getTime()).toBeGreaterThanOrEqual(antes)
    expect(subida.createdAt.getTime()).toBeLessThanOrEqual(Date.now())
    expect(subida.originalCreatedAt).toEqual(VENDIDA)
    expect(subida.payment.createdAt).toEqual(VENDIDA)

    await espera()
    await aprobar(sv.id)
    expect(await fila(sv.id)).toEqual({ ...subida, status: 'COMPLETED' })
  })

  it('regresada dos veces: cuenta la última subida y la original sigue siendo la primera', async () => {
    const sv = await venta()
    await regresar(sv.id)
    await subir(sv, 'https://x/v2.jpg', { capture: captura() })
    const primera = (await fila(sv.id)).createdAt
    await espera()
    await regresar(sv.id)
    await espera()
    await subir(sv, 'https://x/v3.jpg', { capture: captura() })

    const final = await fila(sv.id)
    expect(final.createdAt.getTime()).toBeGreaterThan(primera.getTime())
    expect(final.originalCreatedAt).toEqual(VENDIDA)
  })

  it('portabilidad con dos fotos: cuenta la segunda, que es la que la deja completa', async () => {
    const sv = await venta({ port: true, photos: ['https://x/v1.jpg', 'https://x/p1.jpg'] })
    await regresar(sv.id)
    await subir(sv, 'https://x/v2.jpg', { capture: captura() })
    const primera = (await fila(sv.id)).createdAt
    await espera()
    await subir(sv, 'https://x/p2.jpg', { capture: captura(), label: 'Portabilidad' })

    const final = await fila(sv.id)
    expect(final.createdAt.getTime()).toBeGreaterThan(primera.getTime())
    expect(final.originalCreatedAt).toEqual(VENDIDA)
  })

  it('corrige sólo el número: también es volver a subirla', async () => {
    const sv = await venta({ linking: '5512345678' })
    await regresar(sv.id)
    await setNumberFromTerminal({
      venueId,
      orgId: ORG,
      staffId: promotor,
      verificationId: sv.id,
      slot: 'VINCULACION',
      number: '5587654321',
      capture: captura(),
    })

    const final = await fila(sv.id)
    expect(final.status).toBe('PENDING')
    expect(final.createdAt.getTime()).toBeGreaterThan(VENDIDA.getTime())
    expect(final.originalCreatedAt).toEqual(VENDIDA)
  })
})

describe('lo que no mueve la fecha', () => {
  const sinMover = async (id: string) => expect(await fila(id)).toMatchObject({ createdAt: VENDIDA, originalCreatedAt: null })

  it('subir o cambiar la foto de una venta que nadie ha regresado', async () => {
    const sv = await venta({ photos: [] })
    await subir(sv, 'https://x/v1.jpg', { capture: captura() })
    await subir(sv, 'https://x/v2.jpg', { capture: captura() })
    await sinMover(sv.id)
  })

  it('el mismo envío que llega dos veces (se perdió la respuesta)', async () => {
    const sv = await venta()
    await regresar(sv.id)
    const c = captura()
    await subir(sv, 'https://x/v2.jpg', { capture: c })
    const primera = await fila(sv.id)
    await espera()
    await subir(sv, 'https://x/v2.jpg', { capture: c })
    expect(await fila(sv.id)).toEqual(primera)
  })

  it('el mismo envío dos veces desde una terminal vieja, que no numera sus capturas', async () => {
    const sv = await venta()
    await regresar(sv.id)
    await subir(sv, 'https://x/v2.jpg')
    const primera = await fila(sv.id)
    await espera()
    await subir(sv, 'https://x/v2.jpg')
    expect(await fila(sv.id)).toEqual(primera)
  })

  it('una terminal vieja que cambia fotos de una venta aprobada: vuelve a revisión, pero nadie la regresó', async () => {
    const sv = await venta({ port: true, photos: ['https://x/v1.jpg', 'https://x/p1.jpg'] })
    await aprobar(sv.id)
    await subir(sv, 'https://x/v2.jpg')
    await subir(sv, 'https://x/p2.jpg', { label: 'Portabilidad' })
    expect((await fila(sv.id)).status).toBe('PENDING')
    await sinMover(sv.id)
  })

  it('la oficina: aprobarla desde «Editar» sin que se vuelva a subir, y reabrir una aprobada', async () => {
    const editada = await venta()
    await regresar(editada.id)
    await editOrgSaleVerification(ORG, {
      saleVerificationId: editada.id,
      editedById: oficina,
      status: 'COMPLETED',
      reason: 'Se regresó por error',
    } as never)
    await sinMover(editada.id)

    const reabierta = await venta()
    await aprobar(reabierta.id)
    await reopenOrgSaleVerification(ORG, { saleVerificationId: reabierta.id, reopenedById: oficina, reason: 'Revisar otra vez' })
    await sinMover(reabierta.id)
  })

  it('la foto original que se quedó en la cola sin red y llega después de que la regresaron; la corrección que sigue sí la mueve', async () => {
    const sv = await venta({ port: true })
    await regresar(sv.id)
    await subir(sv, 'https://x/p1.jpg', { capture: atrasada(), label: 'Portabilidad' })
    expect((await fila(sv.id)).status).toBe('PENDING') // como hoy: vuelve a revisión
    await sinMover(sv.id)

    await subir(sv, 'https://x/v2.jpg', { capture: captura() })
    const final = await fila(sv.id)
    expect(final.createdAt.getTime()).toBeGreaterThan(VENDIDA.getTime())
    expect(final.originalCreatedAt).toEqual(VENDIDA)
  })

  it('el número que se quedó en la cola y llega después de que la regresaron', async () => {
    const sv = await venta()
    await regresar(sv.id)
    await setNumberFromTerminal({
      venueId,
      orgId: ORG,
      staffId: promotor,
      verificationId: sv.id,
      slot: 'VINCULACION',
      number: '5511119999',
      capture: atrasada(),
    })
    await sinMover(sv.id)
  })

  it('un envío retenido que la oficina aplica después: cuenta la hora en que llegó, y nunca regresa una fecha más nueva', async () => {
    const retenida = await venta()
    await regresar(retenida.id)
    await espera()
    const llego = new Date()
    await espera()
    await subir(retenida, 'https://x/v2.jpg', { capture: captura(++seq, llego), arrivedAt: llego })
    expect(await fila(retenida.id)).toMatchObject({ createdAt: llego, originalCreatedAt: VENDIDA })

    await espera()
    await subir(retenida, 'https://x/v3.jpg', { capture: captura() })
    const nueva = await fila(retenida.id)
    await subir(retenida, 'https://x/v4.jpg', { capture: captura(), arrivedAt: llego })
    expect((await fila(retenida.id)).createdAt).toEqual(nueva.createdAt)
  })

  it('una tienda sin inventario serializado', async () => {
    const sv = await venta({ venue: sinModuloId, status: 'FAILED' })
    await subir(sv, 'https://x/v2.jpg', { venue: sinModuloId })
    await sinMover(sv.id)
  })
})

describe('dónde sale', () => {
  it('un cobro sin verificación sigue saliendo por la fecha de su cobro, en la lista y en el resumen', async () => {
    const order = await prisma.order.create({ data: { venueId, orderNumber: randomUUID(), subtotal: 70, taxAmount: 0, total: 70 } })
    const agosto = { fromDate: new Date('2026-08-01T06:00:00.000Z'), toDate: new Date('2026-09-01T05:59:59.999Z') }
    const suelto = await prisma.payment.create({
      data: {
        venueId,
        orderId: order.id,
        amount: 70,
        method: 'CASH',
        status: 'COMPLETED',
        feePercentage: 0,
        feeAmount: 0,
        netAmount: 70,
        createdAt: agosto.toDate, // justo en el extremo
      },
    })
    expect(await ids(agosto)).toEqual([suelto.id])
    expect(await getOrgSalesSummary(ORG, agosto)).toMatchObject({ totalCount: 1, totalRevenue: 70, withoutVerificationCount: 1 })
    expect((await getSaleVerificationsSummary(venueId, agosto.fromDate, agosto.toDate)).withoutVerificationCount).toBe(1)
  })

  it('pasa de su mes al de la subida en la lista, el resumen, el reporte por mes, las alertas y la vista por tienda', async () => {
    const quieta = await venta({ linking: '5511112222' })
    const movida = await venta({ linking: '5511112222' })
    await aprobar(quieta.id)
    const [resumenAntes, tiendaAntes] = [
      await getOrgSalesSummary(ORG, NOVIEMBRE),
      await getSaleVerificationsSummary(venueId, NOVIEMBRE.fromDate, NOVIEMBRE.toDate),
    ]
    expect(await ids(NOVIEMBRE)).toEqual(expect.arrayContaining([quieta.id, movida.id]))

    await regresar(movida.id)
    await subir(movida, 'https://x/v2.jpg', { capture: captura() })
    await aprobar(movida.id)
    const subida = (await fila(movida.id)).createdAt

    // Lista
    const nov = await ids(NOVIEMBRE)
    expect(nov).toContain(quieta.id)
    expect(nov).not.toContain(movida.id)
    const deHoy = (await listOrgSaleVerifications(ORG, { ...hoy(), pageNumber: 1, pageSize: 100 })).data
    expect(deHoy.map(r => r.id)).not.toContain(quieta.id)
    expect(deHoy.find(r => r.id === movida.id)).toMatchObject({ createdAt: subida, originalCreatedAt: VENDIDA })
    // Con sólo un extremo, igual.
    const desde = (await listOrgSaleVerifications(ORG, { fromDate: hoy().fromDate, pageNumber: 1, pageSize: 100 })).data.map(r => r.id)
    expect([desde.includes(movida.id), desde.includes(quieta.id)]).toEqual([true, false])
    const hasta = (await listOrgSaleVerifications(ORG, { toDate: NOVIEMBRE.toDate, pageNumber: 1, pageSize: 100 })).data.map(r => r.id)
    expect([hasta.includes(movida.id), hasta.includes(quieta.id)]).toEqual([false, true])
    // La búsqueda sigue acotada por el rango.
    const buscada = await listOrgSaleVerifications(ORG, { ...NOVIEMBRE, search: movida.serialNumbers[0], pageNumber: 1, pageSize: 100 })
    expect(buscada.data).toEqual([])

    // Resumen: lo que sale de noviembre es justo esa venta, con su importe.
    const resumen = await getOrgSalesSummary(ORG, NOVIEMBRE)
    expect([resumenAntes.totalCount - resumen.totalCount, resumenAntes.totalRevenue - resumen.totalRevenue]).toEqual([1, 100])
    expect(resumen.totalCount).toBe(
      (await listOrgSaleVerifications(ORG, { ...NOVIEMBRE, pageNumber: 1, pageSize: 1 })).pagination.totalCount,
    )
    const resumenHoy = await getOrgSalesSummary(ORG, hoy())
    expect(resumenHoy.totalCount).toBe(deHoy.length)

    // Reporte por mes, con las confirmadas del mismo rango que el resumen.
    const meses = await getSalesByMonth(ORG, NOVIEMBRE)
    expect(meses.reduce((n, m) => n + m.count, 0)).toBe(resumen.completedCount)

    // Alertas de número: los mismos extremos que la lista, y la coincidencia enseña la fecha que la lista enseña.
    const alertas = (r: { fromDate: Date; toDate: Date }) =>
      findVerificationIdsWithNumberAlert(ORG, 'duplicate', { from: r.fromDate, to: r.toDate })
    expect(await alertas(NOVIEMBRE)).toEqual([quieta.id])
    expect(await alertas(hoy())).toEqual([movida.id])
    const dup = await findDuplicatesForSales(ORG, [
      { key: quieta.id, verificationId: quieta.id, iccid: quieta.serialNumbers[0], linkingNumber: '5511112222', portedNumber: null },
    ])
    expect(JSON.stringify(dup.get(quieta.id))).toContain(subida.toISOString())

    // Por tienda.
    const tienda = await listSaleVerificationsWithDetails(venueId, { ...NOVIEMBRE, pageNumber: 1, pageSize: 100 })
    const deTienda = tienda.data.map(r => r.id)
    expect([deTienda.includes(movida.id), deTienda.includes(quieta.id)]).toEqual([false, true])
    const resumenTienda = await getSaleVerificationsSummary(venueId, NOVIEMBRE.fromDate, NOVIEMBRE.toDate)
    expect(tiendaAntes.totalCount - resumenTienda.totalCount).toBe(1)
  })
})
