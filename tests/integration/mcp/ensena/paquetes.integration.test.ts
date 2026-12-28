/** hz:39ee10e9:D9 · `sell_credit_pack` y `redeem_credit`: qué trae el paquete, hasta cuándo sirve, que no se cobra y cuándo se acaba. */
import { formatInTimeZone } from 'date-fns-tz'
import { es } from 'date-fns/locale'
import { registerCreditPackTools } from '@/mcp/tools/creditPacks'
import prisma from '@/utils/prismaClient'
import { type Caso, comprobarQueSeDetiene, ensena } from '../../../__helpers__/ensenaLoQueGuarda'
import { categoria } from '../../commission/_mundoComisiones'
import { enZ, laFila, mundoDelAsistente } from './_mundo'

// Antes que el mundo: los paquetes se borran primero, y el negocio al final.
afterAll(async () => {
  if (!mundo.m) return
  const where = { venueId: mundo.m.venueId }
  await prisma.creditTransaction.deleteMany({ where })
  await prisma.creditItemBalance.deleteMany({ where: { creditPackPurchase: where } })
  await prisma.creditPackPurchase.deleteMany({ where })
  await prisma.creditPack.deleteMany({ where })
})
const mundo = mundoDelAsistente('paquetes', registerCreditPackTools)

let n = 0
/** Una clienta que se encuentra por su nombre, una clase que acepta paquetes y el paquete. */
async function clienta() {
  const nombre = `Ana${++n}`
  return {
    nombre: `${nombre} Prueba`,
    ...(await prisma.customer.create({ data: { venueId: mundo.m.venueId, firstName: nombre, lastName: 'Prueba' } })),
  }
}
/** El día del negocio que cae `dias` días después de hoy: ese día todavía se sirve completo. */
const dentroDe = (dias: number) =>
  formatInTimeZone(new Date(Date.now() + dias * 86_400_000), 'America/Mexico_City', "d 'de' MMMM 'de' yyyy", { locale: es })
const clase = async (name: string) =>
  prisma.product.create({
    data: {
      venueId: mundo.m.venueId,
      sku: `clase-${++n}`,
      name,
      price: 0,
      type: 'CLASS',
      allowCreditRedemption: true,
      categoryId: await categoria(mundo.m),
    },
  })
async function paquete(
  renglones: { clase: { id: string }; quantity: number; unlimited?: boolean }[],
  datos: { validityDays?: number; validityStartsOnFirstClass?: boolean } = {},
) {
  return prisma.creditPack.create({
    data: {
      venueId: mundo.m.venueId,
      name: `Paquete ${++n}`,
      price: 800,
      currency: 'MXN',
      ...datos,
      items: { create: renglones.map(r => ({ productId: r.clase.id, quantity: r.quantity, unlimited: r.unlimited ?? false })) },
    },
  })
}
const enDias = (dias: number) =>
  formatInTimeZone(new Date(Date.now() + dias * 86_400_000), 'America/Mexico_City', "d 'de' MMMM 'de' yyyy", { locale: es })
const comprado = (customerId: string, creditPackId: string, a = {}) => ({
  tabla: 'CreditPackPurchase',
  es: { customerId, creditPackId },
  a: { amountPaid: 800, status: 'ACTIVE', ...a },
})
const saldoNuevo = (productId: string, cuantos: number) => ({
  tabla: 'CreditItemBalance',
  es: { productId },
  a: { originalQuantity: cuantos, remainingQuantity: cuantos },
})
const entrada = (customerId: string, cuantos: number, a = {}) => ({
  tabla: 'CreditTransaction',
  es: { customerId },
  a: { type: 'PURCHASE', quantity: cuantos, ...a },
})
const gastado = (id: string) => ({ tabla: 'Customer', es: { id }, de: { totalSpent: 0 }, a: { totalSpent: 800 } })
const NO_COBRA = 'Aquí no se cobra: los $800.00 se cobran aparte, y se suman a lo que ha gastado.'
const quienVende = async (): Promise<Caso['interno']> => {
  const { id } = await prisma.staffVenue.findFirstOrThrow({ where: { staffId: mundo.m.owner, venueId: mundo.m.venueId } })
  return {
    'CreditTransaction.createdById': [id, 'quien lo entrega es quien confirma'],
    'CreditPackPurchase.purchasedAt': 'cuándo se entregó',
  }
}
const venta = (customerSearch: string, packSearch: string) => ({ venueId: mundo.m.venueId, customerSearch, packSearch })
const vendido =
  (customer: string, pack: string, message: string): Caso['contesta'] =>
  guardado => ({
    ok: true,
    sold: { customer, pack, amountPaid: 800, purchaseId: laFila(guardado, 'CreditPackPurchase').id },
    message,
  })

ensena('sell_credit_pack', 'vence contando desde la entrega, con nota', ['venueId', 'customerSearch', 'packSearch', 'note'], async () => {
  const [ana, yin] = [await clienta(), await clase('Yin')]
  const p = await paquete([{ clase: yin, quantity: 5 }], { validityDays: 30 })
  return {
    c: mundo.c,
    conocidos: [mundo.m.venueId, mundo.m.owner],
    interno: await quienVende(),
    pedir: { ...venta(ana.nombre, p.name), note: 'Pagó en efectivo' },
    mensaje: [
      {
        dice: `Se le entrega a ${ana.nombre} el paquete «${p.name}» de $800.00: 5 créditos de Yin.`,
        guarda: [comprado(ana.id, p.id), saldoNuevo(yin.id, 5), entrada(ana.id, 5)],
      },
      {
        dice: `Vale 30 días desde la entrega: si es hoy, hasta el ${enDias(30)}.`,
        guarda: comprado(ana.id, p.id, {
          expiresAt: expect.stringMatching(new RegExp(`^${new Date(Date.now() + 30 * 86_400_000).toISOString().slice(0, 13)}`)),
        }),
      },
      { dice: NO_COBRA, guarda: gastado(ana.id) },
      { dice: 'Se anota: «Pagó en efectivo».', guarda: entrada(ana.id, 5, { reason: 'Pagó en efectivo' }) },
    ],
    datos: { preview: { customer: ana.nombre, pack: p.name, amountPaid: 800, includes: [{ product: 'Yin', credits: 5 }] } },
    contesta: vendido(
      ana.nombre,
      p.name,
      `Paquete entregado: ${ana.nombre} ya tiene 5 créditos de Yin, hasta el ${enDias(30)}. No se registró ningún cobro.`,
    ),
  }
})

ensena('sell_credit_pack', 'dos clases y sus días empiezan con la primera', ['venueId', 'customerSearch', 'packSearch'], async () => {
  const [ana, yin, barre] = [await clienta(), await clase('Yin'), await clase('Barre')]
  const p = await paquete(
    [
      { clase: yin, quantity: 1 },
      { clase: barre, quantity: 8 },
    ],
    { validityDays: 45, validityStartsOnFirstClass: true },
  )
  return {
    c: mundo.c,
    conocidos: [mundo.m.venueId, mundo.m.owner],
    interno: await quienVende(),
    pedir: venta(ana.nombre, p.name),
    mensaje: [
      {
        dice: `Se le entrega a ${ana.nombre} el paquete «${p.name}» de $800.00: 1 crédito de Yin y 8 créditos de Barre.`,
        guarda: [comprado(ana.id, p.id), saldoNuevo(yin.id, 1), saldoNuevo(barre.id, 8), entrada(ana.id, 1), entrada(ana.id, 8)],
      },
      {
        dice: 'Vale 45 días desde su primera clase.',
        guarda: comprado(ana.id, p.id, { daysFromFirstClass: 45, expiresAt: null }),
      },
      { dice: NO_COBRA, guarda: gastado(ana.id) },
    ],
    datos: {
      preview: {
        customer: ana.nombre,
        pack: p.name,
        amountPaid: 800,
        includes: [
          { product: 'Yin', credits: 1 },
          { product: 'Barre', credits: 8 },
        ],
      },
    },
    contesta: vendido(
      ana.nombre,
      p.name,
      `Paquete entregado: ${ana.nombre} ya tiene 1 crédito de Yin y 8 créditos de Barre. No se registró ningún cobro.`,
    ),
  }
})

it('🔴 mientras se leía, el paquete trae menos clases: no entrega nada y pide otra vista', async () => {
  const [ana, yin] = [await clienta(), await clase('Yin')]
  const p = await paquete([{ clase: yin, quantity: 5 }])
  await comprobarQueSeDetiene(mundo.c, 'sell_credit_pack', {
    pedir: venta(ana.nombre, p.name),
    entretanto: () => prisma.creditPackItem.updateMany({ where: { creditPackId: p.id }, data: { quantity: 4 } }),
  })
})

/** Un paquete que ya compró, con lo que le queda de cada clase. */
async function suPaquete(
  renglones: { clase: { id: string }; quedan: number; unlimited?: boolean }[],
  datos: { expiresAt?: Date; daysFromFirstClass?: number } = {},
) {
  const ana = await clienta()
  const p = await paquete(renglones.map(r => ({ ...r, quantity: r.unlimited ? 99_999 : 5 })))
  const compra = await prisma.creditPackPurchase.create({
    data: {
      venueId: mundo.m.venueId,
      customerId: ana.id,
      creditPackId: p.id,
      amountPaid: 800,
      status: 'ACTIVE',
      ...datos,
      itemBalances: {
        create: renglones.map(r => ({
          productId: r.clase.id,
          originalQuantity: r.unlimited ? 99_999 : 5,
          remainingQuantity: r.quedan,
          unlimited: r.unlimited ?? false,
        })),
      },
    },
    include: { itemBalances: true },
  })
  const saldoDe = (productId: string) => compra.itemBalances.find(b => b.productId === productId)!
  return { ana, p, compra, saldoDe }
}
const usa = (saldo: { id: string }, de: number, a: number) => ({
  tabla: 'CreditItemBalance',
  es: { id: saldo.id },
  de: { remainingQuantity: de },
  a: { remainingQuantity: a },
})
const canje = (compra: { id: string; customerId: string }, cuantos: number, a = {}) => ({
  tabla: 'CreditTransaction',
  es: { creditPackPurchaseId: compra.id, customerId: compra.customerId },
  a: { type: 'REDEEM', quantity: -cuantos, ...a },
})
const deLaVista = (saldo: { id: string }) => ({ resolvedBalanceId: saldo.id, idempotencyKey: expect.stringMatching(/^mcp-/) })
const porSuLlave = async (): Promise<Caso['interno']> => ({
  ...(await quienVende()),
  'CreditTransaction.idempotencyKey': 'con lo que se reconoce la misma confirmación',
})

ensena('redeem_credit', 'el último de esa clase, y con él se acaba el paquete', ['venueId', 'search', 'product', 'reason'], async () => {
  const yin = await clase('Yin')
  const { ana, p, compra, saldoDe } = await suPaquete([{ clase: yin, quedan: 1 }])
  return {
    c: mundo.c,
    conocidos: [mundo.m.venueId, mundo.m.owner],
    interno: await porSuLlave(),
    pedir: { venueId: mundo.m.venueId, search: ana.nombre, product: 'Yin', reason: 'Vino a las 7' },
    mensaje: [
      {
        dice: `Se usa 1 crédito de «Yin» del paquete «${p.name}» de ${ana.nombre}: hoy tiene 1 y quedarían 0.`,
        guarda: [usa(saldoDe(yin.id), 1, 0), canje(compra, 1)],
      },
      {
        dice: 'Con esto se acaba el paquete.',
        guarda: { tabla: 'CreditPackPurchase', es: { id: compra.id }, de: { status: 'ACTIVE' }, a: { status: 'EXHAUSTED' } },
      },
      { dice: 'Se anota: «Vino a las 7».', guarda: canje(compra, 1, { reason: 'Vino a las 7' }) },
    ],
    datos: {
      ...deLaVista(saldoDe(yin.id)),
      preview: { customer: ana.nombre, product: 'Yin', pack: p.name, expiresAt: null, remaining: 1, after: 0 },
    },
    contesta: guardado => ({
      ok: true,
      redeemed: {
        customer: ana.nombre,
        product: 'Yin',
        pack: p.name,
        quantity: 1,
        remaining: 0,
        expiresAt: null,
        transactionId: laFila(guardado, 'CreditTransaction').id,
      },
      message: `Se usó 1 crédito de «Yin» de ${ana.nombre}. El paquete ya se acabó.`,
    }),
    alRepetir: { alreadyRedeemed: true, message: 'Este canje ya estaba hecho: no se descontó otra vez. El paquete ya se acabó.' },
  }
})

ensena('redeem_credit', 'dos de una clase, y del paquete todavía queda otra', ['venueId', 'search', 'product', 'quantity'], async () => {
  const [yin, barre] = [await clase('Yin'), await clase('Barre')]
  const vence = new Date(Date.now() + 10 * 86_400_000)
  const { ana, p, compra, saldoDe } = await suPaquete(
    [
      { clase: yin, quedan: 2 },
      { clase: barre, quedan: 1 },
    ],
    { expiresAt: vence },
  )
  return {
    c: mundo.c,
    conocidos: [mundo.m.venueId, mundo.m.owner],
    interno: await porSuLlave(),
    pedir: { venueId: mundo.m.venueId, search: ana.nombre, product: 'Yin', quantity: 2 },
    mensaje: [
      {
        dice: `Se usan 2 créditos de «Yin» del paquete «${p.name}» de ${ana.nombre}: hoy tiene 2 y quedarían 0.`,
        guarda: [usa(saldoDe(yin.id), 2, 0), canje(compra, 2)],
      },
    ],
    datos: {
      ...deLaVista(saldoDe(yin.id)),
      preview: { customer: ana.nombre, product: 'Yin', pack: p.name, expiresAt: vence.toISOString(), remaining: 2, after: 0 },
    },
    contesta: guardado => ({
      ok: true,
      redeemed: {
        customer: ana.nombre,
        product: 'Yin',
        pack: p.name,
        quantity: 2,
        remaining: 0,
        expiresAt: vence.toISOString(),
        transactionId: laFila(guardado, 'CreditTransaction').id,
      },
      message: `Se usaron 2 créditos de «Yin» de ${ana.nombre}. De Yin le quedan 0 en ese paquete.`,
    }),
    alRepetir: {
      alreadyRedeemed: true,
      message: 'Este canje ya estaba hecho: no se descontó otra vez. De Yin le quedan 0 en ese paquete.',
    },
  }
})

ensena('redeem_credit', 'un ilimitado sin estrenar', ['venueId', 'search'], async () => {
  const barre = await clase('Barre')
  const { ana, p, compra, saldoDe } = await suPaquete([{ clase: barre, quedan: 99_999, unlimited: true }], { daysFromFirstClass: 30 })
  return {
    c: mundo.c,
    conocidos: [mundo.m.venueId, mundo.m.owner],
    interno: {
      ...(await porSuLlave()),
      'CreditItemBalance.remainingQuantity': [99_998, 'por dentro, un ilimitado es un número que nunca se acaba'],
    },
    pedir: { venueId: mundo.m.venueId, search: ana.nombre },
    mensaje: [
      { dice: `Se registra 1 uso de «Barre» del paquete ilimitado «${p.name}» de ${ana.nombre}.`, guarda: canje(compra, 1) },
      {
        dice: `Con este uso empieza a contar su vigencia de 30 días: hoy, hasta el ${dentroDe(30)}.`,
        guarda: { tabla: 'CreditPackPurchase', es: { id: compra.id }, de: { expiresAt: null }, a: { expiresAt: expect.any(String) } },
      },
    ],
    datos: {
      ...deLaVista(saldoDe(barre.id)),
      preview: {
        customer: ana.nombre,
        product: 'Barre',
        pack: p.name,
        expiresAt: null,
        remaining: 99_999,
        after: 99_998,
        unlimited: true,
      },
    },
    contesta: guardado => ({
      ok: true,
      redeemed: {
        customer: ana.nombre,
        product: 'Barre',
        pack: p.name,
        quantity: 1,
        remaining: 99_998,
        unlimited: true,
        expiresAt: enZ(laFila(guardado, 'CreditPackPurchase').expiresAt),
        transactionId: laFila(guardado, 'CreditTransaction').id,
      },
      message: `Se registró 1 uso de «Barre» de ${ana.nombre}. Su paquete es ilimitado. Vence el ${dentroDe(30)}.`,
    }),
    alRepetir: {
      alreadyRedeemed: true,
      message: `Este canje ya estaba hecho: no se descontó otra vez. Su paquete es ilimitado. Vence el ${dentroDe(30)}.`,
    },
  }
})

ensena('redeem_credit', 'su primera clase es la próxima semana y usa uno hoy: vence antes', ['venueId', 'search'], async () => {
  const yin = await clase('Yin')
  const vencia = new Date(Date.now() + 37 * 86_400_000)
  vencia.setUTCMilliseconds(123) // la base quita los ceros del final: con «.120» no casaría
  const { ana, p, compra, saldoDe } = await suPaquete([{ clase: yin, quedan: 4 }], { daysFromFirstClass: 30, expiresAt: vencia })
  return {
    c: mundo.c,
    conocidos: [mundo.m.venueId, mundo.m.owner],
    interno: await porSuLlave(),
    pedir: { venueId: mundo.m.venueId, search: ana.nombre },
    mensaje: [
      {
        dice: `Se usa 1 crédito de «Yin» del paquete «${p.name}» de ${ana.nombre}: hoy tiene 4 y quedarían 3.`,
        guarda: [usa(saldoDe(yin.id), 4, 3), canje(compra, 1)],
      },
      {
        dice: `Con este uso sus 30 días cuentan desde hoy: vence el ${dentroDe(30)} y no el ${dentroDe(37)}.`,
        guarda: {
          ...{ tabla: 'CreditPackPurchase', es: { id: compra.id } },
          ...{ de: { expiresAt: vencia.toISOString().replace('Z', '') }, a: { expiresAt: expect.any(String) } },
        },
      },
    ],
    datos: {
      ...deLaVista(saldoDe(yin.id)),
      preview: { customer: ana.nombre, product: 'Yin', pack: p.name, expiresAt: vencia.toISOString(), remaining: 4, after: 3 },
    },
    contesta: guardado => ({
      ok: true,
      redeemed: {
        ...{ customer: ana.nombre, product: 'Yin', pack: p.name, quantity: 1, remaining: 3 },
        expiresAt: enZ(laFila(guardado, 'CreditPackPurchase').expiresAt),
        transactionId: laFila(guardado, 'CreditTransaction').id,
      },
      message: `Se usó 1 crédito de «Yin» de ${ana.nombre}. De Yin le quedan 3 en ese paquete. Vence el ${dentroDe(30)}.`,
    }),
    alRepetir: {
      alreadyRedeemed: true,
      message: `Este canje ya estaba hecho: no se descontó otra vez. De Yin le quedan 3 en ese paquete. Vence el ${dentroDe(30)}.`,
    },
  }
})
