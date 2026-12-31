/** hz:37752219:D8 · `create_payment_link` y `create_customer_payment_link`: la moneda que se enseña es la que se cobra, siempre pesos. */
import { registerPaymentLinkTools } from '@/mcp/tools/paymentLinks'
import prisma from '@/utils/prismaClient'
import { ensena } from '../../../__helpers__/ensenaLoQueGuarda'
import { laFila, mundoDelAsistente } from './_mundo'

const mundo = mundoDelAsistente('liga', registerPaymentLinkTools)
let comercio: string
beforeAll(async () => {
  const provider = await prisma.paymentProvider.upsert({
    where: { code: 'STRIPE_CONNECT' },
    update: {},
    create: { code: 'STRIPE_CONNECT', name: 'Stripe Connect', type: 'PAYMENT_PROCESSOR' },
  })
  const clave = `liga-${mundo.m.venueId}`
  const { id } = await prisma.ecommerceMerchant.create({
    data: {
      ...{ venueId: mundo.m.venueId, providerId: provider.id, channelName: 'Web', businessName: 'Liga', contactEmail: 'liga@ejemplo.test' },
      ...{ publicKey: `pk_${clave}`, secretKeyHash: `sk_${clave}`, providerCredentials: {}, active: true, chargesEnabled: true },
    },
  })
  comercio = id
})

const liga = (a: Record<string, unknown>) => ({ tabla: 'PaymentLink', es: { venueId: mundo.m.venueId }, a })
const interno = () => ({
  'PaymentLink.createdById': [mundo.m.owner, 'quien la crea es quien confirma'] as [unknown, string],
  'PaymentLink.shortCode': 'la dirección de la liga: nace al crearla y se contesta',
  'PaymentLink.ecommerceMerchantId': 'el cobro en línea del negocio: sólo tiene uno',
})
const creada = (guardado: Parameters<typeof laFila>[0]) => {
  const { id, shortCode } = laFila(guardado, 'PaymentLink')
  return { id, shortCode }
}

ensena('create_payment_link', 'monto fijo en pesos', ['venueId', 'title', 'amount', 'currency=MXN'], async () => ({
  c: mundo.c,
  interno: interno(),
  conocidos: [mundo.m.venueId, mundo.m.owner, comercio],
  pedir: { venueId: mundo.m.venueId, title: 'Anticipo boda', amount: 150.5, currency: 'MXN' },
  mensaje: [
    { dice: 'Voy a CREAR un link de cobro público (pay.avoqado.io): "Anticipo boda" —', guarda: liga({ title: 'Anticipo boda' }) },
    { dice: 'monto fijo $150.50 MXN,', guarda: liga({ amountType: 'FIXED', amount: 150.5, currency: 'MXN' }) },
    { dice: 'pago, sin expiración.', guarda: liga({ purpose: 'PAYMENT', expiresAt: null }) },
    { dice: 'Cualquiera con el link podrá pagar.', guarda: liga({ status: 'ACTIVE' }) },
    { dice: 'Vuelve a llamar con confirm:true para crearlo.', regla: 'es la instrucción para el asistente' },
  ],
  datos: {
    preview: { title: 'Anticipo boda', amountType: 'FIXED', amount: 150.5, purpose: 'PAYMENT', currency: 'MXN', expiresAt: null },
  },
  contesta: guardado => ({
    ok: true,
    paymentLink: { ...creada(guardado), title: 'Anticipo boda', amountType: 'FIXED', amount: 150.5, status: 'ACTIVE' },
  }),
}))

ensena('create_customer_payment_link', 'monto fijo en pesos', ['venueId', 'customerId', 'title', 'amount', 'currency=MXN'], async () => {
  const { venueId, owner } = mundo.m
  const phone = `55${String(Date.now()).slice(-8)}`
  const customer = await prisma.customer.create({
    data: { venueId, firstName: 'Ana', lastName: 'Prueba', phone },
    select: { id: true, firstName: true, lastName: true, email: true, phone: true },
  })
  return {
    c: mundo.c,
    interno: interno(),
    conocidos: [venueId, owner, comercio, customer.id],
    pedir: { venueId, customerId: customer.id, title: 'Tinte', amount: 850, currency: 'MXN' },
    mensaje: [
      { dice: 'Confirma crear la liga de pago «Tinte»', guarda: liga({ title: 'Tinte', purpose: 'PAYMENT' }) },
      { dice: 'por $850.00 MXN,', guarda: liga({ amountType: 'FIXED', amount: 850, currency: 'MXN' }) },
      { dice: 'de un solo pago, sin vencimiento.', guarda: liga({ isReusable: false, expiresAt: null }) },
      { dice: 'Todos sus pagos se atribuirán a este cliente.', guarda: liga({ customerId: customer.id, status: 'ACTIVE' }) },
    ],
    datos: {
      preview: {
        ...{ venueId, customerId: customer.id, customer, title: 'Tinte', amount: 850, currency: 'MXN' },
        ...{ purpose: 'PAYMENT', expiresAt: null, isReusable: false },
      },
    },
    contesta: guardado => ({
      ok: true,
      paymentLink: { ...creada(guardado), title: 'Tinte', customer, amount: 850, status: 'ACTIVE' },
    }),
  }
})
