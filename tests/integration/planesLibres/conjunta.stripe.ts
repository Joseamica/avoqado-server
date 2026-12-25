/**
 * Planes libres B4 (P6): el Stripe de la prueba conjunta, en memoria. No importa nada del producto, para que cada archivo lo monte en lugar
 * del paquete y lo reciban todos los servicios, también los que abren su propio cliente:
 * `jest.mock('stripe', () => jest.fn(() => jest.requireActual('./conjunta.stripe').stripe))`.
 *
 * Una factura nace ABIERTA, como en Stripe: sólo la paga `cobrar` (ella abrió la liga) o `invoices.pay` (Avoqado le cobró a su tarjeta), y
 * cada cargo queda en `cargos`. Así «un solo cargo» se cuenta; no se supone.
 */
const sello = `${Date.now()}${process.pid}`
let n = 0
const llave = () => `cj${sello}n${++n}`
const segundos = () => Math.floor(Date.now() / 1000)
/** Stripe contesta copias: tener la respuesta en la mano no cambia lo que él guarda. */
const copia = <T>(x: T): T => structuredClone(x)

const precios = new Map<string, any>()
const clientes = new Map<string, any>()
const intentos = new Map<string, any>()
const sesiones = new Map<string, any>()
const porLlave = new Map<string, string>()
export const suscripciones = new Map<string, any>()
export const facturas = new Map<string, any>()
/** Cada cargo de verdad, en orden. */
export const cargos: Array<{ factura: string; centavos: number; tarjeta: string }> = []
/** Las tarjetas que el banco rechaza. */
export const rechazadas = new Set<string>()

const leer = (mapa: Map<string, any>, id: string) => {
  const guardado = mapa.get(id)
  if (!guardado) throw Object.assign(new Error('No such object'), { type: 'StripeInvalidRequestError', code: 'resource_missing' })
  return guardado
}
/** Una lista de Stripe: se espera entera o se recorre. */
const lista = (data: any[]) =>
  Object.assign(Promise.resolve({ data: copia(data), has_more: false }), {
    autoPagingEach: async (cada: (x: any) => unknown) => {
      for (const x of copia(data)) if ((await cada(x)) === false) return
    },
  })
const tarjetaDe = (id: string, duena?: string) => ({
  id,
  type: 'card',
  customer: [...intentos.values()].find(si => si.payment_method === id)?.customer ?? duena ?? null,
  card: { brand: 'visa', last4: id.slice(-4) },
})
/** Sin `expand`, Stripe contesta sólo el id de la última factura y el de la tarjeta. */
const verSuscripcion = (id: string, expand: string[] = []) => {
  const { latest_invoice, default_payment_method: pm, ...sub } = leer(suscripciones, id)
  const pide = (campo: string) => expand.some(e => e.split('.').includes(campo))
  return copia({
    ...sub,
    latest_invoice: pide('latest_invoice') ? leer(facturas, latest_invoice) : latest_invoice,
    default_payment_method: pm && pide('default_payment_method') ? tarjetaDe(pm, sub.customer) : pm,
  })
}

/**
 * La factura del periodo que trae la suscripción, sin pagar: un renglón por función y, en la primera, los `extras` (el crédito de lo que se
 * reemplaza). La de una prueba es de $0, y la que el crédito cubre entera también: nacen pagadas; lo que sobra es saldo del cliente.
 */
function facturar(sub: any, billing_reason: 'subscription_create' | 'subscription_cycle', extras: any[] = []) {
  const id = llave()
  const gratis = sub.status === 'trialing'
  const total = gratis
    ? 0
    : [...sub.items.data.map((i: any) => i.price.unit_amount), ...extras.map(e => e.price_data.unit_amount)].reduce((s, x) => s + x, 0)
  const cliente = leer(clientes, sub.customer)
  const antes = cliente.balance ?? 0
  const centavos = Math.max(0, total + antes)
  cliente.balance = Math.min(0, total + antes)
  const factura = {
    id: `in_${id}`,
    customer: sub.customer,
    billing_reason,
    created: segundos(),
    parent: { subscription_details: { subscription: sub.id, metadata: sub.metadata } },
    status: centavos ? 'open' : 'paid',
    attempted: false,
    currency: 'mxn',
    total,
    amount_due: centavos,
    amount_paid: 0,
    amount_remaining: centavos,
    starting_balance: antes,
    ending_balance: cliente.balance,
    post_payment_credit_notes_amount: 0,
    hosted_invoice_url: `https://pagar.test/in_${id}`,
    lines: {
      has_more: false,
      data: [
        ...sub.items.data.map((item: any, i: number) => ({
          id: `il_${id}_${i}`,
          amount: gratis ? 0 : item.price.unit_amount,
          quantity: 1,
          pricing: { price_details: { price: item.price.id } },
          parent: { subscription_item_details: { subscription_item: item.id, proration: false } },
          period: { start: item.current_period_start, end: item.current_period_end },
        })),
        ...extras.map((e, i) => ({
          id: `il_${id}_extra_${i}`,
          amount: e.price_data.unit_amount,
          quantity: 1,
          pricing: { price_details: { price: null, product: e.price_data.product } },
          parent: { invoice_item_details: { proration: false } },
          period: { start: segundos(), end: segundos() },
        })),
      ],
    },
  }
  facturas.set(factura.id, factura)
  sub.latest_invoice = factura.id
  return factura
}

/** Se cobra una factura abierta a esa tarjeta; si el banco la rechaza, queda abierta e intentada. */
export function cobrar(id: string, tarjeta: string) {
  const factura = leer(facturas, id)
  if (factura.status !== 'open') throw new Error(`La factura ${id} está ${factura.status}: no se cobra otra vez`)
  factura.attempted = true
  if (rechazadas.has(tarjeta)) throw Object.assign(new Error('Your card was declined.'), { type: 'StripeCardError', code: 'card_declined' })
  const centavos = factura.amount_remaining
  cargos.push({ factura: id, centavos, tarjeta })
  Object.assign(factura, { status: 'paid', amount_paid: centavos, amount_remaining: 0 })
  Object.assign(suscripciones.get(factura.parent.subscription_details.subscription), { status: 'active', default_payment_method: tarjeta })
  return copia(factura)
}

/** Empieza otro ciclo de la suscripción: Stripe le abre su factura. */
export function otroCiclo(subscriptionId: string) {
  const sub = leer(suscripciones, subscriptionId)
  for (const item of sub.items.data) {
    const dura = item.current_period_end - item.current_period_start
    item.current_period_start = item.current_period_end
    item.current_period_end += dura
  }
  return copia(facturar(sub, 'subscription_cycle'))
}

/** Ella pone su tarjeta en la ventana de Stripe: su SetupIntent queda confirmado. Devuelve su id. */
export function confirmarTarjeta(clientSecret: string, tarjeta: string): string {
  const [id] = clientSecret.split('_secret')
  Object.assign(leer(intentos, id), { status: 'succeeded', payment_method: tarjeta })
  return id
}

export const stripe = {
  prices: {
    list: async ({ lookup_keys }: any) => lista([...precios.values()].filter(p => lookup_keys.includes(p.lookup_key))),
    retrieve: async (id: string) => copia(leer(precios, id)),
    create: async ({ product, product_data: _producto, recurring, ...precio }: any) => {
      const id = llave()
      const nuevo = {
        id: `price_${id}`,
        active: true,
        product: product ?? `prod_${id}`,
        recurring: { interval_count: 1, ...recurring },
        ...precio,
      }
      precios.set(nuevo.id, nuevo)
      return copia(nuevo)
    },
  },
  customers: {
    create: async (datos: any) => {
      const nuevo = { id: `cus_${llave()}`, balance: 0, invoice_settings: { default_payment_method: null }, default_source: null, ...datos }
      clientes.set(nuevo.id, nuevo)
      return copia(nuevo)
    },
    update: async (id: string, datos: any) => copia(Object.assign(leer(clientes, id), datos)),
    retrieve: async (id: string) => copia(leer(clientes, id)),
    listBalanceTransactions: async () => lista([]),
  },
  setupIntents: {
    create: async (datos: any) => {
      const id = `seti_${llave()}`
      const nuevo = { id, client_secret: `${id}_secret`, status: 'requires_payment_method', payment_method: null, ...datos }
      intentos.set(id, nuevo)
      return copia(nuevo)
    },
    retrieve: async (id: string) => copia(leer(intentos, id)),
  },
  paymentMethods: {
    retrieve: async (id: string) => tarjetaDe(id),
    list: async ({ customer }: any) =>
      lista([...intentos.values()].filter(si => si.customer === customer && si.payment_method).map(si => tarjetaDe(si.payment_method))),
  },
  subscriptions: {
    /** La misma llave es la misma suscripción: un reintento no abre otra. */
    create: async (params: any, { idempotencyKey }: any = {}) => {
      if (porLlave.has(idempotencyKey)) return verSuscripcion(porLlave.get(idempotencyKey)!, params.expand)
      const id = llave()
      const suyos = params.items.map((i: any) => leer(precios, i.price))
      const [precio] = suyos
      const desde = segundos()
      const finDePrueba = params.trial_period_days ? desde + params.trial_period_days * 86400 : null
      const hasta = finDePrueba ?? desde + (precio.recurring.interval === 'year' ? 365 : 30) * 86400
      const sub = {
        id: `sub_${id}`,
        customer: params.customer,
        status: finDePrueba ? 'trialing' : 'incomplete',
        trial_start: finDePrueba && desde,
        trial_end: finDePrueba,
        created: desde,
        metadata: params.metadata ?? {},
        schedule: null,
        pending_update: null,
        pause_collection: null,
        cancel_at: null,
        cancel_at_period_end: false,
        default_payment_method: params.default_payment_method ?? null,
        items: {
          has_more: false,
          data: suyos.map((p: any, i: number) => ({
            id: i ? `si_${id}_${i}` : `si_${id}`,
            price: copia(p),
            quantity: 1,
            current_period_start: desde,
            current_period_end: hasta,
          })),
        },
      }
      suscripciones.set(sub.id, sub)
      if (idempotencyKey) porLlave.set(idempotencyKey, sub.id)
      const { status } = facturar(sub, 'subscription_create', params.add_invoice_items)
      // Lo que el crédito cubre entero no espera un pago.
      if (sub.status === 'incomplete' && status === 'paid') sub.status = 'active'
      return verSuscripcion(sub.id, params.expand)
    },
    retrieve: async (id: string, params: any = {}) => verSuscripcion(id, params?.expand),
    list: ({ customer, status, expand }: any) =>
      lista(
        [...suscripciones.values()]
          .filter(s => s.customer === customer && (status === 'all' || s.status !== 'canceled'))
          .map(s => verSuscripcion(s.id, expand)),
      ),
    update: async (id: string, cambio: any) => {
      Object.assign(leer(suscripciones, id), cambio)
      return verSuscripcion(id)
    },
    cancel: async (id: string) => {
      Object.assign(leer(suscripciones, id), { status: 'canceled', canceled_at: segundos() })
      return verSuscripcion(id)
    },
  },
  products: { create: async (producto: any) => copia(producto) },
  invoices: {
    retrieve: async (id: string) => copia(leer(facturas, id)),
    // De la más nueva a la más vieja, como las da Stripe.
    list: ({ subscription, customer, status }: any) =>
      lista(
        [...facturas.values()]
          .filter(f => !subscription || f.parent.subscription_details.subscription === subscription)
          .filter(f => (!customer || f.customer === customer) && (!status || f.status === status))
          .reverse(),
      ),
    pay: async (id: string, { payment_method }: any) => cobrar(id, payment_method),
    voidInvoice: async (id: string) => copia(Object.assign(leer(facturas, id), { status: 'void' })),
  },
  // La factura, su cobro y su pago comparten la llave: `in_X`, `ch_X` y `pi_X`.
  invoicePayments: {
    list: async ({ invoice, payment }: any) =>
      lista(
        payment
          ? [{ invoice: payment.payment_intent.replace('pi_', 'in_') }]
          : cargos
              .filter(c => c.factura === invoice)
              .map(c => ({
                status: 'paid',
                currency: 'mxn',
                amount_paid: c.centavos,
                payment: {
                  type: 'charge',
                  charge: {
                    id: invoice.replace('in_', 'ch_'),
                    amount: c.centavos,
                    amount_refunded: 0,
                    currency: 'mxn',
                    paid: true,
                    disputed: false,
                  },
                },
              })),
      ),
  },
  charges: { retrieve: async (id: string) => ({ id, payment_intent: id.replace('ch_', 'pi_') }) },
  creditNotes: { list: async () => lista([]) },
  disputes: { list: async () => lista([]) },
  checkout: {
    sessions: {
      create: async (params: any) => {
        const id = `cs_${llave()}`
        const nueva = { id, status: 'open', payment_status: 'unpaid', subscription: null, url: `https://pagar.test/${id}`, ...params }
        sesiones.set(id, nueva)
        return copia(nueva)
      },
      list: async ({ customer, status }: any) => lista([...sesiones.values()].filter(s => s.customer === customer && s.status === status)),
      retrieve: async (id: string) => copia(leer(sesiones, id)),
      expire: async (id: string) => copia(Object.assign(leer(sesiones, id), { status: 'expired' })),
    },
  },
}

/** Ella paga en la página de Stripe: ahí nace su suscripción y se le cobra. Devuelve la sesión como llega en el aviso. */
export async function pagarEnSuPagina(url: string, tarjeta: string) {
  const sesion = leer(sesiones, url.split('/').pop()!)
  const { id, latest_invoice } = await stripe.subscriptions.create({
    customer: sesion.customer,
    items: sesion.line_items,
    ...sesion.subscription_data,
  })
  cobrar(latest_invoice, tarjeta)
  return copia(Object.assign(sesion, { status: 'complete', payment_status: 'paid', subscription: id }))
}
