/**
 * Integración (base REAL) — los créditos de un pedido en línea: cuáles valen, gastarlos al pedir y regresarlos si el pedido muere sin pagarse
 * (hz:a5bfc2b4:D1). La cuenta pura (`repartir`), en `tests/unit/services/credits/paqueteDelPedido.test.ts`.
 *
 * Los «no alcanza» se atrapan DENTRO de la transacción y ésta se confirma: así se ve si algo se escribió antes de lanzar.
 */
import '../../__helpers__/integration-setup'

import cuid from 'cuid'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { type TxConReintento, withDeadlockRetry, withSerializableRetry } from '@/utils/serializableRetry'
import { redeemItemManually } from '@/services/dashboard/creditPack.dashboard.service'
import {
  gastarPaqueteEnTx,
  type OrigenDelGasto,
  PaqueteNoAlcanza,
  regresarPaqueteEnTx,
  type RenglonPorCubrir,
  saldosParaPedir,
} from '@/services/credits/paqueteDelPedido'
import { recalcularVigencia } from '@/services/credits/vigenciaDesdePrimeraClase'
import { elSaldo, enFila, sinReintentoPorInterbloqueo } from './enFila'
import { sembrarEstudio } from './sembrarPaqueteEnTotal'

const DIA = 86_400_000
const enDias = (n: number) => new Date(Date.now() + n * DIA)

type Estudio = Awaited<ReturnType<typeof sembrarEstudio>>
type Compra = {
  cantidad?: number
  cubre?: string[]
  customerId?: string
  venueId?: string
  unlimited?: boolean
} & Pick<Prisma.CreditPackPurchaseUncheckedCreateInput, 'status' | 'expiresAt' | 'purchasedAt' | 'daysFromFirstClass'>

describe('hz:a5bfc2b4:D1 · los créditos de un pedido en línea (base real)', () => {
  sinReintentoPorInterbloqueo()
  let e: Estudio
  let otro: Estudio
  let venueId: string
  let ana: string
  let shake: string
  let agua: string
  let apagado: string
  const packs = new Map<string, string>()

  beforeAll(async () => {
    e = await sembrarEstudio('pedido')
    otro = await sembrarEstudio('pedido-otro')
    venueId = e.venue.id
    for (const x of [e, otro]) packs.set(x.venue.id, await x.paquete([]))
    const { id: categoryId } = await prisma.menuCategory.findFirstOrThrow({ where: { venueId }, select: { id: true } })
    const producto = async (name: string, allowCreditRedemption = true) =>
      (
        await prisma.product.create({
          data: { venueId, categoryId, sku: name, name, price: 95, allowCreditRedemption },
          select: { id: true },
        })
      ).id
    shake = await producto('Shake')
    agua = await producto('Agua')
    apagado = await producto('Jugo', false)
  })

  // Cada caso con su propia clienta: los paquetes del anterior no estorban.
  beforeEach(async () => {
    ana = (await prisma.customer.create({ data: { venueId, firstName: 'Ana', email: `ana-${cuid()}@example.test` } })).id
  })

  afterAll(async () => {
    // Primero el otro: su compra cubre un producto de éste.
    for (const x of [otro, e]) {
      if (!x) continue
      await prisma.creditTransaction.deleteMany({ where: { venueId: x.venue.id } })
      await prisma.onlineOrderGuardado.deleteMany({ where: { venueId: x.venue.id } })
      await x.limpiar()
    }
  })

  async function compra({ cantidad = 1, cubre = [shake], unlimited, customerId = ana, venueId: v = venueId, ...datos }: Compra = {}) {
    const [productId, ...otras] = cubre
    const c = await prisma.creditPackPurchase.create({
      data: {
        venueId: v,
        customerId,
        creditPackId: packs.get(v)!,
        amountPaid: new Prisma.Decimal(950),
        ...datos,
        itemBalances: {
          create: {
            productId,
            unlimited,
            originalQuantity: cantidad,
            remainingQuantity: cantidad,
            alsoCovers: { create: otras.map(id => ({ productId: id })) },
          },
        },
      },
      select: { id: true, itemBalances: { select: { id: true } } },
    })
    return { purchaseId: c.id, balanceId: c.itemBalances[0].id }
  }

  const cuenta = async () =>
    (
      await prisma.order.create({
        data: { venueId, orderNumber: `ITEST-${cuid()}`, subtotal: 95, taxAmount: 0, total: 95, customerId: ana },
        select: { id: true },
      })
    ).id
  const guardado = async (orderId?: string) => {
    const llave = cuid()
    return (
      await prisma.onlineOrderGuardado.create({
        data: {
          venueId,
          folio: 'AB123',
          trackingToken: llave,
          idempotencyKey: llave,
          requestHash: llave,
          request: {},
          total: 95,
          verifiedPhone: '+525550000000',
          customerId: ana,
          valeHasta: enDias(1),
          orderId,
        },
        select: { id: true },
      })
    ).id
  }

  const r = (productId: string, unidades: number, lineIndex = 0): RenglonPorCubrir => ({ lineIndex, productId, unidades })
  const gastar = (origen: OrigenDelGasto, renglones: RenglonPorCubrir[], customerId: string | null = ana) =>
    withDeadlockRetry(tx => gastarPaqueteEnTx(tx, { venueId, customerId, origen, folio: 'AB123', renglones, ahora: new Date() }), {
      etiqueta: 'itest.gastar',
    })
  const regresar = (origen: OrigenDelGasto, porque?: 'se devolvió') =>
    withDeadlockRetry(tx => regresarPaqueteEnTx(tx, { venueId, folio: 'AB123', porque, ...origen }), { etiqueta: 'itest' })
  /** Lo que lanzó, con la transacción CONFIRMADA. */
  const queLanza = (origen: OrigenDelGasto, renglones: RenglonPorCubrir[], customerId: string | null = ana) =>
    withDeadlockRetry(
      tx =>
        gastarPaqueteEnTx(tx, { venueId, customerId, origen, folio: 'AB123', renglones, ahora: new Date() }).then(
          () => null,
          (error: unknown) => error,
        ),
      { etiqueta: 'itest.queLanza' },
    )

  const saldo = async (id: string) =>
    (await prisma.creditItemBalance.findUniqueOrThrow({ where: { id }, select: { remainingQuantity: true } })).remainingQuantity
  const laCompra = (id: string) =>
    prisma.creditPackPurchase.findUniqueOrThrow({ where: { id }, select: { status: true, expiresAt: true, daysFromFirstClass: true } })
  const movimientos = (balanceId: string) =>
    prisma.creditTransaction.findMany({
      where: { creditItemBalanceId: balanceId },
      select: { type: true, quantity: true, orderId: true, guardadoId: true, reason: true },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: 20,
    })
  const valen = async (productIds: string[], customerId = ana) => {
    const { saldos, aceptan } = await saldosParaPedir(prisma, { venueId, customerId, productIds, ahora: new Date() })
    return { saldos: saldos.map(s => s.id), aceptan: [...aceptan] }
  }

  describe('qué saldos valen (`saldosParaPedir`)', () => {
    it('el suyo, vigente y con saldo, con lo que necesita el reparto', async () => {
      const vence = enDias(20)
      const { balanceId, purchaseId } = await compra({ cantidad: 3, cubre: [shake, agua], expiresAt: vence, purchasedAt: enDias(-5) })
      const { saldos, aceptan } = await saldosParaPedir(prisma, { venueId, customerId: ana, productIds: [shake], ahora: new Date() })
      expect(saldos).toEqual([
        {
          id: balanceId,
          creditPackPurchaseId: purchaseId,
          productId: shake,
          alsoCovers: [{ productId: agua }],
          remainingQuantity: 3,
          expiresAt: vence,
          purchasedAt: expect.any(Date),
        },
      ])
      expect(aceptan).toEqual(new Set([shake]))
    })

    it('no salen el vencido, el devuelto, el agotado, el de otra clienta, el de otro negocio ni el «Ilimitado»', async () => {
      const ajena = await prisma.customer.create({ data: { venueId, firstName: 'Eva' }, select: { id: true } })
      await compra({ expiresAt: enDias(-1) })
      await compra({ status: 'REFUNDED' })
      await compra({ cantidad: 0 })
      await compra({ customerId: ajena.id })
      await compra({ venueId: otro.venue.id, customerId: ana })
      await compra({ cantidad: 99_999, unlimited: true, expiresAt: enDias(20) })
      expect(await valen([shake])).toEqual({ saldos: [], aceptan: [shake] })
    })

    it('un producto con los créditos apagados no se cubre, aunque el mismo saldo pague otro', async () => {
      const solo = await compra({ cubre: [apagado] })
      const deLosDos = await compra({ cubre: [shake, apagado], cantidad: 2 })
      expect(await valen([apagado])).toEqual({ saldos: [], aceptan: [] })
      expect(await valen([shake, apagado])).toEqual({ saldos: [deLosDos.balanceId], aceptan: [shake] })

      const orderId = await cuenta()
      expect(await queLanza({ orderId }, [r(shake, 1, 0), r(apagado, 1, 1)])).toBeInstanceOf(PaqueteNoAlcanza)
      expect([await saldo(solo.balanceId), await saldo(deLosDos.balanceId)]).toEqual([1, 2])
    })

    describe('un paquete con «Ilimitado» que cuenta desde la primera clase', () => {
      /** Ilimitado de Hatha + 10 shakes, 30 días desde la primera clase, con una clase ya reservada a `dias` de hoy. */
      async function conClaseReservada(dias: number) {
        const { purchaseId, balanceId } = await compra({ cantidad: 10, daysFromFirstClass: 30 })
        const pase = await prisma.creditItemBalance.create({
          data: {
            creditPackPurchaseId: purchaseId,
            productId: e.clases.hatha,
            unlimited: true,
            originalQuantity: 99_999,
            remainingQuantity: 99_999,
          },
        })
        const startsAt = enDias(dias)
        const endsAt = new Date(startsAt.getTime() + 3_600_000)
        const reserva = await prisma.reservation.create({
          data: {
            venueId,
            customerId: ana,
            confirmationCode: cuid(),
            startsAt,
            endsAt,
            blockedEndsAt: endsAt,
            duration: 60,
            productId: e.clases.hatha,
          },
          select: { id: true },
        })
        await prisma.creditTransaction.create({
          data: {
            venueId,
            customerId: ana,
            creditPackPurchaseId: purchaseId,
            creditItemBalanceId: pase.id,
            type: 'REDEEM',
            quantity: -1,
            reservationId: reserva.id,
          },
        })
        await prisma.$transaction(tx => recalcularVigencia(tx, [purchaseId]))
        return { purchaseId, balanceId }
      }

      it('se salta si gastarlo hoy dejaría fuera la clase que ya reservó, y usa su siguiente paquete', async () => {
        const conPase = await conClaseReservada(40)
        const { expiresAt } = await laCompra(conPase.purchaseId)
        const siguiente = await compra({ expiresAt: enDias(300) })
        expect((await valen([shake])).saldos).toEqual([siguiente.balanceId])

        await gastar({ orderId: await cuenta() }, [r(shake, 1)])
        expect([await saldo(conPase.balanceId), await saldo(siguiente.balanceId)]).toEqual([10, 0])
        expect((await laCompra(conPase.purchaseId)).expiresAt).toEqual(expiresAt)
      })

      it('si la clase cabe, sí se usa y la vigencia empieza con el pedido', async () => {
        const conPase = await conClaseReservada(10)
        const { expiresAt } = await laCompra(conPase.purchaseId)
        const orderId = await cuenta()
        await gastar({ orderId }, [r(shake, 1)])
        expect(await saldo(conPase.balanceId)).toBe(9)
        expect((await laCompra(conPase.purchaseId)).expiresAt!.getTime()).toBeLessThan(expiresAt!.getTime())
        expect(await regresar({ orderId })).toBe(1)
        expect((await laCompra(conPase.purchaseId)).expiresAt).toEqual(expiresAt)
      })
    })
  })

  describe('gastar al pedir', () => {
    it('baja el saldo y deja un REDEEM con su cuenta y su folio', async () => {
      const { balanceId, purchaseId } = await compra({ cantidad: 10 })
      const orderId = await cuenta()
      await gastar({ orderId }, [r(shake, 1)])
      expect(await saldo(balanceId)).toBe(9)
      expect(await movimientos(balanceId)).toEqual([
        { type: 'REDEEM', quantity: -1, orderId, guardadoId: null, reason: 'Pedido en línea AB123' },
      ])
      expect((await laCompra(purchaseId)).status).toBe('ACTIVE')
    })

    it('el de un pedido guardado lleva su `guardadoId`; con el último crédito, la compra queda agotada', async () => {
      const { balanceId, purchaseId } = await compra()
      const guardadoId = await guardado()
      await gastar({ guardadoId }, [r(shake, 1)])
      expect(await movimientos(balanceId)).toEqual([
        { type: 'REDEEM', quantity: -1, orderId: null, guardadoId, reason: 'Pedido en línea AB123' },
      ])
      expect([await saldo(balanceId), (await laCompra(purchaseId)).status]).toEqual([0, 'EXHAUSTED'])
    })

    it('dos renglones y dos paquetes: un solo REDEEM por saldo, primero el que vence antes', async () => {
      const tarde = await compra({ cantidad: 5, expiresAt: enDias(60) })
      const pronto = await compra({ cantidad: 2, expiresAt: enDias(5) })
      await gastar({ orderId: await cuenta() }, [r(shake, 1, 0), r(shake, 3, 1)])
      expect((await movimientos(pronto.balanceId)).map(m => m.quantity)).toEqual([-2])
      expect((await movimientos(tarde.balanceId)).map(m => m.quantity)).toEqual([-2])
      expect([await saldo(pronto.balanceId), await saldo(tarde.balanceId)]).toEqual([0, 3])
      expect([(await laCompra(pronto.purchaseId)).status, (await laCompra(tarde.purchaseId)).status]).toEqual(['EXHAUSTED', 'ACTIVE'])
    })

    it('si a la compra le queda otro saldo, sigue activa', async () => {
      const { balanceId, purchaseId } = await compra()
      await prisma.creditItemBalance.create({
        data: { creditPackPurchaseId: purchaseId, productId: agua, originalQuantity: 1, remainingQuantity: 1 },
      })
      await gastar({ orderId: await cuenta() }, [r(shake, 1)])
      expect([await saldo(balanceId), (await laCompra(purchaseId)).status]).toEqual([0, 'ACTIVE'])
    })

    it('si no alcanza para TODO, lanza sin haber escrito nada', async () => {
      const { balanceId, purchaseId } = await compra({ cantidad: 2 })
      const error = await queLanza({ orderId: await cuenta() }, [r(shake, 2, 0), r(shake, 1, 1)])
      expect(error).toBeInstanceOf(PaqueteNoAlcanza)
      expect(await movimientos(balanceId)).toEqual([])
      expect([await saldo(balanceId), (await laCompra(purchaseId)).status]).toEqual([2, 'ACTIVE'])
    })

    it('sin clienta no alcanza; sin renglones no hace nada', async () => {
      const { balanceId } = await compra()
      const orderId = await cuenta()
      expect(await queLanza({ orderId }, [r(shake, 1)], null)).toBeInstanceOf(PaqueteNoAlcanza)
      expect(await queLanza({ orderId }, [], null)).toBeNull()
      expect([await saldo(balanceId), await movimientos(balanceId)]).toEqual([1, []])
    })
  })

  describe('regresar si el pedido muere', () => {
    it('regresa completo y una sola vez, y la compra agotada vuelve a activa', async () => {
      const { balanceId, purchaseId } = await compra()
      const orderId = await cuenta()
      await gastar({ orderId }, [r(shake, 1)])
      expect([await regresar({ orderId }), await regresar({ orderId })]).toEqual([1, 0])
      expect([await saldo(balanceId), (await laCompra(purchaseId)).status]).toEqual([1, 'ACTIVE'])
      expect((await movimientos(balanceId)).filter(m => m.type === 'REFUND')).toEqual([
        { type: 'REFUND', quantity: 1, orderId, guardadoId: null, reason: 'Pedido en línea AB123: no se pagó' },
      ])
    })

    it('con la cuenta encuentra lo que gastó su guardado, y el regreso copia ese origen: el paquete no queda empezado', async () => {
      const { balanceId, purchaseId } = await compra({ cantidad: 5, daysFromFirstClass: 30 })
      const guardadoId = await guardado()
      await gastar({ guardadoId }, [r(shake, 2)])
      expect((await laCompra(purchaseId)).expiresAt).not.toBeNull()
      const orderId = await cuenta()
      await prisma.onlineOrderGuardado.update({ where: { id: guardadoId }, data: { orderId } })

      expect([await regresar({ orderId }), await regresar({ orderId }), await regresar({ guardadoId })]).toEqual([2, 0, 0])
      expect((await movimientos(balanceId))[1]).toEqual({
        type: 'REFUND',
        quantity: 2,
        orderId: null,
        guardadoId,
        reason: 'Pedido en línea AB123: no se pagó',
      })
      expect([await saldo(balanceId), (await laCompra(purchaseId)).expiresAt]).toEqual([5, null])
    })

    it('sólo lo de ESE pedido', async () => {
      const { balanceId } = await compra({ cantidad: 5 })
      const [uno, dos] = [await cuenta(), await cuenta()]
      await gastar({ orderId: uno }, [r(shake, 1)])
      await gastar({ orderId: dos }, [r(shake, 2)])
      expect(await regresar({ orderId: uno })).toBe(1)
      expect(await saldo(balanceId)).toBe(3)
    })

    it('una compra ya devuelta no recibe nada', async () => {
      const { balanceId, purchaseId } = await compra({ cantidad: 3 })
      const orderId = await cuenta()
      await gastar({ orderId }, [r(shake, 1)])
      await prisma.creditPackPurchase.update({ where: { id: purchaseId }, data: { status: 'REFUNDED' } })
      expect(await regresar({ orderId })).toBe(0)
      expect([await saldo(balanceId), (await laCompra(purchaseId)).status]).toEqual([2, 'REFUNDED'])
      expect(await movimientos(balanceId)).toHaveLength(1)
    })

    it('de dos compras, una ya devuelta: sólo regresa la otra', async () => {
      const devuelta = await compra({ expiresAt: enDias(5) })
      const buena = await compra({ expiresAt: enDias(60) })
      const orderId = await cuenta()
      await gastar({ orderId }, [r(shake, 2)])
      await prisma.creditPackPurchase.update({ where: { id: devuelta.purchaseId }, data: { status: 'REFUNDED' } })
      expect(await regresar({ orderId })).toBe(1)
      expect([await saldo(devuelta.balanceId), (await laCompra(devuelta.purchaseId)).status]).toEqual([0, 'REFUNDED'])
      expect([await saldo(buena.balanceId), (await laCompra(buena.purchaseId)).status]).toEqual([1, 'ACTIVE'])
      expect((await movimientos(devuelta.balanceId)).map(m => m.quantity)).toEqual([-1])
    })

    it('si la compra venció mientras el pedido esperaba, regresa igual, como con las reservas, y su fecha no se mueve', async () => {
      const { balanceId, purchaseId } = await compra({ expiresAt: enDias(5) })
      const orderId = await cuenta()
      await gastar({ orderId }, [r(shake, 1)])
      const expiresAt = enDias(-1)
      await prisma.creditPackPurchase.update({ where: { id: purchaseId }, data: { expiresAt } })
      expect(await regresar({ orderId })).toBe(1)
      expect(await saldo(balanceId)).toBe(1)
      expect(await laCompra(purchaseId)).toEqual({ status: 'ACTIVE', expiresAt, daysFromFirstClass: null })
    })

    it('el REFUND sale a nombre de quien tiene HOY la compra (su ficha pudo juntarse con otra)', async () => {
      const { balanceId, purchaseId } = await compra()
      const orderId = await cuenta()
      await gastar({ orderId }, [r(shake, 1)])
      const { id: customerId } = await prisma.customer.create({ data: { venueId, firstName: 'Ana' }, select: { id: true } })
      await prisma.creditPackPurchase.update({ where: { id: purchaseId }, data: { customerId } })
      await regresar({ orderId })
      expect(
        await prisma.creditTransaction.findFirst({
          where: { creditItemBalanceId: balanceId, type: 'REFUND' },
          select: { customerId: true },
        }),
      ).toEqual({ customerId })
    })

    it('uno ya pagado que se devolvió completo lo dice en su motivo', async () => {
      const { balanceId } = await compra()
      const orderId = await cuenta()
      await gastar({ orderId }, [r(shake, 1)])
      expect(await regresar({ orderId }, 'se devolvió')).toBe(1)
      expect((await movimientos(balanceId))[1].reason).toBe('Pedido en línea AB123: se devolvió')
    })
  })

  describe('dos a la vez (dos transacciones que se cruzan)', () => {
    const resultados = (llamadas: Array<() => Promise<unknown>>, tomar: Parameters<typeof enFila>[0]) =>
      enFila(
        tomar,
        llamadas.map(f => () => Promise.allSettled([f()]).then(([x]) => x)),
      ) as Promise<PromiseSettledResult<unknown>[]>

    const gastarEnSerializable: typeof gastar = (origen, renglones, customerId = ana) =>
      withSerializableRetry(tx => gastarPaqueteEnTx(tx, { venueId, customerId, origen, folio: 'AB123', renglones, ahora: new Date() }), {
        reintentarInterbloqueo: true,
      })

    it.each([
      ['READ COMMITTED', gastar],
      ['SERIALIZABLE', gastarEnSerializable],
    ])('dos pedidos con el último crédito, en %s: uno pasa y el otro no alcanza', async (_nivel, pedir) => {
      const { balanceId, purchaseId } = await compra()
      const [uno, dos] = [await cuenta(), await cuenta()]
      const [a, b] = await resultados(
        [() => pedir({ orderId: uno }, [r(shake, 1)]), () => pedir({ orderId: dos }, [r(shake, 1)])],
        elSaldo(balanceId),
      )
      const rechazos = [a, b].flatMap(x => (x.status === 'rejected' ? [x.reason] : []))
      expect(rechazos).toEqual([expect.any(PaqueteNoAlcanza)])
      expect([await saldo(balanceId), (await laCompra(purchaseId)).status]).toEqual([0, 'EXHAUSTED'])
      expect((await movimientos(balanceId)).map(m => m.quantity)).toEqual([-1])
    })

    it('la caja canjea el último mientras ella pide: a ella ya no le alcanza', async () => {
      const { balanceId } = await compra()
      const orderId = await cuenta()
      const [caja, pedido] = await resultados(
        [() => redeemItemManually(venueId, balanceId, e.staffVenueId, 'mostrador'), () => gastar({ orderId }, [r(shake, 1)])],
        elSaldo(balanceId),
      )
      expect(caja.status).toBe('fulfilled')
      expect(pedido).toEqual({ status: 'rejected', reason: expect.any(PaqueteNoAlcanza) })
      expect([await saldo(balanceId), (await movimientos(balanceId)).length]).toEqual([0, 1])
    })

    it('sólo gasta de lo que tiene bajo candado: un paquete que aparece mientras espera no se toca', async () => {
      const { balanceId } = await compra()
      const orderId = await cuenta()
      let nuevo = ''
      const [pedido] = await resultados([() => gastar({ orderId }, [r(shake, 1)])], async tx => {
        await elSaldo(balanceId)(tx)
        await tx.creditItemBalance.update({ where: { id: balanceId }, data: { remainingQuantity: 0 } })
        const { itemBalances } = await tx.creditPackPurchase.create({
          data: {
            venueId,
            customerId: ana,
            creditPackId: packs.get(venueId)!,
            amountPaid: 950,
            itemBalances: { create: { productId: shake, originalQuantity: 1, remainingQuantity: 1 } },
          },
          select: { itemBalances: { select: { id: true } } },
        })
        nuevo = itemBalances[0].id
      })
      expect(pedido).toEqual({ status: 'rejected', reason: expect.any(PaqueteNoAlcanza) })
      expect([await saldo(nuevo), await movimientos(nuevo)]).toEqual([1, []])
    })

    it('ella y la caja cancelan a la vez: un solo REFUND', async () => {
      const { balanceId } = await compra({ cantidad: 2 })
      const orderId = await cuenta()
      await gastar({ orderId }, [r(shake, 1)])
      const regresos = await enFila(elSaldo(balanceId), [() => regresar({ orderId }), () => regresar({ orderId })])
      expect(regresos.sort()).toEqual([0, 1])
      expect(await saldo(balanceId)).toBe(2)
      expect((await movimientos(balanceId)).map(m => m.quantity)).toEqual([-1, 1])
    })

    it('si otra cancelación ya lo regresó y la caja lo canjeó mientras ésta esperaba, la compra sigue agotada', async () => {
      const { balanceId, purchaseId } = await compra()
      const orderId = await cuenta()
      await gastar({ orderId }, [r(shake, 1)])
      const regresos = await enFila(
        async tx => {
          await regresarPaqueteEnTx(tx as TxConReintento, { venueId, folio: 'AB123', orderId })
          await tx.creditItemBalance.update({ where: { id: balanceId }, data: { remainingQuantity: { decrement: 1 } } })
          await tx.creditPackPurchase.update({ where: { id: purchaseId }, data: { status: 'EXHAUSTED' } })
        },
        [() => regresar({ orderId })],
      )
      expect(regresos).toEqual([0])
      expect([await saldo(balanceId), (await laCompra(purchaseId)).status]).toEqual([0, 'EXHAUSTED'])
    })
  })
})
