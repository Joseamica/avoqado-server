/**
 * Un cobro al que se le calcula el costo DESPUÉS usa la tarifa y el costo que regían en su fecha, aunque ya se hayan apagado
 * (hz:19df0a5a:D4). Cambiar una tarifa apaga la anterior con `effectiveTo: ahora`, y el cálculo tardío ya no la encontraba.
 *
 * Contra Postgres de verdad: lo que se prueba es la vigencia y el desempate que decide la base.
 */
import { randomUUID } from 'crypto'
import prisma from '@/utils/prismaClient'
import { guardarCostoDeLaCuenta, guardarTarifaDelNegocio } from '@/services/dashboard/cost-management.service'
import { getEffectivePricingForSlot } from '@/services/organization-payment-config.service'
import {
  createTransactionCost,
  findActiveProviderCostStructure,
  findActiveVenuePricingStructure,
} from '@/services/payments/transactionCost.service'
import { recordFastPayment } from '@/services/tpv/payment.tpv.service'
import { deactivateCostStructure } from '@/services/superadmin/providerCostStructure.service'
import { createVenuePricingStructure, deactivatePricingStructure } from '@/services/superadmin/venuePricing.service'
import { crearFixture, exigir, exigirBaseDesechable, type Fixture } from './webhookCheckpoint.fixture'

jest.mock('@/communication/sockets/managers/socketManager', () => {
  const sm = { getServer: jest.fn(() => null), getBroadcastingService: jest.fn(() => null) }
  return { __esModule: true, default: sm, socketManager: sm }
})
jest.mock('@/services/alerts/opsAlert.service', () => ({ sendOpsAlert: jest.fn() }))
jest.mock('@/services/dashboard/activity-log.service', () => ({ __esModule: true, logAction: jest.fn(async () => undefined) }))

const DIA = 24 * 60 * 60 * 1000
const hace = (dias: number) => new Date(Date.now() - dias * DIA)
const mas = (fecha: Date, ms: number) => new Date(fecha.getTime() + ms)
const SIEMPRE = new Date('2025-01-01T00:00:00Z')
const tasas = (pct: number) => {
  const t = pct / 100
  return { debitRate: t, creditRate: t, amexRate: t, internationalRate: t, includesTax: true }
}

let f: Fixture
let providerId: string
beforeAll(async () => {
  exigirBaseDesechable()
  f = await crearFixture('desufecha')
  providerId = (await prisma.merchantAccount.findUniqueOrThrow({ where: { id: f.merchantId } })).providerId
})
afterAll(() => f?.destruir())
beforeEach(() => f.conTarifas()) // negocio 2.5 % + $0.50 y costo 2 % + $0.30, desde 2025
afterEach(async () => {
  await f.limpiar()
  await f.sinTarifas()
  await prisma.organizationPricingStructure.deleteMany({ where: { organizationId: f.fixture } })
})

const cobrar = async (merchantAccountId = f.merchantId) =>
  recordFastPayment(
    f.venueId,
    {
      ...f.registroDeLaTerminal({ attemptId: randomUUID(), tarjeta: { cardBrand: 'VISA', maskedPan: '****1234', entryMode: 'CHIP' } }),
      merchantAccountId,
    },
    f.staffId,
  )
/** Un cobro de $100 de esa fecha, sin tarifa congelada y sin costo: el que se calcula después. */
const cobroSinCosto = async (createdAt: Date, merchantAccountId?: string) => {
  const { id } = await cobrar(merchantAccountId)
  await prisma.transactionCost.deleteMany({ where: { paymentId: id } })
  await prisma.$executeRaw`UPDATE "Payment" SET "processorData" = "processorData" - 'pricing' - 'costPending' - 'pricingSlot' WHERE "id" = ${id}`
  await prisma.payment.update({ where: { id }, data: { createdAt } })
  return id
}
const calcular = async (paymentId: string) => {
  await createTransactionCost(paymentId)
  const c = await exigir(prisma.transactionCost.findUnique({ where: { paymentId } }))
  return { negocio: Number(c.venueRate) * 100, costo: Number(c.providerRate) * 100 }
}

type Version = { pct: number; desde: Date; hasta?: Date | null; activa?: boolean }
const fila = ({ pct, desde, hasta = null, activa = true }: Version) => ({
  ...tasas(pct),
  effectiveFrom: desde,
  effectiveTo: hasta,
  active: activa,
})
const enElNegocio = (v: Version, accountType: 'PRIMARY' | 'SECONDARY' = 'PRIMARY') =>
  prisma.venuePricingStructure.create({ data: { venueId: f.venueId, accountType, ...fila(v) } })
const enLaOrganizacion = (v: Version) =>
  prisma.organizationPricingStructure.create({ data: { organizationId: f.fixture, accountType: 'PRIMARY', ...fila(v) } })
const enElProcesador = (v: Version) =>
  prisma.providerCostStructure.create({ data: { providerId, merchantAccountId: f.merchantId, ...fila(v) } })

describe('el costo de un cobro que se calcula después de cambiar la tarifa', () => {
  it('entre dos cambios hechos desde el panel usa la tarifa y el costo de su fecha', async () => {
    for (const [dias, pct] of [
      [15, 3],
      [5, 4],
    ]) {
      const ahora = hace(dias)
      const comun = { ...tasas(pct), effectiveFrom: ahora.toISOString() }
      await guardarTarifaDelNegocio({ venueId: f.venueId, accountType: 'PRIMARY', ...comun }, null, ahora)
      await guardarCostoDeLaCuenta({ providerId, merchantAccountId: f.merchantId, ...comun, ...tasas(pct - 1) }, null, ahora)
    }

    expect(await calcular(await cobroSinCosto(hace(20)))).toEqual({ negocio: 2.5, costo: 2 })
    expect(await calcular(await cobroSinCosto(hace(10)))).toEqual({ negocio: 3, costo: 2 })
    expect(await calcular(await cobroSinCosto(hace(1)))).toEqual({ negocio: 4, costo: 3 })
  })

  it('la tarifa apagada del negocio va antes que la de la organización, que entonces no regía', async () => {
    await enLaOrganizacion({ pct: 9, desde: SIEMPRE })
    const { id } = await prisma.venuePricingStructure.findFirstOrThrow({ where: { venueId: f.venueId } })
    const p = await cobroSinCosto(hace(1))
    await deactivatePricingStructure(id)

    expect(await calcular(p)).toEqual({ negocio: 2.5, costo: 2 })
  })

  it('si el negocio no tenía propia, toma la apagada de la organización', async () => {
    const p = await cobroSinCosto(hace(10))
    await prisma.venuePricingStructure.deleteMany({ where: { venueId: f.venueId } })
    await enLaOrganizacion({ pct: 6, desde: SIEMPRE, hasta: hace(5), activa: false })
    await enLaOrganizacion({ pct: 7, desde: hace(5) })

    expect(await calcular(p)).toEqual({ negocio: 6, costo: 2 })
  })

  it('la apagada de la segunda cuenta va antes que la tarifa de la principal', async () => {
    const { id: segunda } = await f.afiliacionSecundaria()
    await f.sinTarifas()
    await f.conTarifas({ secundaria: { merchantAccountId: segunda, tasas: { creditRate: 0.08 } } })
    const p = await cobroSinCosto(hace(1), segunda)
    const { id } = await prisma.venuePricingStructure.findFirstOrThrow({ where: { venueId: f.venueId, accountType: 'SECONDARY' } })
    await deactivatePricingStructure(id)

    expect(await calcular(p)).toEqual({ negocio: 8, costo: 2 })
  })

  it('una tarifa mal capturada y corregida el mismo día no revive cuando también se apaga la que la corrigió', async () => {
    await prisma.venuePricingStructure.deleteMany({ where: { venueId: f.venueId } })
    const alcance = { venueId: f.venueId, accountType: 'PRIMARY' as const }
    await createVenuePricingStructure({ ...alcance, ...tasas(33), effectiveFrom: new Date() })
    const p = await cobroSinCosto(new Date())
    const hoyDelPanel = new Date(new Date().toLocaleDateString('en-CA', { timeZone: 'America/Mexico_City' }))
    const buena = await createVenuePricingStructure({ ...alcance, ...tasas(3), effectiveFrom: hoyDelPanel })
    await deactivatePricingStructure(buena.id)

    expect(await prisma.venuePricingStructure.count({ where: { ...alcance, active: true } })).toBe(0)
    expect(await calcular(p)).toEqual({ negocio: 3, costo: 2 })
  })
})

describe('qué versión apagada cuenta', () => {
  const fecha = hace(10)
  const lectores = {
    'tarifa del negocio': {
      sembrar: (v: Version) => enElNegocio(v),
      leer: (aunqueApagada: boolean) => findActiveVenuePricingStructure(f.venueId, 'PRIMARY', fecha, prisma, { aunqueApagada }),
    },
    'tarifa de la organización': {
      sembrar: enLaOrganizacion,
      leer: (aunqueApagada: boolean) => findActiveVenuePricingStructure(f.venueId, 'PRIMARY', fecha, prisma, { aunqueApagada }),
    },
    'costo del procesador': {
      sembrar: enElProcesador,
      leer: (aunqueApagada: boolean) => findActiveProviderCostStructure(f.merchantId, fecha, prisma, { aunqueApagada }),
    },
  }

  describe.each(Object.entries(lectores))('%s', (_nombre, { sembrar, leer }) => {
    beforeEach(() => f.sinTarifas())
    const lee = async (aunqueApagada = true) => {
      const r = await leer(aunqueApagada)
      return r ? Number(r.creditRate) * 100 : null
    }

    it('la activa que cubre la fecha gana, aunque la apagada haya empezado después', async () => {
      await sembrar({ pct: 1, desde: hace(30) })
      await sembrar({ pct: 2, desde: hace(12), hasta: hace(1), activa: false })
      expect(await lee()).toBe(1)
    })

    it('sin fecha de fin no cuenta: no se sabe hasta cuándo rigió', async () => {
      await sembrar({ pct: 1, desde: hace(30), activa: false })
      expect(await lee()).toBeNull()
    })

    it.each([
      ['empieza justo en ese instante', 0, DIA, 1],
      ['termina justo en ese instante', -DIA, 0, 1],
      ['empieza un milisegundo después', 1, DIA, null],
      ['terminó un milisegundo antes', -DIA, -1, null],
    ])('%s', async (_caso, desde, hasta, esperado) => {
      await sembrar({ pct: 1, desde: mas(fecha, desde), hasta: mas(fecha, hasta), activa: false })
      expect(await lee()).toBe(esperado)
    })

    it('de dos apagadas gana la que se apagó al último; si se apagaron juntas, la más nueva', async () => {
      const alUltimo = hace(2)
      await sembrar({ pct: 1, desde: hace(30), hasta: alUltimo, activa: false })
      await sembrar({ pct: 2, desde: hace(12), hasta: hace(5), activa: false })
      expect(await lee()).toBe(1)
      await sembrar({ pct: 3, desde: hace(11), hasta: alUltimo, activa: false })
      expect(await lee()).toBe(3)
    })

    it('quien no lo pide sigue sin verla', async () => {
      await sembrar({ pct: 1, desde: hace(30), hasta: hace(1), activa: false })
      expect(await lee(false)).toBeNull()
      expect(await lee()).toBe(1)
    })
  })
})

describe('cobrar AHORA no usa una tarifa apagada', () => {
  it('recién apagadas, el cobro nace sin tarifa y su costo queda pendiente', async () => {
    const { id: tarifa } = await prisma.venuePricingStructure.findFirstOrThrow({ where: { venueId: f.venueId } })
    const { id: costo } = await prisma.providerCostStructure.findFirstOrThrow({ where: { merchantAccountId: f.merchantId } })
    await deactivatePricingStructure(tarifa)
    await deactivateCostStructure(costo)
    // Peor caso: apagadas con un fin que todavía no llega (la organización puede quedar así), o sea que sí cubren «ahora».
    const manana = mas(new Date(), DIA)
    await prisma.venuePricingStructure.updateMany({ where: { id: tarifa }, data: { effectiveTo: manana } })
    await prisma.providerCostStructure.updateMany({ where: { id: costo }, data: { effectiveTo: manana } })
    await enLaOrganizacion({ pct: 9, desde: SIEMPRE, hasta: manana, activa: false })

    const { id } = await cobrar()
    const pago = await exigir(prisma.payment.findUnique({ where: { id } }))
    expect((pago.processorData as any).pricing).toMatchObject({ slot: 'PRIMARY', venue: null, provider: null })
    expect(await prisma.transactionCost.count({ where: { paymentId: id } })).toBe(0)
    // Y calcularlo después tampoco la revive: al cobrar no había tarifa, y eso quedó escrito en el cobro.
    await expect(createTransactionCost(id)).rejects.toThrow(/COST_PENDING_AFFILIATION_PRICING_UNRESOLVED/)
    expect(await getEffectivePricingForSlot(f.venueId, 'PRIMARY')).toBeNull()
  })
})
