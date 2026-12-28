/**
 * Tarifas del negocio y costos programados para otro día (hz:a2645786:D2 y D3).
 *
 * D2: la corrección de cobros pasados calcula con lo que rige HOY (no con lo programado) y al cambiar el costo no borra el programado.
 * D3: programar una tarifa del negocio nunca deja un instante sin tarifa, y rige siempre la que toca.
 *
 * Se mide con los LECTORES reales del cobro (`getEffectivePricingForSlot` y `findActiveProviderCostStructure`).
 */
import { randomUUID } from 'crypto'
import { fromZonedTime } from 'date-fns-tz'
import prisma from '@/utils/prismaClient'
import { guardarCostoDeLaCuenta, guardarTarifaDelNegocio } from '@/services/dashboard/cost-management.service'
import { getEffectivePricingForSlot } from '@/services/organization-payment-config.service'
import { findActiveProviderCostStructure } from '@/services/payments/transactionCost.service'
import { recordFastPayment } from '@/services/tpv/payment.tpv.service'
import { applyRateCorrection } from '@/services/superadmin/rateCorrection/rateCorrectionApply'
import { previewRateCorrection } from '@/services/superadmin/rateCorrection/rateCorrectionPreview'
import * as tarifas from '@/services/superadmin/venuePricing.service'
import { getVenueCostStructures } from '@/services/venuePaymentConfig.service'
import { crearFixture, exigir, exigirBaseDesechable, type Fixture } from '../payments/webhookCheckpoint.fixture'

jest.mock('@/communication/sockets/managers/socketManager', () => {
  const sm = { getServer: jest.fn(() => null), getBroadcastingService: jest.fn(() => null) }
  return { __esModule: true, default: sm, socketManager: sm }
})
jest.mock('@/services/alerts/opsAlert.service', () => ({ sendOpsAlert: jest.fn() }))
jest.mock('@/services/dashboard/activity-log.service', () => ({ __esModule: true, logAction: jest.fn(async () => undefined) }))

const DIA = 24 * 60 * 60 * 1000
const mas = (fecha: Date, ms: number) => new Date(fecha.getTime() + ms)
/** Como lo manda el panel: 'YYYY-MM-DD' ⇒ medianoche UTC. */
const enDias = (n: number) =>
  new Date(
    mas(new Date(), n * DIA)
      .toISOString()
      .slice(0, 10),
  )
/** Cuándo empieza de verdad un día elegido en el panel: a las 0:00 de México. */
const enMexico = (dia: Date) => fromZonedTime(`${dia.toISOString().slice(0, 10)}T00:00:00`, 'America/Mexico_City')
const SIEMPRE = new Date('2026-01-01T00:00:00Z')

let f: Fixture
beforeAll(async () => {
  exigirBaseDesechable()
  f = await crearFixture('tarifaprogramada')
})
afterAll(() => f?.destruir())

const tasas = (credito: number) => ({ debitRate: credito, creditRate: credito, amexRate: credito, internationalRate: credito })

describe('D2 · corregir cobros pasados con algo programado', () => {
  /** Hoy: tarifa 2.5 % + $0.50 y costo 2 % + $0.30 (los del fixture). Programado a 10 días: tarifa 10 % y costo 9 %. */
  const inicio = enDias(10)
  beforeEach(async () => {
    await f.conTarifas({ primary: { creditRate: 0.025, fixed: 0.5 } })
    const { providerId } = await prisma.merchantAccount.findUniqueOrThrow({ where: { id: f.merchantId } })
    await prisma.venuePricingStructure.create({
      data: { venueId: f.venueId, accountType: 'PRIMARY', ...tasas(0.1), includesTax: true, effectiveFrom: inicio },
    })
    await prisma.providerCostStructure.create({
      data: { providerId, merchantAccountId: f.merchantId, ...tasas(0.09), includesTax: true, effectiveFrom: inicio },
    })
  })
  afterEach(async () => {
    await prisma.rateCorrectionEntry.deleteMany({ where: { batch: { venueId: f.venueId } } })
    await prisma.rateCorrectionBatch.deleteMany({ where: { venueId: f.venueId } })
    await f.limpiar()
    await f.sinTarifas()
  })

  /** Un cobro de $100 anterior a la tarifa congelada: el único que la corrección toca. */
  const cobroViejo = async () => {
    const tarjeta = { cardBrand: 'VISA', maskedPan: '****1234', entryMode: 'CHIP' }
    const p = await recordFastPayment(f.venueId, f.registroDeLaTerminal({ attemptId: randomUUID(), tarjeta }), f.staffId)
    await prisma.$executeRaw`UPDATE "Payment" SET "processorData" = "processorData" - 'pricing' - 'costPending' - 'pricingSlot' WHERE "id" = ${p.id}`
    await prisma.paymentEffect.deleteMany({ where: { paymentId: p.id, kind: 'TRANSACTION_COST' } })
    await prisma.transactionCost.deleteMany({ where: { paymentId: p.id } })
    return p
  }
  const base = () => ({ venueId: f.venueId, accountType: 'PRIMARY' as const, missingCostMode: 'CREATE_COST' as const })
  const costoEn = async (fecha: Date) => Number((await findActiveProviderCostStructure(f.merchantId, fecha))?.creditRate ?? NaN)

  it('la vista previa calcula con la tarifa y el costo de hoy, no con los programados', async () => {
    await cobroViejo()
    const r = await previewRateCorrection(base())

    expect(r.inScopeCount).toBe(1)
    expect(r.afterFeeTotal).toBeCloseTo(3, 5) // 2.5 % de $100 + $0.50; con la programada saldrían $10
    expect(r.negativeMarginCount).toBe(0) // con el costo programado ($9) saldría «margen negativo»
  })

  it('aplicar guarda el costo de hoy en el cobro y deja la tarifa y el costo programados', async () => {
    const p = await cobroViejo()
    await applyRateCorrection(
      { ...base(), newVenueRates: { ...tasas(0.08), includesTax: true, fixedFeePerTransaction: 0.5 } },
      { staffId: null },
    )

    const costo = await exigir(prisma.transactionCost.findUnique({ where: { paymentId: p.id } }))
    expect(Number(costo.providerRate)).toBe(0.02)
    expect(costo.providerCostStructureId).toBe((await exigir(findActiveProviderCostStructure(f.merchantId))).id)
    expect(Number((await getEffectivePricingForSlot(f.venueId, 'PRIMARY'))?.pricing[0].creditRate)).toBe(0.08)
    expect(Number((await getEffectivePricingForSlot(f.venueId, 'PRIMARY', inicio))?.pricing[0].creditRate)).toBe(0.1)
    expect(await costoEn(inicio)).toBe(0.09)
  })

  it('cambiar el costo desde la corrección conserva el programado y no deja un instante sin costo', async () => {
    await cobroViejo()
    const antes = await exigir(findActiveProviderCostStructure(f.merchantId))
    await applyRateCorrection({ ...base(), newProviderRates: { ...tasas(0.01), includesTax: true } }, { staffId: null })

    expect(await costoEn(new Date())).toBe(0.01)
    expect(await costoEn(mas(inicio, -1))).toBe(0.01)
    expect(await costoEn(inicio)).toBe(0.09)
    const vieja = await exigir(prisma.providerCostStructure.findUnique({ where: { id: antes.id } }))
    expect(vieja.active).toBe(false)
  })

  it('guardar el costo de hoy desde la tarjeta del panel deja el programado', async () => {
    const { providerId } = await prisma.merchantAccount.findUniqueOrThrow({ where: { id: f.merchantId } })
    await guardarCostoDeLaCuenta({ providerId, merchantAccountId: f.merchantId, ...tasas(0.01), effectiveFrom: new Date().toISOString() })
    expect(await costoEn(new Date())).toBe(0.01)
    expect(await costoEn(mas(inicio, -1))).toBe(0.01)
    expect(await costoEn(inicio)).toBe(0.09)
  })

  it('la pantalla de pagos del negocio compara contra el costo que rige hoy, no contra el programado (D4)', async () => {
    expect((await getVenueCostStructures(f.venueId)).map(c => Number(c.creditRate))).toEqual([0.02])
  })

  it('sin costo vigente hoy, un cobro que ya tenía su costo no se reescribe en $0: se rechaza y lo dice', async () => {
    const p = await cobroViejo()
    await applyRateCorrection(base(), { staffId: null }) // le crea su costo al 2 %
    await prisma.providerCostStructure.updateMany({
      where: { merchantAccountId: f.merchantId, effectiveFrom: { lt: inicio } },
      data: { active: false },
    })
    await expect(
      applyRateCorrection(
        { ...base(), missingCostMode: 'FIX_PAYMENT_ONLY', newVenueRates: { ...tasas(0.08), includesTax: true } },
        { staffId: null },
      ),
    ).rejects.toThrow(/no tiene un costo de proveedor vigente hoy/)

    const costo = await exigir(prisma.transactionCost.findUnique({ where: { paymentId: p.id } }))
    expect(Number(costo.providerRate)).toBe(0.02)
    expect(Number((await getEffectivePricingForSlot(f.venueId, 'PRIMARY'))?.pricing[0].creditRate)).toBe(0.025)
  })
})

describe('D3 · programar la tarifa del negocio sin hueco', () => {
  const alcance = () => ({ venueId: f.venueId, accountType: 'PRIMARY' as const })
  const sembrar = (valor: number, effectiveFrom: Date, effectiveTo: Date | null = null) =>
    prisma.venuePricingStructure.create({ data: { ...alcance(), ...tasas(valor / 100), effectiveFrom, effectiveTo } })
  const crear = (valor: number, effectiveFrom: Date) =>
    tarifas.createVenuePricingStructure({ ...alcance(), ...tasas(valor / 100), effectiveFrom })
  const valorEn = async (fecha: Date) => {
    const r = await getEffectivePricingForSlot(f.venueId, 'PRIMARY', fecha)
    return r ? Math.round(Number(r.pricing[0].debitRate) * 100) : null
  }
  /** Un segundo antes, un ms antes, en el instante exacto y un segundo después de que empieza ese día en México. */
  const alrededorDe = (dia: Date) => Promise.all([-1000, -1, 0, 1000].map(ms => valorEn(mas(enMexico(dia), ms))))
  const [antes, inicio, despues] = [enDias(5), enDias(10), enDias(20)]

  beforeEach(async () => {
    await prisma.venuePricingStructure.deleteMany({ where: { venueId: f.venueId } })
    await sembrar(1, SIEMPRE)
  })

  it('programar: la de hoy rige hasta el último instante y la nueva desde el instante exacto', async () => {
    await crear(2, inicio)
    expect(await valorEn(new Date())).toBe(1)
    expect(await alrededorDe(inicio)).toEqual([1, 1, 2, 2])
    expect(await valorEn(mas(inicio, 365 * DIA))).toBe(2)
  })

  it('el día elegido empieza a las 0:00 de México, no a las 6 p. m. de la víspera (medianoche UTC)', async () => {
    const { effectiveFrom } = await crear(2, inicio)
    expect(effectiveFrom).toEqual(enMexico(inicio))
    expect(await valorEn(inicio)).toBe(1)
  })

  it('una que empieza la víspera de noche rige esa noche, y la del día elegido entra a las 0:00', async () => {
    const vispera = mas(inicio, 60 * 60 * 1000) // 7 p. m. en México; en UTC ya es el día elegido
    await sembrar(2, vispera)
    await crear(3, inicio)
    expect(await valorEn(mas(vispera, -1))).toBe(1)
    expect(await valorEn(vispera)).toBe(2)
    expect(await alrededorDe(inicio)).toEqual([2, 2, 3, 3])
  })

  it('una programada que ya estaba guardada a medianoche UTC se corrige en su fila y conserva su instante: sin hueco', async () => {
    await prisma.venuePricingStructure.updateMany({ where: alcance(), data: { effectiveTo: mas(inicio, -1) } })
    const { id } = await sembrar(2, inicio)
    expect((await crear(3, inicio)).id).toBe(id)
    expect(await Promise.all([-1, 0].map(ms => valorEn(mas(inicio, ms))))).toEqual([1, 3])
    expect(await alrededorDe(inicio)).toEqual([3, 3, 3, 3])
  })

  it('mover una programada a otro día también empieza a las 0:00 de México; sin cambiarla, conserva su instante', async () => {
    const vieja = await sembrar(2, inicio)
    const igual = await tarifas.updateVenuePricingStructure(vieja.id, { effectiveFrom: inicio, notes: 'sólo la nota' })
    expect(igual.effectiveFrom).toEqual(inicio)
    const movida = await tarifas.updateVenuePricingStructure(vieja.id, { effectiveFrom: enDias(5) })
    expect(movida.effectiveFrom).toEqual(enMexico(enDias(5)))
  })

  it('una pestaña vieja que devuelve el día en UTC de la que ya rige no le mueve la hora: dejaría horas ya cobradas sin tarifa', async () => {
    const deNoche = mas(enDias(-3), 60 * 60 * 1000 + 123) // 7 p. m. en México; el panel viejo devuelve la medianoche UTC de ese día
    const { id } = await sembrar(2, deNoche)
    expect((await tarifas.updateVenuePricingStructure(id, { ...tasas(0.03), effectiveFrom: enDias(-3) })).effectiveFrom).toEqual(deNoche)
    expect(await valorEn(deNoche)).toBe(3)
  })

  it('retrasar a hoy la que ya rige también se rechaza: dejaría sin tarifa los días que ya cobró', async () => {
    const deNoche = mas(enMexico(enDias(-3)), 60 * 60 * 1000)
    await prisma.venuePricingStructure.deleteMany({ where: alcance() })
    const { id } = await sembrar(2, deNoche)
    const hoyDelPanel = new Date(new Date().toLocaleDateString('en-CA', { timeZone: 'America/Mexico_City' }))
    await expect(tarifas.updateVenuePricingStructure(id, { ...tasas(0.03), effectiveFrom: hoyDelPanel })).rejects.toThrow(
      /guarda una tarifa nueva con esa fecha/,
    )
    expect(await valorEn(deNoche)).toBe(2)
    // Corregir a un día que ya pasó sí se puede: es decir cuándo empezó de verdad.
    const { effectiveFrom } = await tarifas.updateVenuePricingStructure(id, { effectiveFrom: enDias(-2) })
    expect(effectiveFrom).toEqual(enMexico(enDias(-2)))
  })

  it('adelantar la que rige por encima de otra que le ganaría se rechaza; decía «guardado» y seguía rigiendo la otra', async () => {
    await prisma.venuePricingStructure.deleteMany({ where: alcance() })
    await sembrar(3, enMexico(enDias(-2))) // la de la tarjeta del panel: sigue abierta debajo de la que estaba programada
    const { id } = await sembrar(2, enMexico(enDias(-1)))
    await expect(tarifas.updateVenuePricingStructure(id, { ...tasas(0.04), effectiveFrom: enDias(-3) })).rejects.toThrow(
      `Otra tarifa empezó el ${enDias(-2).toISOString().slice(0, 10).split('-').reverse().join('/')}`,
    )
    expect(await valorEn(new Date())).toBe(2)
    // Lo que el aviso propone sí funciona: cambiar sólo los porcentajes.
    await tarifas.updateVenuePricingStructure(id, { ...tasas(0.04), effectiveFrom: enDias(-1) })
    expect(await Promise.all([enMexico(enDias(-2)), new Date()].map(valorEn))).toEqual([3, 4])
  })

  it('adelantar la que rige sin brincarse a otra sigue como siempre', async () => {
    const { id } = await sembrar(2, enMexico(enDias(-1)))
    await tarifas.updateVenuePricingStructure(id, { ...tasas(0.04), effectiveFrom: enDias(-3) })
    expect(await Promise.all([mas(enMexico(enDias(-3)), -1), enMexico(enDias(-3)), new Date()].map(valorEn))).toEqual([1, 4, 4])
  })

  it('la lista manda por posición la que se cobra hoy: las pantallas publicadas eligen una y se quedaban con otra', async () => {
    const lista = async (conProgramadas?: boolean) =>
      (await tarifas.getVenuePricingStructures(f.venueId, undefined, false, conProgramadas)).map(t => Number(t.creditRate) * 100)
    await prisma.venuePricingStructure.deleteMany({ where: alcance() })
    // Sólo hay programadas: la próxima, como hoy.
    await sembrar(6, enMexico(enDias(20)))
    await sembrar(5, enMexico(enDias(10)))
    expect(await lista()).toEqual([5])
    // La de hoy, con una programada: la tarjeta del panel abría la programada y ya no dejaba corregir la de hoy.
    await sembrar(3, enMexico(enDias(-2)))
    expect(await lista()).toEqual([3])
    // La programada ya empezó y la de antes sigue abierta debajo: «Tarifas por Venue» enseñaba la de antes.
    const { id } = await sembrar(2, enMexico(enDias(-1)))
    expect(await lista()).toEqual([2])
    // Una que ya terminó no tapa a la que rige.
    await prisma.venuePricingStructure.update({ where: { id }, data: { effectiveTo: mas(new Date(), -1000) } })
    expect(await lista()).toEqual([3])
    // Quien sí las distingue las pide todas.
    expect(await lista(true)).toEqual([6, 5, 2, 3])
    // Una programada que termina antes de empezar nunca va a regir: no tapa a la que sí.
    await prisma.venuePricingStructure.deleteMany({ where: alcance() })
    await sembrar(6, enMexico(enDias(20)))
    await sembrar(5, enMexico(enDias(10)), enMexico(enDias(5)))
    expect(await lista()).toEqual([6])
    // Si todas terminaron, la última, como hoy: sin ninguna, «Copiar de otro venue» conservaba las tarifas de la sucursal anterior.
    await prisma.venuePricingStructure.deleteMany({ where: alcance() })
    await sembrar(3, enMexico(enDias(-9)), enMexico(enDias(-5)))
    await sembrar(2, enMexico(enDias(-5)), enMexico(enDias(-1)))
    expect(await lista()).toEqual([2])
  })

  it('mover una programada nunca deja días sin tarifa: la anterior sigue hasta que otra empieza', async () => {
    await prisma.venuePricingStructure.deleteMany({ where: alcance() })
    const { id: programada } = await crear(2, enDias(10))
    const { id: manana } = await crear(3, enDias(1))
    await crear(2.5, enDias(10)) // corregirla en su fecha terminaba la del 3 %
    await tarifas.updateVenuePricingStructure(programada, { ...tasas(0.04), effectiveFrom: enDias(15) })
    expect(await Promise.all([1, 10, 14, 15].map(d => valorEn(enMexico(enDias(d)))))).toEqual([3, 3, 3, 4])
    // Y mover la otra después de ésa: rige la que empezó al último.
    await tarifas.updateVenuePricingStructure(manana, { ...tasas(0.05), effectiveFrom: enDias(20) })
    expect(await Promise.all([15, 19, 20].map(d => valorEn(enMexico(enDias(d)))))).toEqual([4, 4, 5])
  })

  it('la tarjeta del panel reconoce la que otra pantalla guardó para ese día: si ya rigió no la reescribe', async () => {
    await sembrar(2, enMexico(enDias(-5))) // como la guarda la pantalla de tarifas
    const guardar = (dia: Date) => guardarTarifaDelNegocio({ ...alcance(), ...tasas(0.03), effectiveFrom: dia.toISOString().slice(0, 10) })
    await expect(guardar(enDias(-5))).rejects.toMatchObject({ code: 'VERSION_QUE_YA_RIGIO' })
    expect(await valorEn(enMexico(enDias(-3)))).toBe(2)
    // La de hoy guardada hoy sí se corrige en su fila, como siempre.
    const hoyDelPanel = new Date(new Date().toLocaleDateString('en-CA', { timeZone: 'America/Mexico_City' }))
    const { id } = await crear(2, hoyDelPanel)
    expect((await guardar(hoyDelPanel)).id).toBe(id)
    expect(await valorEn(new Date())).toBe(3)
  })

  it('«Precio al venue» (la tarjeta del panel) cambia la de hoy y deja la programada', async () => {
    await crear(2, inicio)
    await guardarTarifaDelNegocio({ ...alcance(), ...tasas(0.03), effectiveFrom: new Date().toISOString() })
    expect(await valorEn(new Date())).toBe(3)
    expect(await alrededorDe(inicio)).toEqual([3, 3, 2, 2])
  })

  it('guardar una desde hoy la cambia hoy y deja la programada', async () => {
    await crear(2, inicio)
    await crear(3, new Date())
    expect(await valorEn(new Date())).toBe(3)
    expect(await alrededorDe(inicio)).toEqual([3, 3, 2, 2])
  })

  it('guardar para hoy con la fecha del panel también reemplaza a la que se guardó hoy con hora, aunque se repita', async () => {
    const hoyDelPanel = new Date(new Date().toLocaleDateString('en-CA', { timeZone: 'America/Mexico_City' }))
    await crear(2, new Date())
    await crear(3, hoyDelPanel)
    expect(await valorEn(new Date())).toBe(3)
    await crear(4, new Date())
    await crear(5, hoyDelPanel)
    expect(await valorEn(new Date())).toBe(5)
  })

  it('mover a otro día la que ya rige se rechaza y lo dice: antes dejaba al negocio sin tarifa hasta esa fecha', async () => {
    const deHoy = await prisma.venuePricingStructure.findFirstOrThrow({ where: alcance() })
    await expect(tarifas.updateVenuePricingStructure(deHoy.id, { ...tasas(0.02), effectiveFrom: inicio })).rejects.toThrow(
      /guarda una tarifa nueva con esa fecha/,
    )
    expect(await alrededorDe(inicio)).toEqual([1, 1, 1, 1])
  })

  it('programar otra antes o después de la programada deja las dos', async () => {
    await crear(2, inicio)
    await crear(3, despues)
    await crear(4, antes)
    expect(await valorEn(new Date())).toBe(1)
    expect(await alrededorDe(antes)).toEqual([1, 1, 4, 4])
    expect(await alrededorDe(inicio)).toEqual([4, 4, 2, 2])
    expect(await alrededorDe(despues)).toEqual([2, 2, 3, 3])
  })

  it('repetir la misma fecha corrige esa fila, como siempre, aunque estuviera apagada', async () => {
    const { id } = await crear(2, inicio)
    expect((await crear(3, inicio)).id).toBe(id)
    expect(await alrededorDe(inicio)).toEqual([1, 1, 3, 3])
    await tarifas.deactivatePricingStructure(id)
    expect((await crear(4, inicio)).id).toBe(id)
    expect(await alrededorDe(inicio)).toEqual([1, 1, 4, 4])
    expect(await prisma.venuePricingStructure.count({ where: alcance() })).toBe(2)
  })

  it('desactivar la que rige la apaga, como siempre: no revive la que reemplazó', async () => {
    const { id } = await crear(2, new Date())
    await tarifas.deactivatePricingStructure(id)
    expect(await valorEn(new Date())).toBeNull()
  })

  it('desactivar la que rige apaga también las viejas que seguían abiertas debajo, y no toca la programada', async () => {
    await sembrar(2, mas(new Date(), -DIA)) // encimada: la de siempre no terminó
    const { id } = await sembrar(3, mas(new Date(), -1000))
    await crear(4, inicio)
    await prisma.venuePricingStructure.updateMany({ where: { ...alcance(), effectiveFrom: { lt: inicio } }, data: { effectiveTo: null } })
    await tarifas.deactivatePricingStructure(id)
    expect(await alrededorDe(inicio)).toEqual([null, null, 4, 4])
  })

  it('apagarla no borra lo que rigió antes: cada anterior conserva sus días', async () => {
    const hace = (n: number) => mas(new Date(), -n * DIA)
    await prisma.venuePricingStructure.deleteMany({ where: alcance() })
    await sembrar(1, hace(30))
    await sembrar(2, hace(20))
    const { id } = await sembrar(3, hace(5))
    await tarifas.deactivatePricingStructure(id)
    expect(await Promise.all([25, 15, 6].map(n => valorEn(hace(n))))).toEqual([1, 2, 2])
    expect(await valorEn(new Date())).toBeNull() // y ninguna revive
  })

  it('apagar una programada no toca la que rige', async () => {
    await sembrar(1, mas(new Date(), -DIA))
    const { id } = await sembrar(2, inicio)
    await tarifas.deactivatePricingStructure(id)
    expect(await alrededorDe(inicio)).toEqual([1, 1, 1, 1])
  })

  it('editar desde una pantalla vieja la que ya no rige se rechaza: decía «guardado» y no cambiaba nada', async () => {
    const vieja = await prisma.venuePricingStructure.findFirstOrThrow({ where: alcance() })
    await crear(2, new Date())
    await expect(tarifas.updateVenuePricingStructure(vieja.id, tasas(0.05))).rejects.toThrow(/ya no es la que rige/)
    expect(await valorEn(new Date())).toBe(2)
  })

  it('corregir sólo las tasas de la que rige no cambia cuándo rige cada una', async () => {
    await crear(2, inicio)
    const deHoy = await prisma.venuePricingStructure.findFirstOrThrow({ where: { ...alcance(), effectiveFrom: SIEMPRE } })
    await tarifas.updateVenuePricingStructure(deHoy.id, tasas(0.05))
    expect(await alrededorDe(inicio)).toEqual([5, 5, 2, 2])
  })

  it('una programada que el error viejo dejó muerta (termina antes de empezar) no le pone fin a nadie', async () => {
    await sembrar(2, despues, mas(antes, -DIA))
    await crear(3, inicio)
    expect(await alrededorDe(inicio)).toEqual([1, 1, 3, 3])
    expect(await alrededorDe(despues)).toEqual([3, 3, 3, 3])
  })

  it('programar no toca la tarifa de otra posición', async () => {
    const otra = await prisma.venuePricingStructure.create({
      data: { venueId: f.venueId, accountType: 'SECONDARY', ...tasas(0.01), effectiveFrom: SIEMPRE },
    })
    await crear(2, inicio)
    expect(await prisma.venuePricingStructure.findUnique({ where: { id: otra.id } })).toEqual(otra)
  })

  it('cualquier serie de altas: en cada instante rige la que toca (no sólo «alguna»)', async () => {
    let semilla = 7
    const azar = (n: number) => (semilla = (semilla * 48271) % 2147483647) % n // la misma serie en cada corrida
    const dias = [3, 6, 9, 12, 15].map(enDias)
    for (let serie = 0; serie < 40; serie++) {
      await prisma.venuePricingStructure.deleteMany({ where: { venueId: f.venueId } })
      await sembrar(1, SIEMPRE)
      // Lo que debe regir, sin fechas de fin: la más nueva que ya empezó; una «desde hoy» reemplaza a las que ya empezaron.
      let esperadas = [{ valor: 1, desde: SIEMPRE }]
      const pasos: string[] = []
      for (let paso = 0; paso < 8; paso++) {
        const valor = paso + 2
        const elegido = azar(4) === 0 ? null : dias[azar(dias.length)]
        const desde = elegido ? enMexico(elegido) : new Date()
        pasos.push(`${valor} desde ${desde.toISOString()}`)
        await crear(valor, elegido ?? desde)
        esperadas = [...esperadas.filter(e => +e.desde !== +desde && (desde > new Date() || e.desde > new Date())), { valor, desde }]
        for (const t of [new Date(), ...dias.map(enMexico).flatMap(d => [mas(d, -1), d]), enDias(40)]) {
          const toca = esperadas.filter(e => e.desde <= t).sort((a, b) => +b.desde - +a.desde)[0].valor
          const rige = await valorEn(t)
          if (rige !== toca) throw new Error(`En ${t.toISOString()} rige ${rige} y toca ${toca} tras: ${pasos.join(' · ')}`)
        }
      }
    }
  }, 120_000)
})
