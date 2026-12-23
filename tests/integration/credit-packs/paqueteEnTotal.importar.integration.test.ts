/**
 * Integración (base REAL desechable) — hz:cf6cbc51:D5: subir desde Excel a una clienta con un paquete para varias clases le entrega UN saldo
 * que sirve para todas, con las que le quedan. Lo demás del importador está en `tests/integration/customers/importarClientas.integration.test.ts`
 * y la huella de un paquete normal, en `tests/unit/services/customers/revisarRenglones.test.ts`.
 */
import cuid from 'cuid'
import prisma from '@/utils/prismaClient'
import { clasesDe, OTRAS_IDS } from '@/services/credits/coberturaDelSaldo'
import { importarClientas, previsualizar } from '@/services/customers/importar/importarClientas'
import { redeemCreditsForReservation } from '@/services/reservation/creditRedemption.service'
import { addCivilDays, venueDayKey } from '@/utils/venueDateKeys'
import { sembrarEstudio } from './sembrarPaqueteEnTotal'

/** Ana en el Excel: compró su paquete hace una semana y le quedan 5. */
const ANA = {
  fila: 2,
  nombre: 'Ana',
  telefono: '55 1234 5678',
  paquete: '8 CLASES',
  fechaDeCompra: addCivilDays(venueDayKey(new Date(), 'America/Mexico_City'), -7),
  quedan: '5',
}

describe('D5 · importar con un paquete para varias clases (integración, base real)', () => {
  let estudio: Awaited<ReturnType<typeof sembrarEstudio>>
  let seis: string[]

  beforeEach(async () => {
    estudio = await sembrarEstudio('importar')
    seis = Object.values(estudio.clases)
    await prisma.customer.update({ where: { id: estudio.ana.id }, data: { phone: '+525512345678' } })
  })
  afterEach(() => estudio.limpiar())

  const ochoClases = (...renglones: Parameters<typeof estudio.paquete>[0]) => estudio.paquete(renglones, { name: '8 CLASES' })
  const vistaPrevia = async () => (await previsualizar(estudio.venue.id, [ANA]))[0]
  const guardar = async (huella: string) =>
    (await importarClientas(estudio.venue.id, [{ ...ANA, huella, aceptados: [] }], { staffId: estudio.staffId, origen: 'PANEL' }))[0]

  /** Las compras de Ana: sus saldos («quedan 5 de 8» y para qué clases) y lo que se movió en ellas. */
  const compras = async () =>
    (
      await prisma.creditPackPurchase.findMany({
        where: { customerId: estudio.ana.id },
        include: { itemBalances: { include: OTRAS_IDS }, transactions: { orderBy: { createdAt: 'asc' } } },
      })
    ).map(c => ({
      saldos: c.itemBalances.map(b => [b.remainingQuantity, b.originalQuantity, clasesDe(b).sort()]),
      movimientos: c.transactions.map(m => `${m.type} ${m.quantity}`),
    }))

  /** Ana reserva un lugar en una clase nueva de ese producto y la paga con su único saldo. */
  async function reservar(productId: string) {
    const [venueId, customerId] = [estudio.venue.id, estudio.ana.id]
    const { id: balanceId } = await prisma.creditItemBalance.findFirstOrThrow({ where: { creditPackPurchase: { customerId } } })
    const classSessionId = await estudio.clase(productId)
    const { startsAt, endsAt } = await prisma.classSession.findUniqueOrThrow({ where: { id: classSessionId } })
    const lugar = { classSessionId, productId, startsAt, endsAt, blockedEndsAt: endsAt, duration: 60 }
    const { id: reservationId, confirmationCode } = await prisma.reservation.create({
      data: { venueId, customerId, guestName: 'Ana', confirmationCode: cuid(), status: 'CONFIRMED', ...lugar },
    })
    const pago = { balanceIds: [balanceId], creditsPerBalance: 1, expectedProductIds: [productId] }
    await prisma.$transaction(tx => redeemCreditsForReservation(tx, { venueId, reservationId, confirmationCode, customerId, ...pago }))
  }

  it('le quedan 5: UN saldo de 8 para las seis, en un solo movimiento, y reservar Yin gasta de ahí', async () => {
    await ochoClases({ cubre: seis, quantity: 8 })
    const vista = await vistaPrevia()
    expect(vista).toMatchObject({ estado: 'LISTA', clienta: 'EXISTE', paquete: { quedan: 5, de: 8 } })
    expect(await guardar(vista.huella)).toEqual({ fila: 2, resultado: 'IMPORTADA' })
    expect(await compras()).toEqual([{ saldos: [[5, 8, [...seis].sort()]], movimientos: ['PURCHASE 5'] }])

    await reservar(estudio.clases.yin)
    expect(await compras()).toEqual([{ saldos: [[4, 8, [...seis].sort()]], movimientos: ['PURCHASE 5', 'REDEEM -1'] }])
  })

  it('«Hoy ninguna clase acepta este paquete» sólo sale cuando de veras no queda ninguna', async () => {
    await ochoClases({ cubre: seis, quantity: 8 })
    const apagar = (ids: string[]) => prisma.product.updateMany({ where: { id: { in: ids } }, data: { allowCreditRedemption: false } })

    await apagar(seis.filter(id => id !== estudio.clases.yin))
    expect((await vistaPrevia()).avisos).toEqual([])
    await apagar(seis)
    expect((await vistaPrevia()).avisos).toEqual([
      { codigo: 'NO_SE_PUEDE_USAR', texto: 'Hoy ninguna clase acepta este paquete: no podría reservar con él' },
    ])
  })

  it('la DUEÑA quita Yin del paquete entre la vista previa y guardar: sale CAMBIO y no se guarda', async () => {
    await ochoClases({ cubre: seis, quantity: 8 })
    const { huella } = await vistaPrevia()
    await prisma.creditPackItemProduct.deleteMany({ where: { productId: estudio.clases.yin } })
    expect(await guardar(huella)).toMatchObject({ resultado: 'CAMBIO', ahora: { estado: 'LISTA' } })
    expect(await compras()).toEqual([])
  })

  it('un paquete de una sola clase entrega lo mismo que hoy', async () => {
    const { hatha } = estudio.clases
    await ochoClases({ cubre: [hatha], quantity: 8 })
    expect(await guardar((await vistaPrevia()).huella)).toEqual({ fila: 2, resultado: 'IMPORTADA' })
    expect(await compras()).toEqual([{ saldos: [[5, 8, [hatha]]], movimientos: ['PURCHASE 5'] }])
  })

  it('un paquete de dos renglones se sigue rechazando, aunque uno sirva para varias clases', async () => {
    await ochoClases({ cubre: seis, quantity: 8 }, { cubre: [estudio.servicios.masaje], quantity: 2 })
    expect(await vistaPrevia()).toMatchObject({
      estado: 'ERROR',
      error:
        'Este paquete lleva cuentas separadas por producto y todavía no se puede importar: deja vacías las columnas del paquete para traer sólo a la persona',
    })
  })
})
