/**
 * hz:126035cb:D19 y D20: el Stripe en memoria de las funciones compradas aparte. Contesta con la forma medida el 24-dic en Stripe de prueba
 * (estados, errores y la llave de idempotencia en uso). La factura «en proceso» no se pudo provocar con una tarjeta de prueba: se simula
 * como la lee `cerrarFacturasSinPagar` (no deja anularla y sigue abierta). No importa nada del producto, para montarlo en su lugar:
 * `jest.mock('@/services/stripe.service', () => jest.requireActual('./hybrid-suelta.stripe').servicio)`.
 */
export const suscripciones = new Map<string, any>()
export const facturas = new Map<string, any>()
export const calendarios = new Map<string, any>()
export const cargos: string[] = []
/**
 * Qué se le pidió a Stripe, en orden; `falla` corta una llamada (antes o después de hacerla), como una red que se cae o un proceso que
 * muere. `con500`: no se corta, contesta 500.
 */
export const pedido: {
  llamadas: string[]
  falla: { en: number; hecha: boolean; con500?: boolean } | null
  alTerminar: Record<string, () => Promise<void> | void>
} = {
  llamadas: [],
  falla: null,
  alTerminar: {},
}
const copia = (x: any) => structuredClone(x)
const invalida = (message: string, statusCode = 400, code?: string) =>
  Object.assign(new Error(message), { type: 'StripeInvalidRequestError', statusCode, ...(code ? { code } : {}) })
const enVuelo = new Set<string>()
/** A una misma llave Stripe le repite 24 h lo que ya le contestó, también un 500 (docs.stripe.com/api/idempotent_requests). */
const contestado = new Map<string, { hasta: number; error?: Error; respuesta?: any }>()
const llamar = async (nombre: string, hacer: () => any, llave?: string) => {
  pedido.llamadas.push(nombre)
  const corta = pedido.falla?.en === pedido.llamadas.length ? pedido.falla : null
  const caida = () => Object.assign(new Error('An error occurred with our connection to Stripe.'), { type: 'StripeConnectionError' })
  if (corta && !corta.hecha && !corta.con500) throw caida()
  if (llave && enVuelo.has(llave)) throw invalida('There is currently another in-progress request', 409, 'idempotency_key_in_use')
  if (llave) enVuelo.add(llave)
  try {
    await new Promise(r => setTimeout(r, 15))
    let dicho = llave ? contestado.get(llave) : undefined
    if (!dicho || dicho.hasta <= Date.now()) {
      const respuesta = !corta || corta.hecha ? copia(hacer()) : undefined
      const error = corta?.con500
        ? Object.assign(new Error('An unknown error occurred'), { type: 'StripeAPIError', statusCode: 500 })
        : undefined
      dicho = { hasta: Date.now() + 86400_000, respuesta, error }
      if (llave) contestado.set(llave, dicho)
    }
    await pedido.alTerminar[nombre]?.()
    if (dicho.error) throw dicho.error
    if (corta) throw caida()
    return copia(dicho.respuesta)
  } finally {
    if (llave) enVuelo.delete(llave)
  }
}
const sub = (id: string) => suscripciones.get(id)
const factura = (id: string) => facturas.get(id)
export const servicio = {
  STRIPE_DENTRO_DEL_CANDADO: { timeout: 15000, maxNetworkRetries: 0 },
  guardarLaTarjetaConQuePague: ({ subscriptionId }: any) => llamar('guardar la tarjeta', () => sub(subscriptionId)),
  stripe: {
    subscriptions: {
      retrieve: (id: string, params: any = {}) =>
        llamar('leer suscripción', () => ({
          discounts: [],
          default_tax_rates: [],
          automatic_tax: { enabled: false },
          ...sub(id),
          ...sub(id).aMano,
          items: { ...sub(id).items, data: sub(id).items.data.map((i: any) => ({ discounts: [], tax_rates: [], ...i, ...i.aMano })) },
          latest_invoice: params?.expand?.includes('latest_invoice') ? factura(sub(id).latest_invoice) : sub(id).latest_invoice,
        })),
      update: (id: string, params: any) => llamar('cambiar suscripción', () => Object.assign(sub(id), params)),
      cancel: (id: string, _params: any, { idempotencyKey }: any) =>
        llamar(
          'cancelar',
          () => {
            if (sub(id).status === 'canceled') throw invalida(`No such subscription: '${id}'`, 404, 'resource_missing')
            return Object.assign(sub(id), { status: 'canceled', schedule: null })
          },
          idempotencyKey,
        ),
    },
    subscriptionSchedules: {
      retrieve: (id: string) => llamar('leer calendario', () => calendarios.get(id)),
      create: ({ from_subscription }: any, { idempotencyKey }: any) =>
        llamar(
          'crear calendario',
          () => {
            const s = sub(from_subscription)
            if (s.schedule) throw invalida('You cannot migrate a subscription that is already attached to a schedule')
            const [item] = s.items.data
            const calendario = {
              id: `sub_sched_${from_subscription}_${calendarios.size + 1}`,
              status: 'active',
              customer: s.customer,
              subscription: s.id,
              released_subscription: null,
              end_behavior: 'release',
              metadata: {},
              phases: [
                {
                  start_date: item.current_period_start,
                  end_date: item.current_period_end,
                  items: s.items.data.map((i: any) => ({
                    price: i.price.id,
                    quantity: i.quantity,
                    discounts: [],
                    tax_rates: [],
                    ...i.aMano,
                  })),
                  discounts: [],
                  default_tax_rates: [],
                  automatic_tax: { enabled: false },
                  // Lo que alguien puso a mano en la suscripción: Stripe lo copia al calendario.
                  ...s.aMano,
                },
              ],
            }
            calendarios.set(calendario.id, calendario)
            s.schedule = calendario.id
            return calendario
          },
          idempotencyKey,
        ),
      update: (id: string, params: any, { idempotencyKey }: any) =>
        llamar(
          'cambiar calendario',
          () => {
            const { status } = calendarios.get(id)
            // Medido el 24-dic: uno que Stripe ya soltó no se cambia.
            if (status !== 'active')
              throw invalida(
                `You cannot update a subscription schedule that is currently in the \`${status}\` status. It must be in \`not_started, active\` status to be updated.`,
              )
            let corte: number
            const phases = params.phases.map(({ duration, ...fase }: any) => {
              const start_date = fase.start_date ?? corte
              corte = fase.end_date ?? start_date + (duration?.interval_count ?? 1) * 30 * 86400
              return { ...fase, start_date, end_date: corte, discounts: [], default_tax_rates: [] }
            })
            calendarios.set(id, { ...calendarios.get(id), ...params, phases })
            // Medido: con «termina ahí», Stripe le pone esa fecha a la suscripción.
            sub(calendarios.get(id).subscription).cancel_at = params.end_behavior === 'cancel' ? corte! : null
            return calendarios.get(id)
          },
          idempotencyKey,
        ),
    },
    invoices: {
      list: ({ subscription }: any) =>
        llamar('listar facturas', () => ({
          has_more: false,
          data: [...facturas.values()].filter(f => f.parent.subscription_details.subscription === subscription).reverse(),
        })),
      retrieve: (id: string) => llamar('leer factura', () => factura(id)),
      update: (id: string, params: any) => llamar('cambiar factura', () => Object.assign(factura(id), params)),
      finalizeInvoice: (id: string) =>
        llamar('finalizar', () => {
          if (factura(id).status !== 'draft') throw invalida('This invoice is not a draft and cannot be finalized again.')
          return Object.assign(factura(id), { status: 'open' })
        }),
      voidInvoice: (id: string) =>
        llamar('anular', () => {
          const f = factura(id)
          if (f.status === 'paid') throw invalida('Invoices with `paid` payments cannot be voided.')
          if (f.status !== 'open') throw invalida("You can only pass in open invoices. This invoice isn't open.")
          if (f.enProceso) throw invalida('This invoice has a payment that is processing.')
          // Medido: al anular la rechazada, Stripe regresa la suscripción a `active`.
          const s = sub(f.parent.subscription_details.subscription)
          if (s.status === 'past_due') s.status = 'active'
          return Object.assign(f, { status: 'void', auto_advance: false, next_payment_attempt: null })
        }),
    },
    invoicePayments: {
      list: ({ invoice }: any) =>
        llamar('leer pagos', () => {
          const f = factura(invoice)
          const charge = {
            id: `ch_${invoice}`,
            amount: f.total,
            amount_refunded: f.devuelto ?? 0,
            currency: 'mxn',
            paid: true,
            disputed: !!f.disputada,
          }
          return {
            has_more: false,
            data:
              f.status === 'paid' ? [{ status: 'paid', currency: 'mxn', amount_paid: f.total, payment: { type: 'charge', charge } }] : [],
          }
        }),
    },
    /** `f.disputada`: el estado de la disputa de su cargo (`needs_response`, `won`…). */
    disputes: {
      list: async ({ charge }: any) => ({ has_more: false, data: [{ status: factura(charge.replace(/^ch_/, '')).disputada }] }),
    },
    creditNotes: { list: async () => ({ has_more: false, data: [] }) },
  },
}
