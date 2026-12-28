/**
 * Pedir sin caja prendida (F12, spec §3.4): «Ya llegó». La caja convierte el pedido que la clienta guardó con la tienda cerrada en el
 * folio normal de pagar en caja de «Nadie»: mismo folio y token, 30 min para pagar, y la cuenta nace por el mismo escritor que la
 * tienda (`crearCuentaEnTx`, modo caja). Candados, en todas las vueltas: llave `guardado:<id>` → admisión → `FOR UPDATE` del guardado.
 *
 * El SERVIDOR es la única verdad del guardado: el primero que toma su candado decide, y lo que decide queda escrito. «Cóbralo como venta
 * nueva» (`PRODUCTO_NO_DISPONIBLE`, o `NO_SE_PUEDE_CONVERTIR` por plan, negocio inactivo o total de lista en $0) CIERRA el guardado bajo
 * su candado (`CANCELADO`, `cerradoAt` y el desenlace en `desenlaceDeCierre`, con su bitácora en la misma transacción): otra caja que
 * cotizó antes, o la misma que repite tras perder la respuesta, toma el candado después y oye ese mismo desenlace, nunca crea la cuenta.
 * Si al tomar el candado el guardado ya llegó, gana `YA_LLEGO`. Negocio y plan se revisan una sola vez, antes de la transacción: dentro
 * no se lee nada con el `prisma` global (esperaría otra conexión del pool con los candados tomados). Si el plan vence entre esa revisión
 * y el candado y esta petición lo toma primero, crea la cuenta: fue la primera en decidir. `CAMBIO_DE_TOTAL` y `FICHA_INACTIVA` dejan el
 * guardado vivo a propósito (la caja confirma el total nuevo); un vencido nadie lo marca.
 *
 * Shake al salir (hz:a5bfc2b4:D1): un pedido para la salida de una clase se cotiza a la hora de esa salida, no a la de ahora, con el horario
 * del día de lo que pidió, y su folio nace con el plazo de la clase de HOY. Con sus candados tomados la clase sólo se LEE: si ya no sale a
 * la hora con que se cotizó, o cambió si la barra alcanza, se suelta todo, se cotiza otra vez afuera y se repite (`CotizacionVieja`), tanto
 * para crear la cuenta como para cerrar el guardado. Sin clase en pie, o sin barra a esa hora, es de los de siempre: se prepara ahí mismo.
 *
 * El `ahora` y el `quitar` de `CAMBIO_DE_TOTAL` salen de una prueba revertida con el mismo escritor (`cambioDeTotal`). La ficha de la
 * clienta se revisa con candado después del canje, en el orden del escritor de hoy (`fichaSirve`); si ya no sirve, nunca se canjea nada
 * de ella (`FICHA_INACTIVA`).
 */
import { OnlineOrderPaymentMode, OnlineOrderStatus, OrderStatus, Prisma, type OnlineOrderGuardado } from '@prisma/client'
import AppError, { ConflictError, NotFoundError } from '@/errors/AppError'
import { assertOperationalVenue } from '@/middlewares/resolveOperationalVenueBySlug.middleware'
import { assertOrderingPlan } from '@/middlewares/requirePublicVenueFeatureStrict.middleware'
import { regresarPaqueteEnTx } from '@/services/credits/paqueteDelPedido'
import { esVentaCerrada } from '@/services/shared/orderBalance'
import { ORDER_LOCK_WAIT_BUDGET } from '@/services/shared/paymentShiftClaim'
import { phonesMatch } from '@/utils/phone'
import prisma from '@/utils/prismaClient'
import { withDeadlockRetry, type TxConReintento } from '@/utils/serializableRetry'
import { exigirPinDeOperacionEnTx, pinGastadoEnSuLlave, type AutorizacionAtada } from '@/services/mobile/permission-override.mobile.service'
import { BENEFIT_UNAVAILABLE, type BeneficioElegido, type EleccionDeBeneficios } from '../beneficios.service'
import { PREFIJO_CUENTA_DE_GUARDADO } from '../constants'
import { despertarPasesTrasCommit } from '../cortesiaDeFolio'
import { prepararCierreEnCero, trasCerrarFolioEnCero, type CierreEnCero } from '../folios.service'
import { crearCuentaEnTx, eleccionNormalizada, prepararPedido, toQuoteSnapshot } from '../order.service'
import { cubrir, loQueVio, type QuoteResult } from '../quote.service'
import { traePaquete } from '../paqueteDeLaTienda'
import { errorDePaquete } from '@/services/creditPacks/erroresDelPaquete'
import { enEspera } from '../salida/enEspera'
import { pagarFolioAntesDe, plazosDeSalida, type PlazosDeSalida, type SalidaALaVista } from '../salida/proyeccion'
import { esperasDeSalida } from '../salida/tocaPreparar'
import type { PedidoGuardadoRequest } from './guardado.service'
import { tomarGuardado } from './tomarGuardado'
import { guardadoVivo } from './vivo'

/** `EN_ESPERA` (hz:a5bfc2b4:D1): ya pagado, se prepara solo para la salida de su clase; `salida.sale` dice a qué hora. */
type EstadoFolio = 'POR_PAGAR' | 'POR_ENTREGAR' | 'ENTREGADO' | 'CANCELADO' | 'EN_ESPERA'

export interface YaLlegoResultado {
  outcome:
    | 'OK'
    | 'YA_LLEGO'
    | 'VENCIDO'
    | 'CANCELADO'
    | 'CAMBIO_DE_TOTAL'
    | 'PRODUCTO_NO_DISPONIBLE'
    | 'NO_SE_PUEDE_CONVERTIR'
    /** hz:be9ff982:D1: sólo de un pedido que ya se pagó con tarjeta (`yaLlegoPagado`). */
    | 'VENCIDO_PAGADO'
    | 'CONFIRMANDO_PAGO'
  orderId?: string
  folio?: string
  pagado?: boolean
  estadoFolio?: EstadoFolio
  /** Sólo con `EN_ESPERA`. */
  salida?: SalidaALaVista
  antes?: string
  ahora?: string
  quitar?: BeneficioElegido[]
  motivo?: 'FICHA_INACTIVA' | 'PLAN' | 'NEGOCIO_INACTIVO' | 'TOTAL_EN_CERO'
  productos?: string[]
  /** Permisos 4d-2: el reenvío del MISMO PIN tras una respuesta perdida; lo de esta respuesta ya lo había hecho ese PIN. */
  aplicadoAqui?: true
}

type ConPin = { venueId: string; autorizacion?: AutorizacionAtada }

/**
 * Permisos 4d-2 (hz:a3cf9914:D28): con el PIN de un gerente (`requerido`), se gasta en la transacción que escribe y devuelve lo que
 * se agrega a la bitácora. Sin PIN, nada.
 */
async function gastarPin(tx: TxConReintento, p: ConPin): Promise<{ autorizadoPor?: string }> {
  return p.autorizacion?.requerido ? { autorizadoPor: await exigirPinDeOperacionEnTx(tx, p.venueId, p.autorizacion) } : {}
}

/**
 * El MISMO PIN ya convirtió este guardado (respuesta perdida): el OK de la primera vez, con el estado de hoy del folio. Un cierre sin
 * convertir no necesita esto: repetirlo ya contesta el mismo desenlace escrito.
 */
async function siYaLoAplicoEstePin(p: ConPin, r: YaLlegoResultado): Promise<YaLlegoResultado> {
  if (r.outcome !== 'YA_LLEGO' || !p.autorizacion || !(await pinGastadoEnSuLlave(prisma, p.venueId, p.autorizacion))) return r
  const pagado = r.estadoFolio === 'POR_ENTREGAR' || r.estadoFolio === 'ENTREGADO' || r.estadoFolio === 'EN_ESPERA'
  return { ...r, outcome: 'OK', pagado, aplicadoAqui: true }
}

/**
 * Lo que «Ya llegó» deja escrito al cerrar un guardado sin convertirlo (`OnlineOrderGuardado.desenlaceDeCierre`): lo que oye quien
 * llegue después. Sólo `PRODUCTO_NO_DISPONIBLE` (con `productos` si hubo nombres) o `NO_SE_PUEDE_CONVERTIR` con `PLAN`,
 * `NEGOCIO_INACTIVO` o `TOTAL_EN_CERO`; se lee con `desenlaceDeCierreDe`, nunca tal cual.
 */
export type DesenlaceDeCierre = Pick<YaLlegoResultado, 'outcome' | 'motivo' | 'productos'>

/** R2 en caja: la cuenta saldría más cara que lo que se aceptó. Revierte el intento entero; nada queda escrito. */
class MasCaroQueLoAceptado extends Error {}

/** La ficha de la clienta ya no sirve (no existe, está dada de baja o ya no es de este teléfono). Revierte el intento entero. */
class FichaInactiva extends Error {}

/** Shake al salir: la salida ya no es la que se cotizó (`exigirMismaSalida`). Revierte la transacción; quien llama vuelve a cotizar. */
class CotizacionVieja extends ConflictError {
  constructor() {
    super('La clase cambió de hora. Inténtalo otra vez.', 'SALIDA_MOVIDA')
  }
}
/** Cuántas veces se cotiza si la clase sigue cambiando de hora; después, el 409. */
const COTIZACIONES = 3

type YaLlegoParams = {
  venueId: string
  guardadoId: string
  staffId: string | null
  totalAceptado?: string
  quitarBeneficios?: BeneficioElegido[]
  now?: Date
  autorizacion?: AutorizacionAtada
}

export async function yaLlego(p: YaLlegoParams): Promise<YaLlegoResultado> {
  for (let vuelta = 1; ; vuelta++) {
    try {
      return await siYaLoAplicoEstePin(p, await convertir(p))
    } catch (error) {
      if (!(error instanceof CotizacionVieja) || vuelta === COTIZACIONES) throw error
    }
  }
}

async function convertir(p: YaLlegoParams): Promise<YaLlegoResultado> {
  const { venueId, guardadoId } = p
  // LLEGO y los cerrados (CANCELADO con su desenlace, CANCELADO_POR_CLIENTA) son terminales: se contestan sin candados y ANTES de
  // revisar negocio y plan, para que un 503 del plan no tape un cierre ya escrito (Codex servidor-carrera r2). El vencido se decide
  // bajo el candado (depende del reloj).
  const leido = await prisma.onlineOrderGuardado.findFirst({ where: { id: guardadoId, venueId } })
  if (!leido) throw new NotFoundError('Pedido guardado no encontrado', 'GUARDADO_NOT_FOUND')
  const terminal = await desenlaceTerminal(leido, p.now)
  if (terminal) return terminal

  // Se cotiza con esta lectura; bajo candado la cuenta se arma con la fila tomada, cuya huella debe ser la de lo cotizado.
  const pedido = leido.request as unknown as PedidoGuardadoRequest
  const { items } = pedido
  // Paquete en el folio (hz:433063d4:D18): un pedido con paquete nunca se guarda (la tienda lo rechaza); si uno lo trajera, no se convierte.
  if (traePaquete(items)) throw errorDePaquete('PACK_NOT_FOR_LATER')

  // Fuera de candados, como la tienda: negocio operativo y plan (la ruta de la caja no los pide), la cotización en modo caja y el cierre
  // en $0. El modo caja no exige caja viva, horario, pedido mínimo ni horario del día de una categoría; la vigencia de un menú, sí. Lo que
  // la barra va a preparar para la salida sí respeta el horario del día, a esa hora.
  const cotizada = await salidaDeHoy(prisma, leido)
  let preparado: QuoteResult
  let cierreEnCero: { marcarCocina: boolean; minutes: number }
  try {
    await negocioYPlan(venueId)
    preparado = await prepararPedido(
      { venueId, items, now: cotizada?.salida ?? p.now ?? new Date(), customerId: leido.customerId },
      { modoCaja: true, ...(cotizada && !cotizada.sinBarra ? { conHorario: true } : {}) },
    )
    cierreEnCero = await prepararCierreEnCero(venueId)
  } catch (error) {
    const desenlace = await desenlaceDeLaPreparacion(venueId, error)
    if (desenlace) return cerrarSinConvertir(p, desenlace, cotizada)
    // Un error que no es desenlace (p. ej. 503 del plan): si mientras tanto otra caja lo cerró o lo convirtió, se contesta eso
    // (Codex servidor-carrera r3). Si releer también falla, sale el error original.
    const ahora = await prisma.onlineOrderGuardado
      .findFirst({ where: { id: guardadoId, venueId } })
      .then(g => (g ? desenlaceTerminal(g, p.now) : null))
      .catch(() => null)
    if (ahora) return ahora
    throw error
  }
  // El criterio de la tienda (`ZERO_TOTAL`): un carrito que por precio de lista vale $0 no se convierte; un $0 por canje sí (lo da el
  // escritor después, con el total estricto).
  if (preparado.total.isZero()) return cerrarSinConvertir(p, { outcome: 'NO_SE_PUEDE_CONVERTIR', motivo: 'TOTAL_EN_CERO' }, cotizada)
  // Créditos en el carrito (hz:a5bfc2b4:D1): lo que se gastó de su paquete al pedir sigue en $0, aunque hoy ya no le alcanzara (vencido,
  // agotado o con los créditos apagados). No se consultan saldos: ya está pagado.
  preparado = cubrir(preparado, loQueVio(items))

  const recibidos = p.quitarBeneficios ?? []
  const elegidos = elegidosEn(pedido.beneficios)
  // Primero con la ficha; si ya no sirve y no queda ningún beneficio elegido, otro intento real sin ella (con R2 igual).
  let conFicha = true
  let intento: { r: YaLlegoResultado; cerrado: CierreEnCero | null; despertar: string | null } | null = null
  while (!intento) {
    try {
      intento = await withDeadlockRetry(
        async tx => {
          const g = await tomarGuardado(tx, venueId, guardadoId)
          if (!g) throw new NotFoundError('Pedido guardado no encontrado', 'GUARDADO_NOT_FOUND')
          const ahora = p.now ?? new Date()
          // Si otra caja ya lo cerró con «cóbralo como venta nueva», aquí se contesta lo mismo y no nace la cuenta.
          const sinVida = await desenlaceSinVida(tx, g, ahora)
          if (sinVida) return { r: sinVida, cerrado: null, despertar: null }
          const hoy = await exigirMismaSalida(tx, g, cotizada, ahora)
          const tope = new Prisma.Decimal(p.totalAceptado ?? g.total)
          const created = await crearCuentaEnTx(
            tx,
            cuentaDelGuardado(g, {
              huella: leido.requestHash,
              preparado,
              quitar: recibidos,
              conFicha,
              ahora,
              hoy,
              validarTotal: total => {
                // R2, también sin ficha (Codex r12): nunca más cara que lo aceptado; si queda más barata, nace con el total menor.
                if (total.gt(tope)) throw new MasCaroQueLoAceptado()
              },
            }),
            { cierreEnCero, reloj: () => p.now ?? new Date() },
          )
          // La ficha, después del canje (donde se toca el saldo), nunca al principio: el orden del escritor de hoy (Codex r13 R13-01).
          if (conFicha && g.customerId && !(await fichaSirve(tx, g))) throw new FichaInactiva()
          const pin = await gastarPin(tx, p)
          await tx.onlineOrderGuardado.update({
            where: { id: g.id },
            data: { status: 'LLEGO', llegoAt: ahora, orderId: created.orderId },
          })
          await tx.activityLog.create({
            data: {
              action: 'ONLINE_ORDER_ARRIVED',
              entity: 'OnlineOrderGuardado',
              entityId: g.id,
              staffId: p.staffId,
              venueId,
              data: { folio: g.folio, orderId: created.orderId, total: created.total.toFixed(2), ...pin },
            },
          })
          const { cerrado } = created
          const pagado = cerrado?.cerrado === true
          // Shake al salir: nació en $0 y su salida todavía no toca. Se contesta lo mismo que a quien lo toque después: con «OK» y pagado,
          // las cajas dicen «no hay nada por cobrar» y no leen a qué hora sale.
          const espera = pagado && cerrado.cas.r === 'OK' && cerrado.cas.onlineStatus === OnlineOrderStatus.AWAITING_ARRIVAL
          const r: YaLlegoResultado = espera
            ? await yaLlegoCon(tx, { ...g, orderId: created.orderId }, ahora)
            : {
                outcome: 'OK',
                orderId: created.orderId,
                folio: g.folio,
                pagado,
                estadoFolio: pagado ? 'POR_ENTREGAR' : 'POR_PAGAR',
              }
          return { r, cerrado, despertar: created.premio ? g.customerId : null }
        },
        { etiqueta: 'yaLlego', ...ORDER_LOCK_WAIT_BUDGET },
      )
    } catch (error) {
      if (error instanceof FichaInactiva) {
        // Perder un beneficio siempre pide confirmar, aunque el precio baje (spec §3.4; Codex r11 R11-02).
        if (elegidos.some(b => !recibidos.includes(b))) {
          return cambioDeTotal(p, leido.requestHash, preparado, recibidos, { elegidos, conFicha: false })
        }
        conFicha = false
        continue
      }
      const falto = beneficioQueFalto(error)
      if (!(error instanceof MasCaroQueLoAceptado) && !falto) throw error
      // El intento se revirtió entero: la prueba dice cuánto sería ahora y qué ya no se puede canjear (más lo que la caja ya quitó).
      return cambioDeTotal(p, leido.requestHash, preparado, falto ? [...recibidos, falto] : recibidos, { elegidos, conFicha })
    }
  }

  // Después del commit, lo mismo que tras crear un folio de «Nadie» (sin ORDER_CREATED): si nació en $0, su cierre; si canjeó el
  // premio, Wallet.
  const { r, cerrado, despertar } = intento
  if (cerrado && r.orderId) trasCerrarFolioEnCero({ venueId, orderId: r.orderId, staffId: p.staffId, ...cierreEnCero }, cerrado)
  if (despertar) despertarPasesTrasCommit(venueId, [despertar])
  return r
}

/** La clase de HOY de un pedido de salida; `undefined` si no lo es (sin leer nada) o si ya no sigue en pie. */
const salidaDeHoy = async (
  db: Prisma.TransactionClient,
  g: OnlineOrderGuardado,
  llegoAt: Date | null = null,
): Promise<PlazosDeSalida | undefined> => (await plazosDeSalida(db, [{ ...g, llegoAt }])).get(g.id)

/** Con los candados tomados: su clase de hoy, que debe salir a la hora con que se cotizó y con la barra igual (de ella depende el horario). */
async function exigirMismaSalida(
  tx: Prisma.TransactionClient,
  g: OnlineOrderGuardado,
  cotizada: PlazosDeSalida | undefined,
  ahora: Date,
): Promise<PlazosDeSalida | undefined> {
  const hoy = await salidaDeHoy(tx, g, ahora)
  if (hoy?.salida.getTime() !== cotizada?.salida.getTime() || hoy?.sinBarra !== cotizada?.sinBarra) throw new CotizacionVieja()
  return hoy
}

/**
 * La cuenta del guardado, armada con la fila tomada bajo candado: la misma en el intento real y en cada vuelta de la prueba. Lo
 * cotizado salió de la lectura sin candado. Una huella distinta es una invariante rota, no un desenlace: hoy ningún escritor la cambia
 * (el guardado sólo cambia de estado), así que sale como `Error` simple (500, sin código público) y no nace nada.
 */
function cuentaDelGuardado(
  g: OnlineOrderGuardado,
  o: {
    huella: string
    preparado: QuoteResult
    quitar: BeneficioElegido[]
    /** Sin ficha: la cuenta nace sin clienta y sin ningún beneficio (`FICHA_INACTIVA`). */
    conFicha: boolean
    ahora: Date
    /** Shake al salir: su clase de hoy, leída con esta llegada. La prueba revertida no la trae: su plazo no queda escrito. */
    hoy?: PlazosDeSalida
    validarTotal: (total: Prisma.Decimal) => void
  },
): Parameters<typeof crearCuentaEnTx>[1] {
  if (g.requestHash !== o.huella) {
    throw new Error('invariante: requestHash del guardado cambió bajo candado')
  }
  const request = g.request as unknown as PedidoGuardadoRequest
  const customerId = o.conFicha ? g.customerId : null
  return {
    venueId: g.venueId,
    externalId: PREFIJO_CUENTA_DE_GUARDADO + g.id,
    orderNumber: g.folio,
    quote: toQuoteSnapshot(o.preparado),
    customer: { name: request.customer.name, phone: g.verifiedPhone, email: request.customer.email },
    customerId,
    note: request.note,
    paymentMode: OnlineOrderPaymentMode.PAY_AT_PICKUP,
    trackingToken: g.trackingToken,
    requestHash: g.requestHash,
    // El folio normal: 30 min desde que llegó, sin el cierre de la franja (la caja no pide horario). El de salida, si a esa hora hay barra,
    // también 30 min después de salir, si eso es más tarde.
    acceptDeadlineAt: pagarFolioAntesDe(o.hoy, o.ahora),
    ...(g.salidaDeReservaId ? { salidaDeReservaId: g.salidaDeReservaId } : {}),
    whatsappConsent: request.whatsappConsent,
    requiresAcceptance: false,
    channel: request.channel,
    beneficios: customerId ? { customerId, eleccion: sinLosQuitados(request.beneficios, o.quitar), cuponYaPuesto: g.createdAt } : null,
    paquete: 'YA_GASTADO',
    ahora: o.ahora,
    validarTotal: o.validarTotal,
  }
}

/** El desenlace de la prueba viaja como error para que su transacción se deshaga entera; no es una traba: sale al primer intento. */
class PruebaRevertida extends Error {
  constructor(readonly desenlace: YaLlegoResultado) {
    super('prueba de «Ya llegó»: se deshace a propósito')
  }
}

/**
 * `CAMBIO_DE_TOTAL` con el total exacto del mismo motor (spec §3.4; Codex r9–r12). Cada vuelta es su propia transacción con los
 * candados de «Ya llegó»: relee el guardado (si ya no espera, gana lo que le pasó), crea la cuenta SIN R2 y sin cierre en $0 —el
 * escritor devuelve el mismo total estricto que valida— y se deshace siempre. Si al canjear falta otro beneficio, se quita y se da otra
 * vuelta; cada vuelta quita uno nuevo, así que son a lo más cuatro (tres exclusiones y la que mide). `quitar` = lo que la caja ya había
 * confirmado quitar más lo que acaba de faltar; nunca vuelve a meter uno quitado.
 * 4c2: cada vuelta con ficha la revisa con candado después del canje. Si ya no sirve, la vuelta siguiente mide sin ficha (sin clienta ni
 * beneficios): `motivo: 'FICHA_INACTIVA'` y `quitar` = lo quitado más todo lo que eligió. Con eso son a lo más cinco vueltas.
 */
async function cambioDeTotal(
  p: { venueId: string; guardadoId: string; totalAceptado?: string; now?: Date },
  huella: string,
  preparado: QuoteResult,
  quitados: BeneficioElegido[],
  o: { elegidos: BeneficioElegido[]; conFicha: boolean },
): Promise<YaLlegoResultado> {
  let conFicha = o.conFicha
  let quitar = conFicha ? quitados : [...new Set([...quitados, ...o.elegidos])]
  for (;;) {
    try {
      return await withDeadlockRetry(
        async tx => {
          const g = await tomarGuardado(tx, p.venueId, p.guardadoId)
          if (!g) throw new NotFoundError('Pedido guardado no encontrado', 'GUARDADO_NOT_FOUND')
          const ahora = p.now ?? new Date()
          const sinVida = await desenlaceSinVida(tx, g, ahora)
          if (sinVida) return sinVida
          const medida = await crearCuentaEnTx(
            tx,
            cuentaDelGuardado(g, { huella, preparado, quitar, conFicha, ahora, validarTotal: () => undefined }),
            { cierreEnCero: null, reloj: () => ahora },
          )
          // La ficha, como en el intento real: después del canje, con candado.
          if (conFicha && g.customerId && !(await fichaSirve(tx, g))) throw new FichaInactiva()
          throw new PruebaRevertida({
            outcome: 'CAMBIO_DE_TOTAL',
            folio: g.folio,
            antes: new Prisma.Decimal(p.totalAceptado ?? g.total).toFixed(2),
            ahora: medida.total.toFixed(2),
            quitar: ORDEN_DE_QUITAR.filter(b => quitar.includes(b)),
            ...(conFicha ? {} : { motivo: 'FICHA_INACTIVA' as const }),
          })
        },
        { etiqueta: 'cambioDeTotal', ...ORDER_LOCK_WAIT_BUDGET },
      )
    } catch (error) {
      if (error instanceof PruebaRevertida) return error.desenlace
      if (error instanceof FichaInactiva) {
        conFicha = false
        quitar = [...new Set([...quitar, ...o.elegidos])]
        continue
      }
      const falto = beneficioQueFalto(error)
      if (!falto || quitar.includes(falto)) throw error
      quitar = [...quitar, falto]
    }
  }
}

/** El orden fijo en que la caja enseña lo que se quita. */
const ORDEN_DE_QUITAR: readonly BeneficioElegido[] = ['CUPON', 'PREMIO', 'PUNTOS']

/** Los beneficios que eligió la clienta al guardar, en el orden fijo. */
const elegidosEn = (e: EleccionDeBeneficios | null): BeneficioElegido[] => {
  const n = eleccionNormalizada(e)
  return ORDEN_DE_QUITAR.filter(b => (b === 'CUPON' ? n?.cupon : b === 'PREMIO' ? n?.premioId : n?.puntos))
}

/**
 * La ficha bajo candado (`FOR SHARE`, como `revalidarSesionEnTx`), con el criterio de la sesión: existe en esta sucursal, sigue activa y
 * es de este teléfono. La versión de la sesión no aplica: el guardado no la guarda. Va después del canje, nunca al principio.
 */
async function fichaSirve(tx: TxConReintento, g: OnlineOrderGuardado): Promise<boolean> {
  const [ficha] = await tx.$queryRaw<Array<{ active: boolean; phone: string | null }>>`
    SELECT "active", "phone" FROM "Customer"
    WHERE "id" = ${g.customerId} AND "venueId" = ${g.venueId}
    FOR SHARE`
  return !!ficha && ficha.active && phonesMatch(g.verifiedPhone, ficha.phone)
}

/** El beneficio elegido que el canje estricto ya no pudo canjear (`BENEFIT_UNAVAILABLE` siempre trae `cual`); `null` si es otro error. */
const beneficioQueFalto = (error: unknown): BeneficioElegido | null =>
  error instanceof AppError && error.code === BENEFIT_UNAVAILABLE
    ? ((error.details as { cual?: BeneficioElegido } | undefined)?.cual ?? null)
    : null

/**
 * «Cóbralo como venta nueva»: el primero que toma el candado decide y lo que decide queda escrito. Bajo los candados de siempre
 * (`tomarGuardado`), si el guardado ya no espera gana lo que le pasó (`YA_LLEGO`, el desenlace de otro cierre, `CANCELADO`, `VENCIDO`) y
 * no se escribe nada; si sigue vivo se cierra con este desenlace (`CANCELADO`, `cerradoAt`, `desenlaceDeCierre`), su bitácora y el crédito
 * de su paquete, en la misma transacción. Nada aquí lee con el `prisma` global: los nombres de los productos ya vienen leídos.
 */
async function cerrarSinConvertir(
  p: { venueId: string; guardadoId: string; staffId: string | null; now?: Date; autorizacion?: AutorizacionAtada },
  desenlace: DesenlaceDeCierre,
  cotizada: PlazosDeSalida | undefined,
): Promise<YaLlegoResultado> {
  const escrito = desenlaceLimpio(desenlace)
  return withDeadlockRetry(
    async tx => {
      const g = await tomarGuardado(tx, p.venueId, p.guardadoId)
      if (!g) throw new NotFoundError('Pedido guardado no encontrado', 'GUARDADO_NOT_FOUND')
      const ahora = p.now ?? new Date()
      const sinVida = await desenlaceSinVida(tx, g, ahora)
      if (sinVida) return sinVida
      await exigirMismaSalida(tx, g, cotizada, ahora)
      const pin = await gastarPin(tx, p)
      await tx.onlineOrderGuardado.update({
        where: { id: g.id },
        data: { status: 'CANCELADO', cerradoAt: ahora, desenlaceDeCierre: escrito },
      })
      await tx.activityLog.create({
        data: {
          action: 'ONLINE_ORDER_CLOSED_NOT_CONVERTIBLE',
          entity: 'OnlineOrderGuardado',
          entityId: g.id,
          staffId: p.staffId,
          venueId: p.venueId,
          data: { folio: g.folio, ...escrito, ...pin },
        },
      })
      await regresarPaqueteEnTx(tx, { venueId: g.venueId, guardadoId: g.id, folio: g.folio })
      return { ...escrito, folio: g.folio }
    },
    { etiqueta: 'cerrarSinConvertir', ...ORDER_LOCK_WAIT_BUDGET },
  )
}

/** El desenlace como se escribe y se contesta: sin llaves vacías (un `productos` ausente no se guarda como `null`). */
const desenlaceLimpio = (d: DesenlaceDeCierre): DesenlaceDeCierre => ({
  outcome: d.outcome,
  ...(d.motivo ? { motivo: d.motivo } : {}),
  ...(d.productos?.length ? { productos: d.productos } : {}),
})

const MOTIVOS_DE_CIERRE = ['PLAN', 'NEGOCIO_INACTIVO', 'TOTAL_EN_CERO'] as const
const esMotivoDeCierre = (m: unknown): m is (typeof MOTIVOS_DE_CIERRE)[number] => MOTIVOS_DE_CIERRE.some(x => x === m)
const sonNombres = (v: unknown): v is string[] => Array.isArray(v) && v.length > 0 && v.every(n => typeof n === 'string' && n.length > 0)

/**
 * El desenlace escrito de un guardado cerrado sin convertir, validado: sólo las formas que escribe `cerrarSinConvertir`. Cualquier otra
 * cosa (nulo, otra forma, otro `outcome`, un motivo que no es de cierre, `productos` vacío o que no son textos) da `null`, y el guardado
 * se contesta como un cancelado de hoy. Las llaves de más no salen.
 */
function desenlaceDeCierreDe(valor: Prisma.JsonValue | null | undefined): DesenlaceDeCierre | null {
  if (!valor || typeof valor !== 'object' || Array.isArray(valor)) return null
  const { outcome, motivo, productos } = valor
  if (outcome === 'NO_SE_PUEDE_CONVERTIR') return productos === undefined && esMotivoDeCierre(motivo) ? { outcome, motivo } : null
  if (outcome !== 'PRODUCTO_NO_DISPONIBLE' || motivo !== undefined) return null
  if (productos === undefined) return { outcome }
  return sonNombres(productos) ? { outcome, productos } : null
}

/**
 * El guardado que ya no espera «Ya llegó»: convertido, cerrado sin convertir (el mismo desenlace que se contestó al cerrarlo), cancelado
 * o vencido. `null` si sigue vivo.
 */
/** LLEGO y los cerrados son terminales: su desenlace se contesta sin candado. El vencido no (depende del reloj, va bajo candado). */
async function desenlaceTerminal(g: OnlineOrderGuardado, now?: Date): Promise<YaLlegoResultado | null> {
  if (g.status !== 'LLEGO' && g.status !== 'CANCELADO' && g.status !== 'CANCELADO_POR_CLIENTA') return null
  return desenlaceSinVida(prisma, g, now ?? new Date())
}

async function desenlaceSinVida(db: Prisma.TransactionClient, g: OnlineOrderGuardado, ahora: Date): Promise<YaLlegoResultado | null> {
  if (g.status === 'LLEGO') return yaLlegoCon(db, g, ahora)
  if (g.status === 'CANCELADO') {
    const escrito = desenlaceDeCierreDe(g.desenlaceDeCierre)
    return escrito ? { ...escrito, folio: g.folio } : { outcome: 'CANCELADO', folio: g.folio }
  }
  if (g.status === 'CANCELADO_POR_CLIENTA') return { outcome: 'CANCELADO', folio: g.folio }
  return guardadoVivo(g, ahora) ? null : { outcome: 'VENCIDO', folio: g.folio }
}

const yaLlegoCon = async (db: Prisma.TransactionClient, g: OnlineOrderGuardado, ahora: Date): Promise<YaLlegoResultado> => ({
  outcome: 'YA_LLEGO',
  orderId: g.orderId ?? undefined,
  folio: g.folio,
  ...(await estadoDelFolio(db, g.venueId, g.orderId, ahora)),
})

const PEDIDO_CANCELADO = new Set<OnlineOrderStatus>([
  OnlineOrderStatus.REJECTED,
  OnlineOrderStatus.EXPIRED,
  OnlineOrderStatus.CANCELLED_BY_CUSTOMER,
  OnlineOrderStatus.CANCELLED_BY_STAFF,
])

/**
 * Dónde está hoy la cuenta que abrió «Ya llegó» (Codex r9 R9-05, r10 R10-02): el saldo y el estado reales. «Entregado» lo dice el
 * pedido en línea, no la cuenta: el cobro y el cierre en $0 también dejan la cuenta COMPLETED. Uno de salida (hz:a5bfc2b4:D1) ya pagado
 * dice además si espera su hora, y devuelto completo ya no hay nada que entregar.
 */
export async function estadoDelFolio(
  db: Prisma.TransactionClient,
  venueId: string,
  orderId: string | null,
  ahora: Date,
): Promise<Pick<YaLlegoResultado, 'estadoFolio' | 'pagado' | 'salida'>> {
  const cuenta = orderId
    ? await db.order.findFirst({
        where: { id: orderId, venueId },
        select: {
          status: true,
          paymentStatus: true,
          onlineOrder: { select: { id: true, status: true, salidaDeReservaId: true, arrivedAt: true } },
        },
      })
    : null
  const pedido = cuenta?.onlineOrder
  if (
    !cuenta ||
    cuenta.status === OrderStatus.CANCELLED ||
    cuenta.status === OrderStatus.DELETED ||
    (pedido && PEDIDO_CANCELADO.has(pedido.status))
  )
    return { estadoFolio: 'CANCELADO' }
  if (pedido?.status === OnlineOrderStatus.COMPLETED) return { estadoFolio: 'ENTREGADO' }
  if (orderId && pedido?.salidaDeReservaId) {
    const espera = (await esperasDeSalida(db, [{ ...pedido, venueId, orderId }])).get(pedido.id)
    if (espera?.devuelta) return { estadoFolio: 'ENTREGADO' }
    const { salida } = enEspera({ ...pedido, paymentStatus: cuenta.paymentStatus }, espera, ahora)
    if (salida) return { estadoFolio: 'EN_ESPERA', pagado: true, salida }
  }
  return pedido?.status === OnlineOrderStatus.ACCEPTED || pedido?.status === OnlineOrderStatus.READY || esVentaCerrada(cuenta.paymentStatus)
    ? { estadoFolio: 'POR_ENTREGAR' }
    : { estadoFolio: 'POR_PAGAR' }
}

/** Negocio operativo y plan de pedidos en línea: una sola vez, afuera de los candados (con el `prisma` global). */
async function negocioYPlan(venueId: string): Promise<void> {
  await assertOperationalVenue(venueId)
  await assertOrderingPlan(venueId)
}

/**
 * Los rechazos de la preparación que son «cóbralo como venta nueva»; cualquier otro (503 del plan, la base) sale tal cual. Corre afuera
 * de los candados: los nombres de los productos se leen aquí, nunca dentro de la transacción del cierre.
 */
async function desenlaceDeLaPreparacion(venueId: string, error: unknown): Promise<DesenlaceDeCierre | null> {
  if (!(error instanceof AppError)) return null
  if (error.code === 'VENUE_NOT_FOUND') return { outcome: 'NO_SE_PUEDE_CONVERTIR', motivo: 'NEGOCIO_INACTIVO' }
  if (error.code === 'PLAN_REQUIRED') return { outcome: 'NO_SE_PUEDE_CONVERTIR', motivo: 'PLAN' }
  if (error.code !== 'CART_INVALID') return null
  // Producto o extra retirado, o menú vencido por fecha: los nombres, en el orden del pedido (los avisos no los traen).
  const issues = (error.details as { issues?: Array<{ productId?: string }> } | undefined)?.issues ?? []
  const ids = [...new Set(issues.flatMap(i => (i.productId ? [i.productId] : [])))]
  // Si leer los nombres falla, se cierra sin nombres: el nombre es adorno y no debe tapar el desenlace (Codex servidor-carrera r4).
  const filas = ids.length
    ? await prisma.product
        .findMany({ where: { id: { in: ids }, venueId }, select: { id: true, name: true }, take: ids.length })
        .catch(() => [])
    : []
  const nombre = new Map(filas.map(f => [f.id, f.name]))
  const productos = ids.flatMap(id => nombre.get(id) ?? [])
  // Sin ningún nombre (el producto ya no existe, o los avisos no traen productos) se omite: nunca una lista vacía.
  return productos.length ? { outcome: 'PRODUCTO_NO_DISPONIBLE', productos } : { outcome: 'PRODUCTO_NO_DISPONIBLE' }
}

/** Los beneficios que eligió menos los que la caja confirmó quitar. */
const sinLosQuitados = (e: EleccionDeBeneficios | null, quitar: BeneficioElegido[] = []) =>
  eleccionNormalizada(
    e && {
      premioId: quitar.includes('PREMIO') ? undefined : e.premioId,
      puntos: quitar.includes('PUNTOS') ? undefined : e.puntos,
      cupon: quitar.includes('CUPON') ? undefined : e.cupon,
    },
  )
