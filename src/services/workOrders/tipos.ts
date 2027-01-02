// Contrato de Encargos: lo que viaja entre el SERVIDOR, el DASHBOARD y la liga del cliente. El DASHBOARD lleva una copia con
// los mismos nombres. Importes en pesos como `number`; días 'YYYY-MM-DD'; horas 'HH:mm'; instantes ISO.

export type EstadoDeEncargo = 'QUOTED' | 'ACCEPTED' | 'DELIVERED' | 'CANCELLED'
export type TasaDeEncargo = 'IVA_16' | 'IVA_8' | 'IVA_0' | 'EXENTO'
export interface CampoDeAjustes {
  key: string
  label: string
  visibleToCustomer: boolean
}
/** Sólo las vivas (máximo 10). */
export interface EtapaVista {
  id: string
  name: string
  position: number
  pieces: number
}
export interface Plantilla {
  key: 'general' | 'jewelry' | 'bakery' | 'auto'
  itemNoun: string
  stages: string[]
  fields: Omit<CampoDeAjustes, 'key'>[]
}
export interface AjustesVista {
  configured: boolean
  enabled: boolean
  hasLive: boolean
  version: number
  preset: Plantilla['key']
  itemNoun: string
  depositPercent: number
  markupPercent: number | null // null = sin permiso de costos
  validityDays: number
  ivaTratamiento: TasaDeEncargo
  terms: string | null
  howToPay: string | null
  contactPhone: string | null
  satProductKey: string | null
  satUnitKey: string | null
  fields: CampoDeAjustes[]
  stages: EtapaVista[]
  presets: Plantilla[]
}
export type RespuestaDeAjustes = { available: false } | ({ available: true } & AjustesVista)
export interface AjustesInput
  extends Omit<AjustesVista, 'configured' | 'hasLive' | 'version' | 'presets' | 'stages' | 'markupPercent' | 'fields'> {
  fields: { key?: string; label: string; visibleToCustomer: boolean }[] // sin key = dato nuevo; el SERVIDOR se la pone
  expectedVersion: number
  markupPercent?: number
  stages: { id?: string; name: string }[] // en orden; la que falta se archiva
}

export interface RenglonInput {
  concept: string
  quantity: number
  unitPrice: number
  satProductKey?: string | null
  satUnitKey?: string | null
}
export interface CostoInput {
  concept: string
  quantity: number
  unit: string
  unitCost: number
  extraPercent: number
}
export interface CostosInput {
  markupPercent: number
  lines: CostoInput[]
}
/** `photoIds`: las que ve el cliente. Sin mandar, `photoIds` y `costs` se quedan como estaban; `costs` sin renglones los quita. */
export interface PiezaInput {
  itemId?: string
  title: string
  fields: { key: string; label: string; value: string; visibleToCustomer: boolean }[] // label y visibleToCustomer: como los enseñó el Cotizador
  lines: RenglonInput[]
  costs?: CostosInput
  photoIds?: string[]
}
export interface BorradorInput {
  ivaTratamiento: TasaDeEncargo
  pieces: PiezaInput[]
  depositAmount: number
  validUntil: string
  promisedOn: string | null
  promisedTime: string | null
  terms: string | null
}
export interface CrearInput {
  altaKey: string /* uuid que nace al abrir el Cotizador. NO se llama clientKey: el panel se saltaría su «una sola vez» (api.ts:121) */
  customerId: string
  sellerStaffId?: string | null
  /** Lo que el negocio ya había recibido antes de usar Avoqado. Pide `work-orders:refund`. */
  receivedBefore?: number
  draft: BorradorInput
}

export interface PiezaVista {
  itemId: string
  title: string
  fields: { key: string; label: string; value: string; visibleToCustomer: boolean }[]
  photoIds: string[]
  lines: (Required<RenglonInput> & { amount: number })[]
  total: number
  costs?: CostosInput // sólo con permiso
}
export interface CotizacionVista {
  number: number
  state: 'DRAFT' | 'SENT' | 'ACCEPTED' | 'REPLACED' | 'WITHDRAWN'
  expired: boolean
  ivaTratamiento: TasaDeEncargo
  total: number
  depositAmount: number
  validUntil: string
  promisedOn: string | null
  promisedTime: string | null
  terms: string | null
  sentAt: string | null
  acceptedAt: string | null
  acceptedVia: 'LINK' | 'STAFF' | null
  acceptedByName: string | null
  pieces: PiezaVista[]
}
export interface FichaVista {
  id: string
  folio: string
  status: EstadoDeEncargo
  version: number
  createdAt: string
  customer: { id: string; name: string; phone: string | null }
  seller: { id: string; name: string } | null
  ivaTratamiento: TasaDeEncargo
  promisedOn: string | null
  promisedTime: string | null
  link: string | null
  agreed: CotizacionVista | null
  pending: CotizacionVista | null
  draft: CotizacionVista | null
  items: { id: string; title: string; stageId: string | null; ready: boolean }[] // las vivas de lo aprobado
  photos: { id: string; itemId: string; clientKey: string; previewUrl: string; locked: boolean }[]
  cancelledAt: string | null
  cancelReason: string | null
  costsVisible: boolean // el permiso de quien la lee: sin él, una pieza sin `costs` no quiere decir que no los tenga
  receivedBefore?: number // sólo si hay. También en `money`, que no existe hasta que se aprueba
  money?: DineroVista // sólo con una versión aprobada: antes no hay nada que cobrar
  actions?: AccionDeDinero[] // lo que se puede hacer ahora, por cómo está y por los permisos de quien la lee
}
export type AccionDeDinero =
  | 'COLLECT'
  | 'TERMINAL'
  | 'TERMINAL_REMOVE'
  | 'DELIVER'
  | 'DELIVER_OWING'
  | 'UNDO_DELIVERY'
  | 'FORGIVE'
  | 'CANCEL'
  | 'CANCEL_WITH_MONEY'
  | 'RECEIVED_BEFORE'
export interface DineroVista {
  agreed: number
  receivedBefore: number // lo que ya había dado antes de que el negocio usara Avoqado
  received: number // lo que se quedó el negocio: sin propina, sin `receivedBefore` y sin lo que devolvió
  forgiven: number
  returned: number // lo que salió y nadie debe; cancelado, todo lo que salió. Una corrección no es dinero que salió
  remaining: number
  depositMissing: number // del anticipo acordado; $0 si ya se entregó o se canceló
  deliveredAt: string | null
  dueOn: string | null // qué día lo paga: sólo entregado y mientras falte
  terminal: { any: boolean; needsUpdate: number } // si alguna terminal puede cobrarlo, y cuántas podrían si se actualizan
  atTerminal: { since: string } | null
  accounts: {
    orderId: string
    folio: string
    additional: boolean
    state: 'OPEN' | 'PAID' | 'VOID'
    total: number
    remaining: number
    saleOn: string | null // el día en que se hizo venta
    invoicedOutsideAt?: string | null // desde cuándo consta que la facturó su contador, por fuera
    canMarkInvoiced?: boolean // quien la lee puede decir que la facturó su contador: con importe y sin factura viva de Avoqado
  }[]
  movements: MovimientoVista[] // del más nuevo al más viejo
}
export interface MovimientoVista {
  id: string
  kind: 'PAYMENT' | 'REFUND'
  at: string
  amount: number // siempre positivo y sin propina: `kind` da el signo
  tip: number
  method: string
  by: string | null
  register: string | null // la caja a la que entró o de la que salió, si fue efectivo
  manual: boolean // anotado a mano: no lo cobró una terminal ni el punto de venta
  note?: string // la que escribió quien lo anotó, si escribió una. Es del negocio: la liga del cliente no la lleva
  correction: boolean // se anotó mal y se corrigió: no entró ni salió dinero
  of: string | null // el abono original, en toda devolución y en toda corrección, aunque corrija a otra
  enteredAmount: number // cuánto entró de verdad, ya con sus correcciones
  reopened: boolean // lo que se regresó vuelve a deberse, en su cuenta o en otra
  refundable: number // lo que queda por regresar, con su propina
  // Lo que se le puede hacer ya cuenta el estado, la terminal y los permisos de quien la lee.
  refundWays: ComoSeRegresa[]
  correctable: boolean
  stillOwedAvailable: boolean // una devolución que nadie debe: se puede decir «Todavía lo debe»
  orderId: string
}
/** `SAME`: por la misma forma en que pagó. */
export type ComoSeRegresa = 'CASH' | 'BANK_TRANSFER' | 'SAME'
/** Sólo en aprobados: se entrega hoy (en la zona de la sucursal), o su día ya pasó y falta por terminar. */
export type CuandoDeEntrega = 'today' | 'late' | null
export interface RenglonDeLista {
  id: string
  folio: string
  status: EstadoDeEncargo
  customerName: string
  title: string
  pieces: number
  ready: number
  promisedOn: string | null
  promisedTime: string | null
  total: number
  changePending: boolean
  createdAt: string
  when: CuandoDeEntrega
  // Sólo en aprobados.
  remaining?: number
  dueOn?: string | null // qué día lo paga: sólo entregado y mientras falte
  depositMissing?: boolean
}
/** `owed`: «Por cobrar», los entregados que deben. */
export type VistaDeLista = 'active' | 'today' | 'tomorrow' | 'overdue' | 'owed' | 'quoted' | 'cancelled' | 'all'
export interface ListaVista {
  items: RenglonDeLista[]
  total: number
  page: number
  pageSize: number
  counts: { today: number; tomorrow: number; overdue: number; owed?: number }
  owedTotal?: number // sólo en «Por cobrar»: los pesos que deben todos los que encuentra, no sólo los de esta página
}
export interface TarjetaDelTablero {
  stageName: string | null // sólo en 'archived': de qué etapa viene
  workOrderId: string
  itemId: string | null
  folio: string
  customerName: string
  title: string
  pieces: number
  promisedOn: string | null
  promisedTime: string | null
  changePending: boolean
  when: CuandoDeEntrega // de ESA pieza: 'late' sólo si no está lista
  depositMissing?: boolean // sólo en aprobados
}
/** `key`: 'quoted' | stageId | 'archived' | 'ready'. */
export interface ColumnaDelTablero {
  key: string
  name: string | null
  total: number
  cards: TarjetaDelTablero[]
}

export interface EncargoPublico {
  business: { name: string; logo: string | null; contactPhone: string | null; timezone: string }
  folio: string
  status: EstadoDeEncargo
  itemNoun: string
  howToPay: string | null
  promisedOn: string | null
  promisedTime: string | null // la fecha de hoy; puede ser otra que la acordada
  ready?: boolean // todas sus piezas están listas y todavía no se entrega
  taxIncluded?: boolean
  demo?: boolean // sólo en un negocio de demostración
  // El dinero, sólo con una versión aprobada: antes, el anticipo se lee de `quote`.
  received?: number // también lo que ya había dado antes de que el negocio usara Avoqado
  receivedBefore?: number // cuánto de `received` es de entonces; sólo si lo hay
  returned?: number // lo que se le regresó y ya no debe; sólo si lo hay, o cancelado junto con `kept`
  forgiven?: number
  remaining?: number
  depositMissing?: number
  dueOn?: string | null
  payments?: { on: string; label: string; amount: number }[] // uno por abono, ya corregido y sin lo que se le regresó; sin propina
  kept?: number // sólo cancelado, y sólo si todo el dinero pasó por Avoqado
  agreed: {
    number: number
    total: number
    promisedOn: string | null
    promisedTime: string | null
    acceptedAt: string
    acceptedByName: string | null
  } | null
  quote: {
    // SIEMPRE la vigente (la última MANDADA): un borrador no existe para el cliente
    number: number
    approvable: boolean
    expired: boolean
    total: number
    depositAmount: number
    validUntil: string
    promisedOn: string | null
    promisedTime: string | null
    terms: string | null
    pieces: {
      title: string
      fields: { label: string; value: string }[]
      lines: { concept: string; quantity: number; unitPrice: number; amount: number }[]
      total: number
      photos: string[]
    }[]
  }
}
