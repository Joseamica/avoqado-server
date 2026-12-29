/**
 * hz:3d4be3d8:D3 · contra PostgreSQL real: el tope de 200 descuentos que se ponen solos, y dos personas que editan el mismo descuento, valen
 * también a la vez. Una barrera retiene el candado del negocio o la fila hasta que las dos peticiones lo están esperando.
 *
 * Sólo contra una base DESECHABLE (`avq-verify` la crea), nunca av-db-25.
 */
import type { Prisma } from '@prisma/client'
import type { Request, Response } from 'express'

import { cruzar } from '../../__helpers__/candadosDePostgres'
import * as movilCupones from '@/controllers/mobile/coupon.mobile.controller'
import * as movil from '@/controllers/mobile/discount.mobile.controller'
import { bulkGenerateCouponCodes, createCouponCode, updateCouponCode } from '@/services/dashboard/coupon.dashboard.service'
import { assignDiscountToCustomer, createDiscount, updateDiscount } from '@/services/dashboard/discount.dashboard.service'
import { motivoNoEntraSolo, CAMPOS_PARA_ENTRAR_SOLO } from '@/services/shared/descuentoSoloEnLaCaja'
import prisma from '@/utils/prismaClient'

const suffix = `auto-tope-${Date.now()}`
let orgId: string
let venueId: string

const MARCADO = {
  name: 'Martes',
  type: 'PERCENTAGE' as const,
  value: 20,
  scope: 'ITEM' as const,
  targetItemIds: ['p1'],
  autoApplyInPos: true,
}

type Retener = (tx: Prisma.TransactionClient) => Promise<unknown>
const elNegocio: Retener = tx => tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`automaticos:${venueId}`}, 0))::text`
const laFila =
  (id: string): Retener =>
  tx =>
    tx.$queryRaw`SELECT id FROM "Discount" WHERE id = ${id} FOR UPDATE`

/** Corre las dos con eso retenido, y lo suelta cuando ambas ya lo están esperando. */
async function aLaVez(retener: Retener, a: () => Promise<unknown>, b: () => Promise<unknown>) {
  let soltar!: () => void
  const suelta = new Promise<void>(r => (soltar = r))
  let tomado!: () => void
  const listo = new Promise<void>(r => (tomado = r))
  const barrera = prisma.$transaction(
    async tx => {
      await retener(tx)
      tomado()
      await suelta
    },
    { timeout: 20_000 },
  )
  await listo
  const dos = Promise.allSettled([a(), b()])
  try {
    await esperarQueEsperen(2)
  } finally {
    soltar()
    await barrera
  }
  return dos
}

async function esperarQueEsperen(cuantas: number) {
  for (let i = 0; i < 200; i++) {
    const [{ n }] = await prisma.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock'`
    if (n >= cuantas) return
    await new Promise(r => setTimeout(r, 25))
  }
  throw new Error(`No llegaron ${cuantas} peticiones a esperar el candado en 5 s`)
}

const rechazos = (r: PromiseSettledResult<unknown>[]) =>
  r.flatMap(x => (x.status === 'rejected' ? [{ status: x.reason.statusCode, code: x.reason.code }] : []))
const prendidos = () => prisma.discount.count({ where: { venueId, autoApplyInPos: true, active: true } })

beforeAll(async () => {
  orgId = (
    await prisma.organization.create({
      data: { name: `Org ${suffix}`, email: `${suffix}@example.test`, phone: '0000000000' },
      select: { id: true },
    })
  ).id
  venueId = (
    await prisma.venue.create({
      data: { organizationId: orgId, name: `Venue ${suffix}`, slug: `venue-${suffix}`, timezone: 'America/Mexico_City' },
      select: { id: true },
    })
  ).id
})

afterEach(async () => {
  if (!venueId) return
  await prisma.discount.deleteMany({ where: { venueId } })
})

afterAll(async () => {
  if (!venueId || !orgId) return
  await prisma.activityLog.deleteMany({ where: { venueId } })
  await prisma.venue.deleteMany({ where: { id: venueId } })
  await prisma.organization.deleteMany({ where: { id: orgId } })
})

it('🔴 con 199 prendidos, dos altas a la vez dejan 200 y una recibe 409', async () => {
  await prisma.discount.createMany({ data: Array.from({ length: 199 }, (_, i) => ({ ...MARCADO, venueId, name: `D${i}` })) })
  const resultado = await aLaVez(
    elNegocio,
    () => createDiscount(venueId, { ...MARCADO }),
    () => createDiscount(venueId, { ...MARCADO }),
  )
  expect(rechazos(resultado)).toEqual([{ status: 409, code: 'AUTO_POS_TOPE' }])
  expect(await prendidos()).toBe(200)
})

const porElPanel = (id: string, cambio: object) => updateDiscount(venueId, id, cambio)
const enLaApp = async (accion: (req: Request, res: Response) => Promise<unknown>, params: object, body: object) => {
  const res: any = { statusCode: 200 }
  res.status = (n: number) => ((res.statusCode = n), res)
  res.json = (cuerpo: any) => (res.body = cuerpo)
  await accion({ params: { venueId, ...params }, body } as unknown as Request, res as Response)
  if (res.statusCode >= 400) throw Object.assign(new Error(res.body.message), { statusCode: res.statusCode, code: res.body.code })
}
const porLaApp = (id: string, cambio: object) => enLaApp(movil.updateDiscount, { discountId: id }, cambio)

describe.each([
  ['los dos en el panel', porElPanel, porElPanel],
  ['«Caja» en el panel y lo otro en la app', porElPanel, porLaApp],
])('🔴 dos personas editan el mismo a la vez · %s', (_n, quienMarca, quienCondiciona) => {
  it.each([{ requiresApproval: true }, { minPurchaseAmount: 100 }])(
    'una marca «Caja» y la otra pone %j: nunca quedan las dos',
    async condicion => {
      const { id } = await createDiscount(venueId, { ...MARCADO, autoApplyInPos: false })
      const resultado = await aLaVez(
        laFila(id),
        () => quienMarca(id, { autoApplyInPos: true }),
        () => quienCondiciona(id, condicion),
      )
      expect(rechazos(resultado)).toEqual([{ status: 400, code: 'AUTO_POS_NO_APLICA' }])
      const queda = await prisma.discount.findUniqueOrThrow({
        where: { id },
        select: { ...CAMPOS_PARA_ENTRAR_SOLO, autoApplyInPos: true },
      })
      expect(queda.autoApplyInPos).toBe(motivoNoEntraSolo(queda) === null)
    },
  )
})

it('un cupón o una asignación apagados no estorban para marcarlo; activos, sí', async () => {
  const { id } = await createDiscount(venueId, { ...MARCADO, autoApplyInPos: false })
  const cliente = await prisma.customer.create({ data: { venueId, firstName: 'Prueba' }, select: { id: true } })
  const cupon = await prisma.couponCode.create({ data: { discountId: id, code: `C-${suffix}`.toUpperCase(), active: false } })
  const asignacion = await prisma.customerDiscount.create({ data: { discountId: id, customerId: cliente.id, active: false } })
  const marcar = () => updateDiscount(venueId, id, { autoApplyInPos: true })

  await prisma.customerDiscount.update({ where: { id: asignacion.id }, data: { active: true } })
  await expect(marcar()).rejects.toMatchObject({ code: 'AUTO_POS_NO_APLICA', message: expect.stringContaining('asignado a clientes') })
  await prisma.customerDiscount.update({ where: { id: asignacion.id }, data: { active: false } })
  await prisma.couponCode.update({ where: { id: cupon.id }, data: { active: true } })
  await expect(marcar()).rejects.toMatchObject({ code: 'AUTO_POS_NO_APLICA', message: expect.stringContaining('Tiene un cupón') })
  await prisma.couponCode.update({ where: { id: cupon.id }, data: { active: false } })
  await marcar()
  expect(await prendidos()).toBe(1)
})

/** Cada puerta que le deja a un descuento un cupón o un cliente activos. */
const PUERTAS: Array<[string, (d: { id: string; cuponId: string; clienteId: string; code: string }) => Promise<unknown>]> = [
  ['un cupón nuevo, en el panel o por el asistente', d => createCouponCode(venueId, { discountId: d.id, code: d.code })],
  ['un cupón nuevo, en la app', d => enLaApp(movilCupones.createCoupon, {}, { discountId: d.id, code: d.code })],
  ['reactivar un cupón, en el panel', d => updateCouponCode(venueId, d.cuponId, { active: true })],
  ['reactivar un cupón, en la app', d => enLaApp(movilCupones.updateCoupon, { couponId: d.cuponId }, { active: true })],
  ['cupones en lote', d => bulkGenerateCouponCodes(venueId, { discountId: d.id, quantity: 2 })],
  ['un cliente nuevo', d => assignDiscountToCustomer(venueId, d.id, d.clienteId)],
  ['un cliente que se había quitado', d => assignDiscountToCustomer(venueId, d.id, d.clienteId)],
]

describe.each(PUERTAS)('🔴 una persona marca «Caja» y otra, a la vez, le pone %s: nunca quedan las dos', (puerta, abrir) => {
  const FILA = /FROM "Discount"[\s\S]*FOR NO KEY UPDATE/
  const intentar = (accion: () => Promise<unknown>) =>
    accion().then(
      () => 'guardado',
      e => `${e.statusCode} ${e.code}`,
    )
  let n = 0
  const preparar = async () => {
    const code = `R${++n}-${suffix}`.toUpperCase()
    const { id } = await createDiscount(venueId, { ...MARCADO, autoApplyInPos: false })
    const cliente = await prisma.customer.create({ data: { venueId, firstName: 'Prueba' }, select: { id: true } })
    const cupon = await prisma.couponCode.create({ data: { discountId: id, code: `V${code}`.slice(0, 30), active: false } })
    if (puerta.includes('se había quitado'))
      await prisma.customerDiscount.create({ data: { discountId: id, customerId: cliente.id, active: false } })
    const d = { id, cuponId: cupon.id, clienteId: cliente.id, code: code.slice(0, 30) }
    return { marcar: () => intentar(() => updateDiscount(venueId, id, { autoApplyInPos: true })), otra: () => intentar(() => abrir(d)), id }
  }
  const comoQuedo = async (id: string) => {
    const d = await prisma.discount.findUniqueOrThrow({ where: { id }, select: { ...CAMPOS_PARA_ENTRAR_SOLO, autoApplyInPos: true } })
    return { caja: d.autoApplyInPos, activos: d.couponCodes.length + d.customerDiscounts.length }
  }

  it('si «Caja» va primero, la otra espera y se le dice que no', async () => {
    const { marcar, otra, id } = await preparar()
    expect(await cruzar(prisma, marcar, otra, FILA)).toEqual(['guardado', '400 AUTO_POS_NO_APLICA'])
    expect(await comoQuedo(id)).toEqual({ caja: true, activos: 0 })
  })

  it('si la otra va primero, «Caja» espera y se le dice que no', async () => {
    const { marcar, otra, id } = await preparar()
    expect(await cruzar(prisma, otra, marcar, FILA)).toEqual(['guardado', '400 AUTO_POS_NO_APLICA'])
    expect(await comoQuedo(id)).toEqual({ caja: false, activos: 1 })
  })
})
