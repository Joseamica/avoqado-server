/**
 * Integración (base REAL desechable) — hz:cf6cbc51:D5: la caja, la cuenta cobrada (folio) y el renglón retirado entregan UN saldo que sirve
 * para todas las clases de su renglón.
 *
 * Lo que un mock no ve: las filas que quedan de verdad, y que un paquete normal deja las mismas que antes de que existiera esto.
 */
import cuid from 'cuid'
import type { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { retirarPaqueteEnTx } from '@/services/creditPacks/puertaDelPaquete'
import { clasesDe, OTRAS_IDS, otrasClases } from '@/services/credits/coberturaDelSaldo'
import { sellPackInPerson } from '@/services/mobile/creditPack.mobile.service'
import {
  buildCreditPackSnapshot,
  CREDIT_PACK_LINE_HELD,
  firmarFotoDelPaquete,
  fulfillCreditPacksForOrder,
  leerFotoDelPaquete,
  retenerRenglonDePaqueteEnTx,
} from '@/services/shared/creditPacksOnPaidOrder'
import type { TxConReintento } from '@/utils/serializableRetry'
import { sembrarEstudio } from './sembrarPaqueteEnTotal'

describe('D5 · la venta entrega un saldo con todas sus clases (integración, base real)', () => {
  let estudio: Awaited<ReturnType<typeof sembrarEstudio>>
  let seis: string[]
  let pack: string

  beforeEach(async () => {
    estudio = await sembrarEstudio('entregas')
    seis = Object.values(estudio.clases).sort()
    pack = await estudio.paquete([{ cubre: Object.values(estudio.clases), quantity: 8 }])
  })
  afterEach(() => estudio.limpiar())

  /** Por saldo: con cuánto nació, cuánto le queda y para qué clases sirve. */
  const cubre = async (creditPackPurchaseId: string) =>
    (await prisma.creditItemBalance.findMany({ where: { creditPackPurchaseId }, include: OTRAS_IDS })).map(b => [
      b.originalQuantity,
      b.remainingQuantity,
      clasesDe(b).sort(),
    ])

  /** El paquete como está AHORA, listo para retratarse. */
  const vigente = async (id: string) => {
    const p = await prisma.creditPack.findUniqueOrThrow({ where: { id }, include: { items: { include: OTRAS_IDS } } })
    return { ...p, items: p.items.map(i => ({ ...i, alsoProductIds: otrasClases(i) })) }
  }
  const fotoDeLaTablet = async (id = pack) => leerFotoDelPaquete(firmarFotoDelPaquete(await vigente(id)))

  const vender = (opts: Parameters<typeof sellPackInPerson>[4] = {}, id = pack) =>
    sellPackInPerson(estudio.venue.id, id, estudio.ana.id, estudio.staffVenueId, opts)

  /** Una cuenta de Ana, ya cobrada, con un renglón que vendió el paquete. */
  async function folio(creditPackId = pack) {
    const venueId = estudio.venue.id
    const creditPackSnapshot = buildCreditPackSnapshot(await vigente(creditPackId)) as unknown as Prisma.InputJsonValue
    const cuenta = { venueId, orderNumber: cuid(), customerId: estudio.ana.id, subtotal: 1000, taxAmount: 0, total: 1000 }
    const { id: orderId } = await prisma.order.create({ data: { ...cuenta, status: 'COMPLETED', paymentStatus: 'PAID' } })
    const renglon = { orderId, quantity: 1, productName: 'Paquete', unitPrice: 1000, taxAmount: 0, total: 1000 }
    const { id: orderItemId } = await prisma.orderItem.create({ data: { ...renglon, creditPackId, creditPackSnapshot } })
    return { venueId, orderId, orderItemId, creditPackId }
  }
  type Folio = Awaited<ReturnType<typeof folio>>
  const entregar = (f: Folio) => prisma.$transaction(tx => fulfillCreditPacksForOrder(tx as unknown as TxConReintento, f.orderId))
  const compraDe = (f: Folio) => prisma.creditPackPurchase.findUniqueOrThrow({ where: { orderItemId: f.orderItemId } })
  /** El renglón pagado que no se pudo entregar, y el estudio lo retira. */
  const retenerYRetirar = (f: Folio) =>
    prisma.$transaction(async tx => {
      await retenerRenglonDePaqueteEnTx(tx, { ...f, motivo: 'prueba' })
      const nadaVisto = { importeCents: 0, clasesVistas: [], movimientosVistos: 0, faltanteVistoCents: null }
      await retirarPaqueteEnTx(tx, { ...f, origen: 'RETIRAR', staffId: estudio.staffId, ...nadaVisto })
    })

  /** Borradas de verdad, no archivadas: el paquete se queda sin renglones y ya sólo la foto dice qué se vendió. */
  const borrar = async (...ids: string[]) => {
    await prisma.creditPackItem.deleteMany({ where: { creditPackId: pack } })
    await prisma.product.deleteMany({ where: { id: { in: ids } } })
  }

  it('caja: un saldo de 8 que sirve para las 6', async () => {
    expect(await cubre((await vender()).id)).toEqual([[8, 8, seis]])
  })

  it('caja con la foto de la tablet: lo de la foto, aunque la DUEÑA ya quitó Yin', async () => {
    const foto = await fotoDeLaTablet()
    await prisma.creditPackItemProduct.deleteMany({ where: { productId: estudio.clases.yin } })
    expect(await cubre((await vender({ foto })).id)).toEqual([[8, 8, seis]])
  })

  it('renglón de un folio: igual, y un segundo intento no crea otro', async () => {
    const f = await folio()
    expect(await entregar(f)).toEqual({ delivered: 1, skipped: 0, held: 0 })
    expect(await entregar(f)).toEqual({ delivered: 0, skipped: 1, held: 0 })
    expect(await cubre((await compraDe(f)).id)).toEqual([[8, 8, seis]])
  })

  it('renglón retenido que se retira: 0 de 8 con sus clases', async () => {
    const f = await folio()
    await retenerYRetirar(f)
    const compra = await compraDe(f)
    expect(compra.status).toBe('REFUNDED')
    expect(await cubre(compra.id)).toEqual([[8, 0, seis]])
  })

  it('lo mismo si la primera ya no existe: 0 de 8 en las otras cinco', async () => {
    const { hatha } = estudio.clases
    const f = await folio()
    await borrar(hatha)
    await retenerYRetirar(f)
    expect(await cubre((await compraDe(f)).id)).toEqual([[8, 0, seis.filter(id => id !== hatha)]])
  })

  it('la primera clase se borró de verdad: toma otra y no pierde ninguna de las demás', async () => {
    const { hatha } = estudio.clases
    const [foto, f] = [await fotoDeLaTablet(), await folio()]
    await borrar(hatha)
    const cinco = [[8, 8, seis.filter(id => id !== hatha)]]

    expect(await cubre((await vender({ foto })).id)).toEqual(cinco)
    expect(await entregar(f)).toEqual({ delivered: 1, skipped: 0, held: 0 })
    expect(await cubre((await compraDe(f)).id)).toEqual(cinco)
  })

  it('a un renglón no le queda ninguna: el folio se retiene, la caja contesta 400 y retirarlo sólo enseña el otro', async () => {
    const { masaje } = estudio.servicios
    await prisma.creditPackItem.create({ data: { creditPackId: pack, productId: masaje, quantity: 2 } })
    const [foto, f] = [await fotoDeLaTablet(), await folio()]
    await borrar(...seis)

    await expect(vender({ foto })).rejects.toMatchObject({
      statusCode: 400,
      message: 'Un producto del paquete vendido ya no existe en este negocio',
    })
    expect(await entregar(f)).toEqual({ delivered: 0, skipped: 0, held: 1 })
    expect(await prisma.moneyAnomaly.findFirstOrThrow({ where: { stripeEventId: `order-item:${f.orderItemId}` } })).toMatchObject({
      category: CREDIT_PACK_LINE_HELD,
      observedState: { motivo: 'un producto de la foto no es del negocio de la orden' },
    })
    await retenerYRetirar(f)
    expect(await cubre((await compraDe(f)).id)).toEqual([[2, 0, [masaje]]])
  })

  it('un paquete normal crea lo mismo que hoy: sin filas en CreditItemBalanceProduct', async () => {
    const { clases, servicios, ana, staffVenueId } = estudio
    const normal = await estudio.paquete([
      { cubre: [clases.hatha], quantity: 8 },
      { cubre: [servicios.masaje], quantity: 99_999, unlimited: true },
    ])
    const renglones = await prisma.creditPackItem.findMany({ where: { creditPackId: normal }, orderBy: { productId: 'asc' } })
    const escrito = (creditPackPurchaseId: string) =>
      prisma.creditItemBalance.findMany({
        where: { creditPackPurchaseId },
        orderBy: { productId: 'asc' },
        select: {
          productId: true,
          creditPackItemId: true,
          originalQuantity: true,
          remainingQuantity: true,
          unlimited: true,
          alsoCovers: true,
          transactions: { select: { customerId: true, type: true, quantity: true, reason: true, createdById: true } },
        },
      })
    /** `ligado`: la venta sin foto apunta al renglón del catálogo; la foto no guarda ese id. */
    const deSiempre = (reason: string | null, createdById: string | null, ligado = false) =>
      renglones.map(({ id, productId, quantity, unlimited }) => ({
        productId,
        creditPackItemId: ligado ? id : null,
        originalQuantity: quantity,
        remainingQuantity: quantity,
        unlimited,
        alsoCovers: [],
        transactions: [{ customerId: ana.id, type: 'PURCHASE', quantity, reason, createdById }],
      }))

    const note = 'Mostrador'
    expect(await escrito((await vender({ note }, normal)).id)).toEqual(deSiempre(note, staffVenueId, true))
    expect(await escrito((await vender({ note, foto: await fotoDeLaTablet(normal) }, normal)).id)).toEqual(deSiempre(note, staffVenueId))

    const cobrado = await folio(normal)
    await entregar(cobrado)
    expect(await escrito((await compraDe(cobrado)).id)).toEqual(deSiempre(null, null))

    const retirado = await folio(normal)
    await retenerYRetirar(retirado)
    expect(await escrito((await compraDe(retirado)).id)).toEqual(
      deSiempre(null, null).map(saldo => ({ ...saldo, remainingQuantity: 0, transactions: [] })),
    )
  })
})
