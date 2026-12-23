/**
 * hz:14c40593:D4 (fases 2 y 3 de «Separar cuenta por producto»): lo que TODA lectura de la cuenta tiene que decir antes de cobrar, contra
 * PostgreSQL real. Las apps enseñan lo que vale cada producto (`items[].parteCents`) y frenan con `noSePuedeSeparar`, también sin red, con lo
 * que leyeron aquí. El POS y la terminal corren los mismos casos.
 *
 * No es un `.test.ts` a propósito: exporta una función (como `delivery-channels/ingestionContract.ts`). Quien la llama pone sus simulacros y
 * borra las mesas (`afterAll(borrarLasMesas)`).
 */
import { randomUUID } from 'crypto'
import cuid from 'cuid'
import { Prisma } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { compOrderItem } from '@/services/mobile/comp-item.mobile.service'
import { mergeOrders, payCashOrder, splitOrderItems } from '@/services/mobile/order.mobile.service'
import { processIntents } from '@/services/mobile/sync.mobile.service'
import { nuevoRepartoDeCuenta, nuevoRepartoDirigido } from '@/services/shared/repartoDescuento'
import { applyPredefinedDiscount } from '@/services/tpv/discount.tpv.service'
import * as mesas from '@tests/__helpers__/mesaSeparada'

const QUITA_LOS_DESCUENTOS =
  'Quita los descuentos (o la recompensa) antes de separar la cuenta: su monto se calculó sobre la cuenta completa.'
const clienta = async (venueId: string) =>
  (await prisma.customer.create({ data: { venueId, firstName: 'Clienta' }, select: { id: true } })).id
/** Otros $5 de descuento en la cuenta, ya en su total. */
async function otrosCinco(orderId: string, extra: Partial<Prisma.OrderDiscountUncheckedCreateInput>) {
  const reparto = nuevoRepartoDeCuenta({ conPromociones: true }) as unknown as Prisma.InputJsonValue
  await prisma.orderDiscount.create({ data: { orderId, type: 'FIXED_AMOUNT', name: '$5', value: 5, amount: 5, reparto, ...extra } })
  await mesas.recalcular(orderId)
}

/**
 * Lo que una cuenta puede traer y no deja separarla: cómo se le pone a la Mesa 4 y el texto con que separar la rechaza. Al leerla, el POS y
 * la terminal tienen que decir el mismo (`noSePuedeSeparar`, hz:14c40593:D4).
 */
const NO_SE_SEPARA: Array<[que: string, poner: (m: Awaited<ReturnType<typeof mesas.mesa4>>) => Promise<unknown>, texto: string]> = [
  [
    'un premio de sellos',
    async ({ venueId, orderId }) => {
      const customerId = await clienta(venueId)
      const fila = await prisma.orderDiscount.findFirstOrThrow({ where: { orderId }, select: { id: true } })
      const { id: stampCardId } = await prisma.stampCard.create({
        data: { customerId, venueId, cycle: 1, stampsRequired: 5, stampsEarned: 5, completedAt: new Date() },
        select: { id: true },
      })
      await prisma.stampReward.create({
        data: {
          stampCardId,
          customerId,
          venueId,
          rewardType: 'PERCENTAGE',
          rewardValue: 10,
          rewardLabel: '10 %',
          orderDiscountId: fila.id,
        },
      })
    },
    QUITA_LOS_DESCUENTOS,
  ],
  [
    'puntos canjeados',
    async ({ venueId, orderId }) => {
      const customerId = await clienta(venueId)
      const { id } = await prisma.loyaltyTransaction.create({
        data: { customerId, type: 'REDEEM', points: -50, orderId },
        select: { id: true },
      })
      await otrosCinco(orderId, { loyaltyTransactionId: id })
    },
    QUITA_LOS_DESCUENTOS,
  ],
  ['una cortesía de toda la cuenta', ({ orderId }) => otrosCinco(orderId, { type: 'COMP', isComp: true }), QUITA_LOS_DESCUENTOS],
  [
    'un descuento sólo para un producto',
    ({ orderId, tacos }) =>
      otrosCinco(orderId, { reparto: nuevoRepartoDirigido(5, { [tacos]: 5 }, { espejo: false }) as unknown as Prisma.InputJsonValue }),
    QUITA_LOS_DESCUENTOS,
  ],
  [
    'un descuento anotado sólo en el total',
    ({ orderId }) => prisma.order.update({ where: { id: orderId }, data: { discountAmount: 30 } }),
    QUITA_LOS_DESCUENTOS,
  ],
  [
    'vales de mostrador',
    ({ tacos }) => prisma.orderItem.update({ where: { id: tacos }, data: { releasedAreaTicketLineId: cuid() } }),
    'Esta cuenta tiene vales de mostrador: no se puede separar ni juntar. Para pagar entre varios, registra abonos en la misma cuenta.',
  ],
  [
    'un cargo por servicio puesto a mano',
    ({ orderId }) => prisma.orderServiceCharge.updateMany({ where: { orderId }, data: { isAutomatic: false } }),
    'Quita los cobros por servicio antes de separar la cuenta.',
  ],
  [
    'un abono',
    ({ venueId, orderId }) =>
      prisma.payment.create({
        data: { venueId, orderId, amount: 50, method: 'CASH', status: 'COMPLETED', feePercentage: 0, feeAmount: 0, netAmount: 50 },
      }),
    'Esta cuenta ya tiene un cobro registrado: ya no se puede separar.',
  ],
  [
    'todo pagado',
    ({ orderId }) => prisma.order.update({ where: { id: orderId }, data: { paymentStatus: 'PAID' } }),
    'No se puede separar una cuenta ya pagada',
  ],
  [
    'la cuenta cerrada',
    ({ orderId }) => prisma.order.update({ where: { id: orderId }, data: { status: 'COMPLETED' } }),
    'La cuenta ya está cerrada',
  ],
  [
    'el total que manda una plataforma de reparto',
    ({ orderId }) => prisma.order.update({ where: { id: orderId }, data: { originSystem: 'DELIVERY_PLATFORM' } }),
    'Este pedido viene de la plataforma de reparto y su total lo manda ella: aquí sólo se cobra.',
  ],
  [
    'una tarjeta de regalo',
    async ({ venueId, orderId }) => {
      const { id: giftCardId } = await prisma.giftCard.create({
        data: {
          venueId,
          organizationId: venueId,
          codeHash: randomUUID(),
          codeEnc: 'x',
          codeLast4: '0000',
          pageToken: randomUUID(),
          initialAmount: 120,
          balance: 0,
          termsVersion: 'x',
          deliveryChannel: 'PRINTED',
        },
        select: { id: true },
      })
      await mesas.renglon(orderId, 'Tarjeta de regalo', 120, 0, 4, { giftCardId }) // la base sólo la acepta al nacer el renglón
    },
    'Esta cuenta es de tarjetas de regalo y no admite divisiones de cuenta. Si hay un error, cancélala y crea otra.',
  ],
  [
    'un «Pagar después» con dos clientes',
    async ({ venueId, orderId }) => {
      const [customerId, otra] = [await clienta(venueId), await clienta(venueId)]
      await prisma.order.update({
        where: { id: orderId },
        data: { payLater: true, customerId, orderCustomers: { create: { customerId: otra, isPrimary: true } } },
      })
    },
    'Esta cuenta tiene un cliente en «Detalles» distinto al de su «Pagar después». Corrige el cliente antes de dividirla o juntarla.',
  ],
]

export function casosAlLeerLaCuenta(quien: string, getOrder: (venueId: string, orderId: string) => Promise<unknown>): void {
  describe(`Al leer la cuenta en ${quien}: lo que vale cada producto en una cuenta aparte, y si se puede separar`, () => {
    const leer = async ({ venueId, orderId }: { venueId: string; orderId: string }) => {
      const { items, total, noSePuedeSeparar } = JSON.parse(JSON.stringify(await getOrder(venueId, orderId))) // como le llega a la app
      return {
        partes: Object.fromEntries(items.map((i: { id: string; parteCents: number | null }) => [i.id, i.parteCents])) as Record<
          string,
          number | null
        >,
        total: Math.round(Number(total) * 100),
        noSePuedeSeparar,
      }
    }
    const totalCents = async (orderId: string) => Math.round(Number((await mesas.dinero(orderId)).total) * 100)

    it('Mesa 4: $118.80, $39.60 y $89.10, con su descuento y su servicio; la cuenta nueva vale lo de los suyos', async () => {
      const m = await mesas.mesa4()
      const tacos = { [m.tacos]: 11_880 }
      const losOtros = { [m.refresco]: 3_960, [m.pozole]: 8_910 }
      expect(await leer(m)).toEqual({ partes: { ...tacos, ...losOtros }, total: 24_750, noSePuedeSeparar: null })

      const nueva = { ...m, orderId: await mesas.separarRefrescoYPozole(m) }
      expect(await leer(nueva)).toEqual({ partes: losOtros, total: 12_870, noSePuedeSeparar: null })
      expect(await leer(m)).toEqual({ partes: tacos, total: 11_880, noSePuedeSeparar: null })
    })

    type Mesa4 = Awaited<ReturnType<typeof mesas.mesa4>>
    const deshacer = (m: Mesa4, nueva: string) =>
      mergeOrders(m.venueId, m.orderId, nueva, m.staffId, { porCuenta: true, deshacerSeparacion: true })
    const juntar = (m: Mesa4, destino: string, origen: string) => mergeOrders(m.venueId, destino, origen, m.staffId, { porCuenta: true })
    /** De qué cuenta salió ésta y con cuál se juntó. */
    const parientes = async (m: Mesa4, orderId: string) => {
      const { separadaDe, juntadaCon } = JSON.parse(JSON.stringify(await getOrder(m.venueId, orderId)))
      return { separadaDe, juntadaCon }
    }
    const nombrada = async (id: string) => ({
      orderId: id,
      ...(await prisma.order.findUniqueOrThrow({ where: { id }, select: { orderNumber: true } })),
    })
    const NINGUNA = { separadaDe: null, juntadaCon: null }

    it.each<[string, (m: Mesa4, nueva: string) => Promise<unknown>, boolean]>([
      ['deshecha', deshacer, true],
      ['juntada con «Fusionar cuentas»', (m, nueva) => juntar(m, m.orderId, nueva), true],
      ['ya pagada', (_m, nueva) => prisma.order.update({ where: { id: nueva }, data: { paymentStatus: 'PAID' } }), false],
    ])(
      'la cuenta que nació al separar dice de cuál salió, para ofrecer «Deshacer separación» en cualquier aparato; %s, ya no (y si se juntó, con cuál)',
      async (_como, cerrar, seJunto) => {
        const m = await mesas.mesa4()
        expect(await parientes(m, m.orderId)).toEqual(NINGUNA) // una cuenta que nadie separó

        const nueva = await mesas.separarRefrescoYPozole(m)
        const original = await nombrada(m.orderId)
        expect(await parientes(m, nueva)).toEqual({
          separadaDe: { ...original, newLocalOrderId: expect.any(String), noSePuedeDeshacer: null },
          juntadaCon: null,
        })
        expect(await parientes(m, m.orderId)).toEqual(NINGUNA) // la original no salió de ninguna

        await cerrar(m, nueva)
        expect(await parientes(m, nueva)).toEqual({ separadaDe: null, juntadaCon: seJunto ? original : null })
      },
    )

    // La CAJERA cobra la original y el MESERO, en la nueva, seguía viendo «Deshacer separación» prendido.
    const abonar = (m: Mesa4, orderId: string) =>
      payCashOrder(m.venueId, orderId, { amount: 5000, tip: 0, staffId: m.staffId, idempotencyKey: randomUUID() })
    const CON_ABONO = 'Una de las dos cuentas ya tiene pagos: cobra lo que falte de cada una por separado.'
    it.each<[string, (m: Mesa4, nueva: string) => Promise<unknown>, texto: string]>([
      ['la original tiene un abono', m => abonar(m, m.orderId), CON_ABONO],
      ['ésta tiene un abono', (m, nueva) => abonar(m, nueva), CON_ABONO],
      [
        'la original ya se cobró',
        async m => {
          const { total } = await prisma.order.findUniqueOrThrow({ where: { id: m.orderId }, select: { total: true } })
          await payCashOrder(m.venueId, m.orderId, {
            amount: Number(total) * 100,
            tip: 0,
            staffId: m.staffId,
            idempotencyKey: randomUUID(),
          })
        },
        'La otra cuenta ya se cobró: esta separación ya no se puede deshacer.',
      ],
      [
        'la original ya se canceló',
        m => prisma.order.update({ where: { id: m.orderId }, data: { status: 'CANCELLED' } }),
        'La otra cuenta ya se cerró: esta separación ya no se puede deshacer.',
      ],
      [
        'la original ya se juntó con otra',
        async m => juntar(m, (await mesas.tercera(m, 100)).id, m.orderId),
        'La otra cuenta ya se cerró: esta separación ya no se puede deshacer.',
      ],
    ])('si %s, la nueva sigue diciendo de cuál salió y con qué llave, y por qué ya no se deshace', async (_que, cerrar, texto) => {
      const m = await mesas.mesa4({ conCupon: false }) // con cupón, la original no se junta con otra
      const nueva = await mesas.separarRefrescoYPozole(m)
      const { separadaDe } = await parientes(m, nueva)
      expect(separadaDe).toMatchObject({ orderId: m.orderId, noSePuedeDeshacer: null })
      await cerrar(m, nueva)
      expect(await parientes(m, nueva)).toEqual({ separadaDe: { ...separadaDe, noSePuedeDeshacer: texto }, juntadaCon: null })
    })

    // Separó con mal internet y se perdió la respuesta: por la llave, su app sabe que ésta es la que ya cobró sin red y no la cobra otra vez.
    it('dice con qué llave nació: la del aparato que separó, ninguna si no la mandó, o la que le puso después la cola', async () => {
      const separar = async (m: Mesa4, newLocalOrderId?: string) =>
        (await splitOrderItems(m.venueId, m.orderId, [m.refresco, m.pozole], m.staffId, { newLocalOrderId })).created.id
      const suLlave = async (m: Mesa4, nueva: string) => (await parientes(m, nueva)).separadaDe.newLocalOrderId
      const llave = randomUUID()
      const m = await mesas.mesa4()
      expect(await suLlave(m, await separar(m, llave))).toBe(llave)

      const sinLlave = await mesas.mesa4()
      const nueva = await separar(sinLlave)
      expect(await suLlave(sinLlave, nueva)).toBeNull()
      await prisma.venue.update({ where: { id: sinLlave.venueId }, data: { status: 'TRIAL' } }) // sin candados de plan
      const deLaCola = randomUUID()
      const itemRefs = [{ id: sinLlave.refresco }, { id: sinLlave.pozole }]
      const [ack] = await processIntents({
        venueId: sinLlave.venueId,
        staffId: sinLlave.staffId,
        deviceId: 'tableta-1',
        intents: [{ id: randomUUID(), type: 'SPLIT_ORDER', payload: { orderId: sinLlave.orderId, itemRefs, newLocalOrderId: deLaCola } }],
        authorizeIntent: () => true,
      })
      expect(ack).toMatchObject({ status: 'ACKED', result: { createdOrderId: nueva } })
      expect(await suLlave(sinLlave, nueva)).toBe(deLaCola)
    })

    // Sin esto las apps pintan «Esta cuenta está cancelada, abre una nueva.» y mandan a la cajera a cobrar dos veces.
    it('si la cuenta con la que se juntó se juntó después con otra, dice la última; una cancelada de verdad, ninguna', async () => {
      const m = await mesas.mesa4({ conCupon: false }) // con cupón, la original no se junta con otra
      const nueva = await mesas.separarRefrescoYPozole(m)
      const otra = (await mesas.tercera(m, 100)).id
      await deshacer(m, nueva)
      await juntar(m, otra, m.orderId)
      const ultima = { separadaDe: null, juntadaCon: await nombrada(otra) }
      expect(await parientes(m, nueva)).toEqual(ultima)
      expect(await parientes(m, m.orderId)).toEqual(ultima)

      const cancelada = (await mesas.tercera(m, 50)).id
      await prisma.order.update({ where: { id: cancelada }, data: { status: 'CANCELLED' } })
      expect(await parientes(m, cancelada)).toEqual(NINGUNA)
    })

    it('un descuento a un extra puesto en «Mesa 4 - 2» después de separar: cada parte sigue siendo lo que cobra, y dice por qué ya no se separa', async () => {
      const m = await mesas.mesa4()
      await mesas.delCatalogo(m.venueId, m.refresco, 'Café', 5)
      const { id: groupId } = await prisma.modifierGroup.create({ data: { venueId: m.venueId, name: 'Leches' }, select: { id: true } })
      const { id: avena } = await prisma.modifier.create({ data: { groupId, name: 'Avena', price: 15 }, select: { id: true } })
      await prisma.orderItem.update({
        where: { id: m.refresco },
        data: { quantity: 2, unitPrice: 5, modifiers: { create: { modifierId: avena, name: 'Avena', quantity: 1, price: 15 } } },
      })
      const enLeches = await prisma.discount.create({
        data: {
          venueId: m.venueId,
          name: '50 % en leches',
          type: 'PERCENTAGE',
          value: 50,
          scope: 'MODIFIER',
          targetModifierIds: [avena],
          isStackable: true,
        },
        select: { id: true },
      })
      const orderId = await mesas.separarRefrescoYPozole(m)
      expect(await applyPredefinedDiscount(m.venueId, orderId, enLeches.id, undefined)).toMatchObject({ success: true, amount: 15 })

      // Café: $40 − $15 de la leche, su 10 % de cupón y su 10 % de servicio = $24.75; el Pozole, sus $89.10 de siempre.
      const { partes, total, noSePuedeSeparar } = await leer({ ...m, orderId })
      expect(partes).toEqual({ [m.refresco]: 2_475, [m.pozole]: 8_910 })
      expect(total).toBe(11_385)
      expect(noSePuedeSeparar).toBe(QUITA_LOS_DESCUENTOS)
      await expect(splitOrderItems(m.venueId, orderId, [m.pozole], m.staffId)).rejects.toMatchObject({ message: noSePuedeSeparar })
    })

    it.each(NO_SE_SEPARA)('con %s dice por qué, con el mismo texto que contesta separar', async (_que, poner, texto) => {
      const m = await mesas.mesa4()
      await poner(m)
      expect((await leer(m)).noSePuedeSeparar).toBe(texto)
      await expect(splitOrderItems(m.venueId, m.orderId, [m.pozole], m.staffId)).rejects.toMatchObject({ message: texto })
    })

    it('🔴 una que ya se juntó dice dónde seguir, no «ya está cerrada»', async () => {
      const m = await mesas.mesa4()
      const nueva = await mesas.separarRefrescoYPozole(m)
      await mergeOrders(m.venueId, m.orderId, nueva, m.staffId, { porCuenta: true, deshacerSeparacion: true })
      const { noSePuedeSeparar } = await leer({ ...m, orderId: nueva })
      expect(noSePuedeSeparar).toBe('Esta cuenta ya se juntó con otra. Búscala en el plano de mesas y sigue ahí.')
      await expect(splitOrderItems(m.venueId, nueva, [m.pozole], m.staffId)).rejects.toMatchObject({ message: noSePuedeSeparar })
    })

    it('🔴 si ese cálculo truena por un dato raro, la cuenta abre igual; si no se puede leer de cuál salió, no', async () => {
      const m = await mesas.mesa4()
      jest.spyOn(prisma.stampReward, 'findFirst').mockRejectedValueOnce(new Error('un dato que no se entiende'))
      const { total, noSePuedeSeparar } = await leer(m)
      expect([total, noSePuedeSeparar ?? null]).toEqual([24_750, null])

      // Sin eso, el aparato que la separó no reconoce su propia cuenta y la podría cobrar otra vez: mejor que se vuelva a abrir.
      jest.spyOn(prisma.separacionDeCuenta, 'findFirst').mockRejectedValueOnce(new Error('se cayó la base'))
      await expect(getOrder(m.venueId, m.orderId)).rejects.toThrow('se cayó la base')
    })

    it('una tarjeta que no pasó y un abono ya devuelto no la frenan: tampoco frenan al separar', async () => {
      const m = await mesas.mesa4()
      const deLaCuenta = { venueId: m.venueId, orderId: m.orderId, feePercentage: 0, feeAmount: 0 }
      await prisma.payment.createMany({
        data: [
          { ...deLaCuenta, method: 'CREDIT_CARD', status: 'FAILED', amount: 60, netAmount: 60 },
          { ...deLaCuenta, method: 'CASH', status: 'COMPLETED', amount: 50, netAmount: 50 },
          { ...deLaCuenta, method: 'CASH', status: 'COMPLETED', type: 'REFUND', amount: -50, netAmount: -50, reopenedAmount: 50 },
        ],
      })
      expect((await leer(m)).noSePuedeSeparar).toBeNull()
      await mesas.separarRefrescoYPozole(m)
    })

    it('con el IVA aparte no inventa importes; con un descuento que restó IVA con la regla anterior, además dice por qué', async () => {
      const m = await mesas.mesaConIvaAparte()
      const sinImportes = { partes: { [m.tacos]: null, [m.pozole]: null }, total: 25_119 }
      expect(await leer(m)).toEqual({ ...sinImportes, noSePuedeSeparar: null })

      await prisma.orderDiscount.updateMany({ where: { orderId: m.orderId }, data: { reparto: Prisma.DbNull } })
      const { noSePuedeSeparar } = await leer(m)
      expect(noSePuedeSeparar).toMatch(/restó IVA con la regla anterior/)
      await expect(splitOrderItems(m.venueId, m.orderId, [m.pozole], m.staffId)).rejects.toMatchObject({ message: noSePuedeSeparar })
    })

    it('con un cargo por servicio que no se puede leer, la cuenta abre y ningún producto trae importe', async () => {
      const m = await mesas.mesa4()
      await prisma.orderServiceCharge.updateMany({ where: { orderId: m.orderId }, data: { renglones: { [m.tacos]: { cents: 'doce' } } } })
      expect(await leer(m)).toEqual({
        partes: { [m.tacos]: null, [m.refresco]: null, [m.pozole]: null },
        total: 24_750,
        noSePuedeSeparar: null,
      })
    })

    it.each(['el primero', 'el segundo'])(
      'dos productos de la misma hora y un centavo que sobra: es del mismo que al separar, aunque se agregara %s',
      async cual => {
        const m = await mesas.mesa4({ conCupon: false })
        const [conElCentavo, sinEl] = [cuid(), cuid()].sort() // el desempate de separar es el id
        for (const id of cual === 'el primero' ? [conElCentavo, sinEl] : [sinEl, conElCentavo]) {
          await mesas.renglon(m.orderId, 'Agua', 10.05, 0, 4, { id })
        }
        await mesas.recalcular(m.orderId)
        const { partes, total } = await leer(m)
        expect(total).toBe(29_711) // $270.10 y su 10 %: $27.01
        expect([partes[conElCentavo], partes[sinEl]]).toEqual([1_106, 1_105])

        const { created } = await splitOrderItems(m.venueId, m.orderId, [conElCentavo], m.staffId)
        expect(await totalCents(created.id)).toBe(1_106)
      },
    )

    it('con un combo, un producto en cortesía y un servicio de monto fijo, cada parte sigue siendo lo que cobra su cuenta', async () => {
      const m = await mesas.mesa4()
      await prisma.orderServiceCharge.create({
        data: { orderId: m.orderId, name: 'Descorche', type: 'FIXED_AMOUNT', value: 30, amount: 30, taxable: true, isAutomatic: true },
      })
      const combo = await mesas.combo(m.venueId, m.orderId, 99.99)
      await compOrderItem({ venueId: m.venueId, orderId: m.orderId, itemId: m.pozole, reason: 'Tardó la cocina', staffId: m.staffId })

      const { partes, total, noSePuedeSeparar } = await leer(m)
      expect(noSePuedeSeparar).toBeNull()
      expect(partes[m.pozole]).toBe(0)
      expect(Object.values(partes).reduce<number>((s, c) => s + c!, 0)).toBe(total)

      const { created } = await splitOrderItems(m.venueId, m.orderId, [combo, m.refresco], m.staffId)
      expect(await totalCents(created.id)).toBe(partes[combo]! + partes[m.refresco]!)
      expect(await totalCents(m.orderId)).toBe(partes[m.tacos]!)
    })
  })
}
