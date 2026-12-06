import { DiscountType } from '@prisma/client'
import { NextFunction, Request, Response } from 'express'
import { ForbiddenError, RegaloSinPermisoError } from '../errors/AppError'
import { DESCUENTO_DEL_CLIENTE_SIN_AUTORIZACION, textoDelDescuentoSinPermiso } from '../services/shared/descuentoDelCliente.service'
import prisma from '../utils/prismaClient'
import {
  gerenteDelPinPuede,
  leerAutorizacionDelDescuentoDeCuenta,
  type PinDelDescuentoDeCuenta,
} from '../services/mobile/permission-override.mobile.service'
import { llaveDeLaCuentaConSaldo } from '../services/mobile/llaveDeLaCuentaConSaldo'
import { checkPermission } from './checkPermission.middleware'
import { tienePermisoEnVenue } from './permissionFlag.middleware'

/** D5: en línea el servidor valida el cupón y calcula el monto. En una venta de la cola se ignora: ahí `discount` sí es libre. */
const traeCuponEnLinea = (body: any): boolean =>
  typeof body?.couponCode === 'string' && body.couponCode.trim() !== '' && body.isOfflineReplay !== true

/** Con id de catálogo o cupón, `discount` sólo repite ese importe; sin ellos, el servicio aplica el número positivo como rebaja manual. */
export const traeDescuentoManual = (body: any): boolean =>
  !body?.orderDiscountId && !traeCuponEnLinea(body) && typeof body?.discount === 'number' && body.discount > 0

/** Canjear un cupón en la venta pide lo mismo que validarlo en el POS. Sólo si lo trae: una venta sin cupón no paga nada extra. */
export const checkCuponPermissionIfPresent = (req: Request, res: Response, next: NextFunction) =>
  traeCuponEnLinea(req.body) ? checkPermission('coupons:redeem')(req, res, next) : next()

export const checkDescuentoManualPermissionIfPresent = (req: Request, res: Response, next: NextFunction) =>
  traeDescuentoManual(req.body) ? checkPermission('discounts:apply')(req, res, next) : next()

/** Descuento del cliente (fase 2): el descuento manual de la venta trae la etiqueta `descuentoDelCliente`. */
export const traeDescuentoDelCliente = (body: any): boolean => traeDescuentoManual(body) && body?.descuentoDelCliente != null

/** El PIN de gerente que viaja en el CUERPO (`autorizacionDelDescuento`), nunca en `X-Permission-Override`. Genérico (D4 lo reusa). */
const traeAutorizacionDelDescuento = (body: any): boolean =>
  typeof body?.autorizacionDelDescuento === 'string' && body.autorizacionDelDescuento.trim() !== ''

const descuentosConPermisoPropio = new WeakMap<Request, { venueId: string; userId: string }>()

/** Sólo acredita `discounts:apply` PROPIO comprobado por `checkDescuentoDelCliente`, en este request, negocio y sesión. */
export function tieneDescuentoConPermisoPropio(req: Request): boolean {
  const marca = descuentosConPermisoPropio.get(req)
  return !!marca && marca.venueId === req.params.venueId && marca.userId === req.authContext?.userId
}

/**
 * Descuento del cliente (fase 2, spec B6): lo acota la AUTORIZACIÓN, nunca una tarifa. El permiso propio manda: con
 * `discounts:apply` (la misma evaluación de `checkPermission`, sin responder) se marca el request y el token ni se lee. Sin él y con
 * `autorizacionDelDescuento`, pasa al servicio, que exige el PIN atado a este cliente, a este descuento y a un tope que alcance el
 * monto. Sin los dos, 403 aquí. No consume `X-Permission-Override`: ese PIN no autoriza el descuento del cliente. Si la base falla,
 * error (nunca «tiene permiso»). Se decide dentro del `try` y `next` se llama UNA vez, fuera: un error de lo que sigue no vuelve a
 * correr la cadena.
 */
export const checkDescuentoDelCliente = async (req: Request, _res: Response, next: NextFunction) => {
  let rechazo: unknown
  try {
    descuentosConPermisoPropio.delete(req)
    const venueId = req.params.venueId
    const userId = req.authContext?.userId
    if (venueId && userId && (await tienePermisoEnVenue(req, 'discounts:apply'))) {
      descuentosConPermisoPropio.set(req, { venueId, userId })
    } else if (!traeAutorizacionDelDescuento(req.body)) {
      const nombre = await nombreDelCliente(venueId, req.body)
      rechazo = new ForbiddenError(textoDelDescuentoSinPermiso(nombre), DESCUENTO_DEL_CLIENTE_SIN_AUTORIZACION)
    }
  } catch (error) {
    rechazo = error ?? new Error('No se pudo revisar el permiso del descuento del cliente')
  }
  return rechazo ? next(rechazo) : next()
}

// ─── D6 (hz:1d10e3f9:D6): el descuento de CUENTA (libre o del catálogo) sin «Aplicar descuentos» ─────────────────────────

/**
 * Lo que el guardia de ESTE request supo del descuento de cuenta: el PIN del cuerpo (lo reclama la venta en su transacción), el
 * gerente del PIN por encabezado o de una mesa, o que entró de la cola sin permiso.
 */
export type DescuentoDeCuentaDelRequest = { pin?: PinDelDescuentoDeCuenta; autorizadoPor?: string; sinPermisoEnLaCola?: true }
const descuentosDeCuenta = new WeakMap<Request, DescuentoDeCuentaDelRequest & { venueId: string; userId: string }>()

/** D6: lo que `checkDescuentoDeCuenta` (o `checkDescuentoDeMesa`) acreditó en ESTE request, negocio y sesión. `undefined` si nada. */
export function descuentoDeCuentaDelRequest(req: Request): DescuentoDeCuentaDelRequest | undefined {
  const marca = descuentosDeCuenta.get(req)
  if (!marca || marca.venueId !== req.params.venueId || marca.userId !== req.authContext?.userId) return undefined
  const { venueId: _v, userId: _u, ...lo } = marca
  return lo
}

const idDeCatalogo = (id: unknown): id is string => typeof id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(id)

/**
 * El id del catálogo del descuento de cuenta: la etiqueta que ANDROID manda con el importe, o el id que manda la cola de la TPV.
 * Codex r4 #2: si trae los DOS y son distintos, `undefined`: el escritor aplica el del id y un PIN de la etiqueta no lo cubre.
 */
const catalogoDeLaCuenta = (body: any): string | null | undefined => {
  const ids = new Set([body?.descuentoDeCatalogoId, body?.orderDiscountId].filter(idDeCatalogo))
  if (ids.size > 1) return undefined
  return ids.size === 1 ? [...ids][0] : null
}

/** D6 (Codex r1 #2): el descuento de cuenta del catálogo por id (`orderDiscountId`, sin cupón): también es un descuento que se juzga. */
export const traeDescuentoDeCatalogoDeCuenta = (body: any): boolean =>
  typeof body?.orderDiscountId === 'string' && body.orderDiscountId.length > 0 && !traeCuponEnLinea(body)

/** Una venta NUEVA de la cola sin red (`isOfflineReplay`, sin `:orderId`): lo cobrado ya ocurrió (D4 r5, D2). */
export const esVentaNuevaDeLaCola = (req: Request): boolean => req.body?.isOfflineReplay === true && !req.params.orderId

/**
 * Codex r3 #3: la venta ya existe con su llave (reintento tras una respuesta perdida): el servicio la devuelve sin escribir nada.
 * Codex r4 #1: la llave es la que deduplica ESA ruta: en el cobro con saldo, la de su `idempotencyKey`; en `/orders`, el `externalId`.
 */
async function ventaYaExiste(req: Request, venueId: string, body: any): Promise<boolean> {
  const texto = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null)
  const cobro = texto(body?.idempotencyKey)
  const llave = /\/gift-cards\/pay-new-order\/?$/.test(req.path) ? (cobro ? llaveDeLaCuentaConSaldo(cobro) : null) : texto(body?.externalId)
  if (!llave) return false
  return (await prisma.order.findUnique({ where: { venueId_externalId: { venueId, externalId: llave } }, select: { id: true } })) !== null
}

/**
 * Otro candado ya juzgó ESTE descuento de cuenta: la cortesía del catálogo por id (`orders:comp`, `checkCortesiaPermissionIfPresent`)
 * o el que pide aprobación cuando la aprobación de D4 ya pasó (`tpv-orders:discount` incluye `discounts:apply`). Sólo el de la
 * cuenta: una aprobación ganada por OTRO descuento de la venta no lo cubre (Codex r2 #7).
 */
async function lojuzgoOtroCandado(req: Request, venueId: string, body: any): Promise<boolean> {
  const id = catalogoDeLaCuenta(body)
  if (!id) return false // sin catálogo, o dos distintos (Codex r4 #2)
  const d = await prisma.discount.findFirst({ where: { id, venueId }, select: { type: true, requiresApproval: true } })
  if (!d) return false
  if (d.type === DiscountType.COMP) return id === body.orderDiscountId && !traeDescuentoManual(body)
  return d.requiresApproval && aprobacionDelDescuento(req) !== undefined
}

/**
 * D6 (hz:1d10e3f9:D6, «como Square», founder 4-dic «a»): un descuento de cuenta (libre o del catálogo) o una promoción lo pone
 * quien tiene `discounts:apply` o un gerente con su PIN, que el POS pidió al TOCAR el descuento. En orden:
 * 1. el permiso propio;
 * 2. la venta ya existe con su llave (reintento), u otro candado ya juzgó ESTE descuento (cortesía, aprobación de D4);
 * 3. el PIN del CUERPO (`autorizacionDelDescuento`) de ESE descuento (`descuento-cuenta:<id del catálogo | manual>`): aquí sólo se
 *    LEE; la venta lo reclama en su transacción, así que sirve a una sola venta y su reintento lo vuelve a leer;
 * 4. una venta NUEVA de la cola nunca se rechaza por esto (ya se cobró): entra marcada y el servicio deja el rastro;
 * 5. si no, `discounts:apply` por encabezado (`X-Permission-Override`, apps viejas; su gerente también queda) o 403 `overridable`.
 * Si la base falla: error (reintentable), nunca «tiene permiso» ni 403.
 */
export const checkDescuentoDeCuenta = async (req: Request, res: Response, next: NextFunction) => {
  descuentosDeCuenta.delete(req)
  const venueId = req.params.venueId
  const userId = req.authContext?.userId
  const body = req.body ?? {}
  let pasa = false
  try {
    if (venueId && userId) {
      if (
        (await tienePermisoEnVenue(req, 'discounts:apply')) ||
        (await ventaYaExiste(req, venueId, body)) ||
        (await lojuzgoOtroCandado(req, venueId, body))
      ) {
        pasa = true
      } else {
        const catalogo = catalogoDeLaCuenta(body)
        const pin =
          catalogo === undefined
            ? null
            : await leerAutorizacionDelDescuentoDeCuenta(venueId, body.autorizacionDelDescuento, catalogo ?? 'manual')
        if (pin) descuentosDeCuenta.set(req, { venueId, userId, pin })
        else if (esVentaNuevaDeLaCola(req)) descuentosDeCuenta.set(req, { venueId, userId, sinPermisoEnLaCola: true })
        pasa = pin !== null || esVentaNuevaDeLaCola(req)
      }
    }
  } catch (error) {
    return next(error)
  }
  if (pasa) return next()
  return exigirConPin(req, res, next, 'discounts:apply', porPin => {
    if (porPin && venueId && userId) descuentosDeCuenta.set(req, { venueId, userId, autorizadoPor: porPin })
  })
}

/**
 * D6: el descuento del catálogo de una MESA (`POST /mobile/.../orders/:orderId/discounts`) pide `discounts:apply`, como su cola sin
 * red (`APPLY_DISCOUNT`), la TPV y el manual de Mesas. Si ESE mismo descuento ya pasó por la cortesía (`orders:comp`) o por la
 * aprobación (`tpv-orders:discount`, que incluye `discounts:apply`), no se pide un segundo PIN. Se resuelve al llegar la petición
 * (la prueba de cableado prohíbe un `checkPermission('discounts:apply')` fijo en este router).
 */
/**
 * D13 (Codex código-b r4 #1): la petición pasó por `checkDescuentoDeMesa` SÓLO porque el descuento era cortesía y quien aplica tiene
 * ese permiso, sin `discounts:apply`. El servicio relee el descuento bajo su candado: si el DUEÑO lo cambió a un % o fijo en ese instante,
 * esta marca lo rechaza (403) en vez de aplicar una rebaja que nadie autorizó.
 */
const soloPorCortesia = new WeakSet<Request>()
export const pasoSoloPorCortesia = (req: Request): boolean => soloPorCortesia.has(req)

export const checkDescuentoDeMesa = Object.assign(
  async (req: Request, res: Response, next: NextFunction) => {
    descuentosDeCuenta.delete(req)
    soloPorCortesia.delete(req)
    if (aprobacionDelDescuento(req)) return next()
    const venueId = req.params.venueId
    const userId = req.authContext?.userId
    // Codex r4 #4: la cortesía sólo cubre lo que de verdad regala: el del catálogo por id si ESE es COMP (el escritor aplica el del
    // id aunque el cuerpo diga `type: COMP`); sin id, el manual `type: COMP`.
    try {
      const discountId = req.body?.discountId
      const regala =
        typeof discountId === 'string' && discountId.length > 0
          ? await traeDescuentoDeCortesia(venueId, { orderDiscountId: discountId }, [])
          : req.body?.type === DiscountType.COMP
      if (regala && tieneCortesiaAutorizada(req)) {
        soloPorCortesia.add(req)
        return next()
      }
    } catch (error) {
      return next(error)
    }
    // Codex r1 #12: el gerente del PIN queda como autorizador de la fila (`descuentoDeCuentaDelRequest`).
    return exigirConPin(req, res, next, 'discounts:apply', porPin => {
      if (porPin && venueId && userId) descuentosDeCuenta.set(req, { venueId, userId, autorizadoPor: porPin })
    })
  },
  { requiredPermission: 'discounts:apply' },
)

/** El nombre del 403, con la misma prioridad que la venta: el que manda la caja o el del cliente del negocio. */
async function nombreDelCliente(venueId: string | undefined, body: any): Promise<string | null> {
  if (typeof body?.customerName === 'string' && body.customerName.trim()) return body.customerName
  if (!venueId || typeof body?.customerId !== 'string' || !body.customerId) return null
  const cliente = await prisma.customer.findFirst({
    where: { id: body.customerId, venueId },
    select: { firstName: true, lastName: true },
  })
  return cliente ? `${cliente.firstName ?? ''} ${cliente.lastName ?? ''}`.trim() || null : null
}

const cortesiasAutorizadas = new WeakMap<Request, { venueId: string; userId: string; porPin?: string }>()

/** Sólo acredita orders:comp comprobado por este middleware, en este request, negocio y sesión. */
export function tieneCortesiaAutorizada(req: Request): boolean {
  const autorizada = cortesiasAutorizadas.get(req)
  return !!autorizada && autorizada.venueId === req.params.venueId && autorizada.userId === req.authContext?.userId
}

/**
 * D1 (Codex r4 #3): la membresía del gerente cuyo PIN autorizó ESTA cortesía (`orders:comp`). `authContext.overrideAuthorizedBy`
 * es genérico: si el PIN se usó antes para otro permiso del mismo request (p. ej. `discounts:apply`), ese gerente no aprobó la
 * cortesía y no debe quedar como su autorizador.
 */
export function pinDeLaCortesia(req: Request): string | undefined {
  return tieneCortesiaAutorizada(req) ? cortesiasAutorizadas.get(req)?.porPin : undefined
}

/**
 * Candado que depende del BODY, no de la ruta: sólo corre si la venta regala algo. Eso es una línea `items[].isCortesia === true` o,
 * desde Codex servidor r1 #3, un descuento de CATÁLOGO tipo cortesía (`DiscountType.COMP`, regala la base completa) en
 * `orderDiscountId` o en el descuento de un renglón (`discountId` en mobile, `itemDiscountId` en `/tpv`): sin esto, un cajero regalaba
 * la cuenta entera con un descuento COMP sin marcar ningún renglón.
 *
 * Regalar un producto al crear la orden exige `orders:comp`, el mismo permiso que ya pide la cortesía en Mesas (el replay de la cola,
 * `requiredPermissionsForIntent`) y `POST /tpv/.../orders/:id/comp`. En las apps llega por `tpv-orders:comp` (`permissions.ts`), que de
 * fábrica traen MANAGER, ADMIN y OWNER; WAITER y CASHIER no. Decisión del founder, 20-oct-2026 («Cobrar sin red», S9): sin él, el
 * Cobrar de la terminal sería la puerta de atrás de la cortesía.
 *
 * Se monta en TODA puerta en línea que honra `isCortesia`: crear la orden en mobile y en `/tpv/with-items`, y agregar una ronda en
 * `POST /mobile/.../orders/:orderId/items` (si no, se regalaría en dos pasos). El PATCH de `/tpv/.../items` no lo necesita: su esquema
 * Zod quita el campo.
 *
 * Va DESPUÉS de `checkPermission('orders:create')` y, en la ruta de mobile, DESPUÉS de `avisarSiLaVentaDeLaColaFalla`: así el 403 de
 * una venta de la cola con cortesía también avisa al gerente. Pasa por `checkPermission`, o sea que el PIN de gerente
 * (`x-permission-override`) y el `overridable` del 403 funcionan igual que en cualquier otra acción.
 *
 * Sólo el `true` literal activa el candado (como `buildOrderItemsData`, que sólo honra `=== true`); cualquier otro valor lo rechaza el
 * controlador o el esquema. Una venta sin cortesía y sin descuento de catálogo no paga ninguna consulta extra; con descuentos, UNA
 * (sus ids, de este negocio, tipo COMP). Un id ajeno o inexistente no activa el candado: lo rechaza el servicio, como hoy.
 */
export const checkCortesiaPermissionIfPresent = async (req: Request, res: Response, next: NextFunction) => {
  try {
    cortesiasAutorizadas.delete(req)
    const items: any[] = Array.isArray(req.body?.items) ? req.body.items : []
    if (items.some(item => item?.isCortesia === true) || (await traeDescuentoDeCortesia(req.params.venueId, req.body, items))) {
      return exigirCortesia(req, res, next)
    }
    return next()
  } catch (error) {
    return next(error)
  }
}

/**
 * D1 (hz:f34960c5:D1): aplicar un descuento SUELTO a una cuenta abierta que regala — uno del catálogo tipo COMP (`discountId`) o
 * uno manual `type: COMP` — pide `orders:comp`, como la cortesía y el cupón de cortesía (D14). Se monta en
 * `POST /tpv/.../discounts/apply`, `POST /tpv/.../discounts/manual` y `POST /mobile/.../orders/:orderId/discounts`. El servicio
 * vuelve a mirar el tipo bajo el candado de la orden y falla cerrado sin la acreditación (`tieneCortesiaAutorizada`).
 */
export const checkCortesiaEnDescuento = async (req: Request, res: Response, next: NextFunction) => {
  try {
    cortesiasAutorizadas.delete(req)
    const regala =
      req.body?.type === DiscountType.COMP ||
      (await traeDescuentoDeCortesia(req.params.venueId, { orderDiscountId: req.body?.discountId }, []))
    return regala ? exigirCortesia(req, res, next) : next()
  } catch (error) {
    return next(error)
  }
}

/** Pasa por `checkPermission('orders:comp')` (PIN de gerente y `overridable` incluidos) y, si pasa, acredita ESTE request. */
function exigirCortesia(req: Request, res: Response, next: NextFunction) {
  const venueId = req.params.venueId
  const userId = req.authContext?.userId
  return exigirConPin(req, res, next, 'orders:comp', porPin => {
    if (venueId && userId) cortesiasAutorizadas.set(req, { venueId, userId, ...(porPin ? { porPin } : {}) })
  })
}

const pinesDeEditarOrden = new WeakMap<Request, { venueId: string; userId: string; porPin: string }>()

/**
 * Apps viejas en Mesas (D6, 5-dic): va JUSTO después de `checkPermission('orders:update')` y guarda al gerente cuyo PIN gastó ESE
 * check (nada antes gasta PIN). Así `exigirConPin` sabe que el PIN es el de «Editar órdenes» de esta petición, y no el de la cortesía
 * o la aprobación que se gasten después (Codex un-pin r1 #1).
 */
export const recordarPinDeEditarOrden = (req: Request, _res: Response, next: NextFunction) => {
  pinesDeEditarOrden.delete(req)
  const porPin = (req as any).authContext?.overrideAuthorizedBy as string | undefined
  const venueId = req.params.venueId
  const userId = req.authContext?.userId
  if (porPin && venueId && userId) pinesDeEditarOrden.set(req, { venueId, userId, porPin })
  next()
}

function pinDeEditarOrden(req: Request): string | undefined {
  const guardado = pinesDeEditarOrden.get(req)
  return guardado && guardado.venueId === req.params.venueId && guardado.userId === req.authContext?.userId ? guardado.porPin : undefined
}

/**
 * `checkPermission(permiso)` y, si pasa, `alPasar` con el gerente cuyo PIN gastó ESTE check (`undefined` = el permiso es propio).
 * D4 (Codex r2 #3): antes se comparaba `overrideAuthorizedBy` con el de antes; si el MISMO gerente autorizaba cortesía y descuento,
 * el segundo check no veía su PIN. Ahora se vacía antes del check y, si éste no gastó ninguno, se deja el de antes.
 */
async function exigirConPin(
  req: Request,
  res: Response,
  next: NextFunction,
  permiso: string,
  alPasar: (porPin: string | undefined) => void,
) {
  // Apps viejas en Mesas (D6, 5-dic): ANDROID ≤ 2.25.70, WINDOWS e iOS 1.15.12 piden UN PIN, el de «Editar órdenes», y reintentan
  // una sola vez. Si el gerente de ESE PIN (guardado por `recordarPinDeEditarOrden`) también tiene `permiso`, lo cubre. Sólo sin el
  // permiso propio: con él no hay autorizador que anotar. Nunca el PIN de otra guardia (Codex un-pin r1 #1).
  const pinDeEditar = pinDeEditarOrden(req)
  if (pinDeEditar) {
    try {
      if (!(await tienePermisoEnVenue(req, permiso)) && (await gerenteDelPinPuede(req.params.venueId, pinDeEditar, permiso))) {
        alPasar(pinDeEditar)
        return next()
      }
    } catch (error) {
      return next(error)
    }
  }
  const auth = (req as any).authContext as { overrideAuthorizedBy?: string } | undefined
  const pinAntes = auth?.overrideAuthorizedBy
  if (auth) auth.overrideAuthorizedBy = undefined
  return checkPermission(permiso)(req, res, error => {
    const porPin = auth?.overrideAuthorizedBy
    if (auth && !porPin) auth.overrideAuthorizedBy = pinAntes
    if (error) return next(error)
    alPasar(porPin)
    next()
  })
}

async function traeDescuentoDeCortesia(venueId: string | undefined, body: any, items: any[]): Promise<boolean> {
  const ids = [
    ...new Set(
      [body?.orderDiscountId, ...items.flatMap(item => [item?.discountId, item?.itemDiscountId])].filter(
        (id): id is string => typeof id === 'string' && id.length > 0 && id.length <= 64,
      ),
    ),
  ]
  if (!venueId || ids.length === 0) return false
  const comp = await prisma.discount.findFirst({ where: { id: { in: ids }, venueId, type: DiscountType.COMP }, select: { id: true } })
  return comp !== null
}

/** Lo que el controlador le pasa al servicio cuando quien aplica puede regalar: `porPin` = el gerente cuyo PIN lo autorizó. */
export type Cortesia = { porPin?: string }

/**
 * hz:e0b12f00:D1 (founder, 6-nov): un descuento manual que deja en $0 lo que queda de los productos es una cortesía. Sólo el
 * servicio lo sabe (con SU importe, bajo su candado y después de la búsqueda idempotente: Codex r1 #1 y #5), así que la primera
 * vuelta va con la acreditación que ya traiga el request. Si el servicio lanza `RegaloSinPermisoError`, se pide `orders:comp`
 * como en la ruta: `checkPermission` consume el `X-Permission-Override` o contesta el 403 canónico con `overridable`. Si pasa, la
 * operación se ejecuta OTRA VEZ entera con la acreditación (la primera vuelta ya se revirtió). Devuelve `undefined` si ya se
 * respondió el 403.
 */
export async function conCortesiaSiRegala<T>(
  req: Request,
  res: Response,
  operacion: (cortesia: Cortesia | undefined) => Promise<T>,
): Promise<T | undefined> {
  const yaAcreditada = tieneCortesiaAutorizada(req) ? { porPin: pinDeLaCortesia(req) } : undefined
  try {
    return await operacion(yaAcreditada)
  } catch (error) {
    if (!(error instanceof RegaloSinPermisoError) || yaAcreditada) throw error
  }
  let paso = false
  let fallo: unknown
  await exigirCortesia(req, res, (error?: unknown) => {
    if (error) fallo = error
    else paso = true
  })
  if (fallo) throw fallo
  if (!paso || !tieneCortesiaAutorizada(req)) return undefined
  return operacion({ porPin: pinDeLaCortesia(req) })
}

// ─── D4 (hz:f34960c5:D4): un % o fijo de catálogo con «Requiere aprobación» ────────────────────────────────────────────

/** El permiso que aprueba un % o fijo con «Requiere aprobación» (en las apps, «Aplicar descuentos en TPV»). Una COMP la cubre `orders:comp`. */
export const PERMISO_QUE_APRUEBA_DESCUENTOS = 'tpv-orders:discount'

const aprobacionesDelRequest = new WeakMap<Request, { venueId: string; userId: string; porPin?: string }>()

/** D4: la acreditación de ESTE request, negocio y sesión (`porPin` = el gerente cuyo PIN la dio). `undefined` si no la hay. */
export function aprobacionDelDescuento(req: Request): { porPin?: string } | undefined {
  const a = aprobacionesDelRequest.get(req)
  if (!a || a.venueId !== req.params.venueId || a.userId !== req.authContext?.userId) return undefined
  return a.porPin ? { porPin: a.porPin } : {}
}

const idValido = (id: unknown): id is string => typeof id === 'string' && id.length > 0 && id.length <= 64

/**
 * Encargo 1afe04 (founder «A», 15-nov, como Toast): el «Ajuste de precio» (D12, `items[].adjustedUnitPrice`) baja el precio a mano;
 * lo aplica quien tiene `tpv-orders:discount` o un encargado con su PIN, igual que un descuento con «Requiere aprobación». Cuenta
 * lo mismo que `buildOrderItemsData` podría honrar: un entero ≥ 1 centavo en un renglón que no es cortesía.
 */
const ajustesDelCuerpo = (items: any[]): Array<{ productId: unknown; centavos: number }> =>
  items
    .filter(item => item?.isCortesia !== true && Number.isSafeInteger(item?.adjustedUnitPrice) && (item.adjustedUnitPrice as number) >= 1)
    .map(item => ({ productId: item.productId, centavos: item.adjustedUnitPrice as number }))

export const traeAjusteDePrecio = (items: any[]): boolean => ajustesDelCuerpo(items).length > 0

/**
 * Codex r1 #4: ¿algún ajuste BAJA el precio de catálogo de su producto? Si no lo baja, el servicio lo ignora y no hay nada que
 * aprobar (un carrito viejo con un ajuste a $90 sobre un producto que ya bajó a $80). El servicio lo honra sólo bajo el precio que
 * decide (`precio` ≤ catálogo), así que «baja el catálogo» lo cubre siempre: el PIN se puede pedir de más en el caso raro del precio
 * que vio el cliente, nunca de menos (ahí el servicio falla cerrado). Un producto que no aparece cuenta como «lo baja».
 */
async function algunAjusteBajaElPrecio(venueId: string, items: any[]): Promise<boolean> {
  const ajustes = ajustesDelCuerpo(items)
  if (ajustes.length === 0) return false
  const ids = [...new Set(ajustes.map(a => a.productId).filter(idValido))]
  if (ids.length < new Set(ajustes.map(a => a.productId)).size) return true
  const productos = await prisma.product.findMany({
    where: { venueId, id: { in: ids } },
    select: { id: true, price: true },
    take: ids.length,
  })
  const centavos = new Map(productos.map(p => [p.id, Math.round(Number(p.price) * 100)]))
  return ajustes.some(a => {
    const precio = centavos.get(a.productId as string)
    return precio === undefined || a.centavos < precio
  })
}

/**
 * D4 (founder «B», 12-nov): un % o fijo de catálogo con «Requiere aprobación» lo aplica quien tiene `tpv-orders:discount` (de
 * fábrica gerente, administrador y dueño); a quien no, se lo autoriza un superior con su PIN, sin cambiar de sesión. Va por
 * `checkPermission`: consume `X-Permission-Override` o contesta el 403 canónico (con `overridable` si el negocio tiene el PIN).
 *
 * Mira, en UNA consulta, los descuentos de catálogo que trae el cuerpo: `discountId` (Mesas), `orderDiscountId` (cola de la TPV),
 * `items[].discountId` (renglón), la etiqueta `descuentoDeCatalogoId` (el de cuenta que ANDROID manda como importe) y el cupón en
 * línea (en la cola el servicio lo ignora). Sin ninguno que pida aprobación no pide nada. Una venta de la cola no se rechaza (D4 r5,
 * abajo). Si la venta ya existe con su llave
 * (`externalId`: reintento tras una respuesta perdida), tampoco: el servicio devuelve la que ya está sin aplicar nada nuevo. El
 * servicio vuelve a mirar bajo su candado y falla cerrado sin la acreditación. Si la base falla: error, nunca 403.
 */
export const checkAprobacionDelDescuento = async (req: Request, res: Response, next: NextFunction) => {
  try {
    aprobacionesDelRequest.delete(req)
    const venueId = req.params.venueId
    const body = req.body ?? {}
    const items: any[] = Array.isArray(body.items) ? body.items : []
    const ids = [
      ...new Set(
        [
          body.discountId,
          body.orderDiscountId,
          body.descuentoDeCatalogoId,
          // Encargo 1afe04 (Codex r2 #1): el descuento del cliente de un carrito guardado antes de prender «Requiere aprobación».
          body.descuentoDelCliente?.discountId,
          ...items.map(item => item?.discountId),
        ].filter(idValido),
      ),
    ]
    const cupon = traeCuponEnLinea(body) ? (body.couponCode as string).trim().toUpperCase() : null
    if (!venueId || (ids.length === 0 && !cupon && !traeAjusteDePrecio(items))) return next()
    // Encargo 1afe04: un «Ajuste de precio» que baja el precio pide aprobación; los demás, según su descuento.
    const pideAprobacion =
      (await algunAjusteBajaElPrecio(venueId, items)) ||
      (await prisma.discount.findFirst({
        where: {
          venueId,
          requiresApproval: true,
          type: { not: DiscountType.COMP },
          OR: [...(ids.length > 0 ? [{ id: { in: ids } }] : []), ...(cupon ? [{ couponCodes: { some: { code: cupon } } }] : [])],
        },
        select: { id: true },
      })) !== null
    if (!pideAprobacion) return next()
    const externalId = typeof body.externalId === 'string' ? body.externalId.trim() : ''
    if (externalId && (await prisma.order.findUnique({ where: { venueId_externalId: { venueId, externalId } }, select: { id: true } }))) {
      return next()
    }
    const userId = req.authContext?.userId
    // D4 r5 (Codex, apps viejas): una venta NUEVA de la cola ya se cobró (efectivo en la caja): nunca se rechaza por esto, como el
    // cupón (D5). Con `tpv-orders:discount` propio queda aprobada; sin él, el servicio la registra sin aprobador y con rastro en la
    // bitácora. Mandar `isOfflineReplay` en línea no da nada nuevo: es lo de antes de #423 (y con `discounts:apply` la misma cajera
    // ya pone un descuento libre del mismo importe), y queda el rastro. Mesas (`:orderId`, sin dinero cobrado) sigue igual.
    if (body.isOfflineReplay === true && !req.params.orderId) {
      if (userId && (await aprobacionPorPermisoPropio(req, true))) aprobacionesDelRequest.set(req, { venueId, userId })
      return next()
    }
    // Sólo cuenta el PIN que gastó ESTE check (el token es de un solo uso y de un solo permiso).
    return exigirConPin(req, res, next, PERMISO_QUE_APRUEBA_DESCUENTOS, porPin => {
      if (userId) aprobacionesDelRequest.set(req, { venueId, userId, ...(porPin ? { porPin } : {}) })
    })
  } catch (error) {
    return next(error)
  }
}

/** D4 en los vales: ahí no hay PIN de gerente; la aprobación es el `tpv-orders:discount` propio de quien emite o cobra. */
export async function aprobacionPorPermisoPropio(req: Request, traeDescuentos: boolean): Promise<{ porPin?: string } | undefined> {
  return traeDescuentos && (await tienePermisoEnVenue(req, PERMISO_QUE_APRUEBA_DESCUENTOS)) ? {} : undefined
}
