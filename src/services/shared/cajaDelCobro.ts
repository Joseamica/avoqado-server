/**
 * Varias cajas (hz:de3ca3e4:D1, D-M4): el pago guarda la caja en que se HIZO (`Payment.cashRegisterId` / `sinCaja`) y una hora segura
 * del cobro (`Payment.horaDelCobro`, la que lee la red de seguridad). `clientCreatedAt` no se toca: sigue siendo la hora del aparato
 * para los reportes.
 *
 * Cómo llega al pago: el cuerpo (o el payload de CADA intento de `/sync/intents`) deja en el contexto lo que pidió el cobro
 * (`marcarCobroDeLaPeticion`); el escritor, dentro de su transacción y justo antes de su `payment.create`, llama a
 * `prepararCajaDelCobro`, que resuelve y deja el resultado en el contexto; la extensión de Prisma (`conCobroPreparado` en
 * `utils/aparatoDelPos.ts`) lo pone en ese create. La extensión no puede consultar la base (freno del MCP), por eso se resuelve antes.
 *
 * 🔴 Nada en la base impide que un pago apunte a la caja de OTRA sucursal: toda caja EXTRA pasa por `cajaDeEstaSucursal` antes de
 * guardarse; si no es de la sucursal, el pago queda en la principal.
 */
import type { NextFunction, Request, Response } from 'express'
import type { Prisma, TerminalType } from '@prisma/client'
import { z } from 'zod'
import logger from '../../config/logger'
import { BadRequestError } from '../../errors/AppError'
import { enrichContext, getContext } from '../../observability/executionContext'
import { type Caja, cajaKey, elAparatoDeLaPeticion } from './cajaDelAparato'
import { horaDelToque, horaPorEdad, llegadaDeLaPeticion } from './horaRealDelAparato'

const PRINCIPAL: Caja = { tipo: 'PRINCIPAL' }
const NINGUNA: Caja = { tipo: 'NINGUNA' }

/**
 * Build mínimo de la TPV que marca TODO lo que reenvía de su cola con `isOfflineReplay: true`. `null` = no se puede acreditar: la
 * marca llegó en 2.14.0 (versionCode 123), pero el cobro rápido y el de orden sólo la ponen con el turno «MANAGED», así que una TPV en
 * vivo no se distingue de un reenvío. Mientras sea null, la TPV no da hora del cobro en vivo (null), como iOS.
 */
export const VERSION_TPV_MARCA_SU_COLA: number | null = null

type Db = Pick<Prisma.TransactionClient, 'terminal' | 'cashDrawerSession' | 'shift' | 'cashRegister' | 'payment'>

export type EntradaDeLaCaja = {
  sesionCapturadaId?: string | null
  turnoCapturadoId?: string | null
  cajaDelCobro?: string | null
  pagoOriginalId?: string | null
  deLaCola: boolean
}

const deLaFila = (fila: { cashRegisterId: string | null; sinCaja?: boolean } | null): Caja | null =>
  !fila ? null : fila.sinCaja ? NINGUNA : fila.cashRegisterId ? { tipo: 'EXTRA', id: fila.cashRegisterId } : PRINCIPAL

/** La caja EXTRA sólo si es de esta sucursal (archivada también vale: el cobro ya ocurrió en ella). */
async function cajaDeEstaSucursal(db: Db, venueId: string, caja: Caja): Promise<Caja> {
  if (caja.tipo !== 'EXTRA') return caja
  const fila = await db.cashRegister.findFirst({ where: { id: caja.id, venueId }, select: { id: true } })
  return fila ? caja : PRINCIPAL
}

/**
 * La caja de un cobro, con la precedencia de D-M4:
 * 1. la sesión de caja capturada por la venta; si no, el turno capturado;
 * 2. lo que dijo el cobro (`PRINCIPAL`, `NINGUNA` o el id); un cobro de la cola SIN eso va a la principal (cola vieja);
 * 3. la caja efectiva del aparato que hace la petición;
 * 4. sin aparato: un reembolso, la del pago original; un pago nuevo, la principal.
 */
export async function cajaDelCobro(db: Db, venueId: string, entrada: EntradaDeLaCaja): Promise<Caja> {
  return cajaDeEstaSucursal(db, venueId, await precedencia(db, venueId, entrada))
}

async function precedencia(db: Db, venueId: string, e: EntradaDeLaCaja): Promise<Caja> {
  if (e.sesionCapturadaId) {
    const caja = deLaFila(
      await db.cashDrawerSession.findFirst({ where: { id: e.sesionCapturadaId, venueId }, select: { cashRegisterId: true } }),
    )
    if (caja) return caja
  }
  if (e.turnoCapturadoId) {
    const caja = deLaFila(await db.shift.findFirst({ where: { id: e.turnoCapturadoId, venueId }, select: { cashRegisterId: true } }))
    if (caja) return caja
  }
  if (e.cajaDelCobro === 'PRINCIPAL') return PRINCIPAL
  if (e.cajaDelCobro === 'NINGUNA') return NINGUNA
  if (e.cajaDelCobro) return { tipo: 'EXTRA', id: e.cajaDelCobro }
  if (e.deLaCola) return PRINCIPAL
  const aparato = await elAparatoDeLaPeticion(db, venueId)
  if (aparato) return aparato.caja
  if (e.pagoOriginalId) {
    const caja = deLaFila(
      await db.payment.findFirst({ where: { id: e.pagoOriginalId, venueId }, select: { cashRegisterId: true, sinCaja: true } }),
    )
    if (caja) return caja
  }
  return PRINCIPAL
}

/**
 * La caja del cobro de ESTA petición con lo que ya se sabe antes de crear el pago (lo que dijo el cobro, la cola o el aparato), más lo
 * que la venta capturó. Lo usan el claim del turno y las órdenes que nacen con el cobro: el turno tiene que ser el de la MISMA caja que
 * `prepararCajaDelCobro` le pondrá al pago.
 */
export async function cajaDelCobroDeLaPeticion(
  db: Db,
  venueId: string,
  capturado: Pick<EntradaDeLaCaja, 'sesionCapturadaId' | 'turnoCapturadoId' | 'pagoOriginalId'> = {},
): Promise<Caja> {
  const ctx = getContext()
  // Igual que `prepararCajaDelCobro`: fuera de una petición el pago queda en la principal, y su turno también.
  if (!ctx) return PRINCIPAL
  return cajaDelCobro(db, venueId, { ...capturado, cajaDelCobro: ctx.cajaDelCobroPedida, deLaCola: ctx.deLaCola === true })
}

/**
 * La caja que ya quedó guardada en un pago (`cashRegisterId` / `sinCaja`), validada contra la sucursal. La usa quien termina un cobro que
 * empezó en otra petición (el aviso de B4Bit confirma el pago pendiente que la terminal creó): el turno es el de la caja donde se cobró,
 * no el del aparato que haya en el contexto al confirmar. Sin caja guardada: la principal.
 */
export async function cajaDelPagoGuardado(
  db: Db,
  venueId: string,
  pago: { cashRegisterId?: string | null; sinCaja?: boolean | null },
): Promise<Caja> {
  return cajaDeEstaSucursal(
    db,
    venueId,
    deLaFila({ cashRegisterId: pago.cashRegisterId ?? null, sinCaja: pago.sinCaja === true }) ?? PRINCIPAL,
  )
}

/** ¿La app de este aparato marca lo que reenvía de su cola? Sólo entonces lo que llega SIN la marca es «en vivo». */
function marcaSuCola(tipo: TerminalType, versionCode: number | null): boolean {
  if (tipo === 'POS_ANDROID' || tipo === 'POS_DESKTOP') return true
  if (tipo === 'TPV_ANDROID') return VERSION_TPV_MARCA_SU_COLA != null && versionCode != null && versionCode >= VERSION_TPV_MARCA_SU_COLA
  return false
}

/**
 * La hora segura del cobro: en vivo desde una app que marca su cola → la llegada; de la cola → la hora del aparato ya aceptada
 * (`clientCreatedAt`, o null si se descartó); sin aparato, iOS, o una TPV que no marca su cola → null.
 */
export function horaDelCobro(e: {
  deLaCola: boolean
  clientCreatedAt: Date | null
  tipo: TerminalType | null
  versionCode: number | null
  llegada: Date
}): Date | null {
  if (!e.tipo) return null
  // La de la terminal, corregida si su reloj va ATRASADO: el cobro parecía de antes de abrir y su efectivo no entraba a ninguna caja
  // (hz:4c6cc82a:D11). Adelantada se queda igual: la apertura que ella guardó sin internet trae ese mismo adelanto. El POS conserva la hora
  // que ya enseñó en «Movimientos» (hz:ddb06eb6:D2).
  if (e.deLaCola && e.tipo === 'TPV_ANDROID' && e.clientCreatedAt) {
    return new Date(Math.max(e.clientCreatedAt.getTime(), horaDelToque(e.clientCreatedAt)?.getTime() ?? 0))
  }
  if (e.deLaCola) return e.clientCreatedAt
  return marcaSuCola(e.tipo, e.versionCode) ? e.llegada : null
}

/**
 * Resuelve la caja y la hora del cobro que el escritor está por crear y las deja para la extensión, que las pone en el SIGUIENTE
 * `payment.create` de esta sucursal. Se llama dentro de la transacción del escritor, justo antes de su create.
 */
export async function prepararCajaDelCobro(
  db: Db,
  venueId: string,
  /** `deTerminal`: la sesión es de una TPV. Si la borraron antes de que subiera su cola, su cobro conserva la hora (hz:4c6cc82a:D5). */
  entrada: Omit<EntradaDeLaCaja, 'cajaDelCobro' | 'deLaCola'> & { clientCreatedAt: Date | null; deTerminal?: boolean },
): Promise<Caja> {
  const ctx = getContext()
  // Fuera de una petición (un job, un script) no hay a quién dejárselo: el pago queda como hoy, sin consultar nada.
  if (!ctx) return PRINCIPAL
  const deLaCola = ctx.deLaCola === true
  const caja = await cajaDelCobro(db, venueId, { ...entrada, cajaDelCobro: ctx.cajaDelCobroPedida, deLaCola })
  const aparato = await elAparatoDeLaPeticion(db, venueId)
  const hora = horaDelCobro({
    deLaCola,
    clientCreatedAt: entrada.clientCreatedAt,
    tipo: aparato?.tipo ?? (entrada.deTerminal ? 'TPV_ANDROID' : null),
    versionCode: aparato?.versionCode ?? null,
    llegada: llegadaDeLaPeticion(),
  })
  enrichContext({ cobroPreparado: { venueId, cashRegisterId: cajaKey(caja), sinCaja: caja.tipo === 'NINGUNA', horaDelCobro: hora } })
  return caja
}

/** ¿La petición dijo su caja (`cajaDelCobro`)? Las apps que no la mandan (anteriores a «varias cajas») siguen las reglas de antes. */
export const laPeticionDijoSuCaja = (): boolean => getContext()?.cajaDelCobroPedida !== undefined

/**
 * Lo que dijo ESTE cobro, y a qué hora se tocó en el aparato (`toque`, la usa la cocina). Cada intento del lote lo vuelve a marcar: nada
 * del anterior (ni lo pedido, ni lo preparado, ni su hora) se hereda.
 */
export function marcarCobroDeLaPeticion(cobro: {
  cajaDelCobro: string | null | undefined
  deLaCola: boolean
  createdAtLocal: unknown
  edadDelIntentoMs?: unknown
}): void {
  enrichContext({
    cajaDelCobroPedida: cobro.cajaDelCobro ?? undefined,
    deLaCola: cobro.deLaCola,
    cobroPreparado: undefined,
    toque: { hora: horaDelToque(cobro.createdAtLocal) ?? horaPorEdad(cobro.edadDelIntentoMs) },
  })
}

/** Lo mismo, leído del cuerpo: la única lectura de las rutas que cobran. */
export const marcarCobroDelCuerpo = (cuerpo: Request['body']): void =>
  marcarCobroDeLaPeticion({
    cajaDelCobro: cuerpo?.cajaDelCobro,
    deLaCola: cuerpo?.isOfflineReplay === true,
    createdAtLocal: cuerpo?.createdAtLocal,
    edadDelIntentoMs: cuerpo?.edadDelIntentoMs,
  })

export const cajaDelCobroSchema = z.union([z.literal('PRINCIPAL'), z.literal('NINGUNA'), z.string().cuid()], {
  errorMap: () => ({ message: 'cajaDelCobro debe ser PRINCIPAL, NINGUNA o el id de una caja' }),
})

/** `cajaDelCobro` de un payload de la cola: lo que no tiene forma se ignora (el cobro ya ocurrió; va a la principal como cola vieja). */
export function cajaDelCobroDelPayload(valor: unknown, intentId: string): string | null {
  if (valor == null) return null
  if (cajaDelCobroSchema.safeParse(valor).success) return valor as string
  logger.warn('[VARIAS CAJAS] cajaDelCobro mal formado en un intento de la cola: se ignora (va a la principal)', {
    intentId,
    cajaDelCobro: String(valor).slice(0, 64),
  })
  return null
}

/** Middleware de `/pay`, `/fast`, «Cambio» y tarjetas de regalo: valida `cajaDelCobro` (400 en español) y lo deja en el contexto. */
export function cajaDelCobroDelCuerpo(req: Request, _res: Response, next: NextFunction): void {
  const valor = req.body?.cajaDelCobro
  if (valor != null && !cajaDelCobroSchema.safeParse(valor).success) {
    return next(new BadRequestError('Error de validación: cajaDelCobro debe ser PRINCIPAL, NINGUNA o el id de una caja'))
  }
  marcarCobroDelCuerpo(req.body)
  next()
}
