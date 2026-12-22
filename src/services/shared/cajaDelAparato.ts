import type { Prisma, TerminalType } from '@prisma/client'
import { getContext } from '@/observability/executionContext'

/**
 * Varias cajas por sucursal (hz:de3ca3e4:D1): ¿en qué caja cae el efectivo de un aparato?
 *  - PRINCIPAL: la caja de siempre (`cashRegisterId = null`).
 *  - EXTRA: una caja que creó el dueño.
 *  - NINGUNA: el aparato no maneja efectivo (`sinCaja`).
 * Un aparato cuya app NO conoce las varias cajas se queda en PRINCIPAL aunque su ficha diga otra cosa: no sabría pintar ni
 * respetar la caja, y mandarle un «ninguna» lo dejaría sin poder cobrar.
 */
export type Caja = { tipo: 'PRINCIPAL' } | { tipo: 'EXTRA'; id: string } | { tipo: 'NINGUNA' }

const PRINCIPAL: Caja = { tipo: 'PRINCIPAL' }

/** `null` para la principal; el id para una extra. Nunca con NINGUNA donde se busca una sesión. */
export function cajaKey(c: Caja): string | null {
  return c.tipo === 'EXTRA' ? c.id : null
}

/**
 * Build mínimo de cada app que ya entiende las varias cajas. `null` = esa app todavía no las entiende (siempre PRINCIPAL).
 * Desde esa versión el POS pide «Abrir caja» antes de cobrar en efectivo. POS_ANDROID = 154, la 2.25.84: la primera que al abrir
 * avisa lo que ya se cobró en efectivo (hz:fb02e3e1:D2). WINDOWS se registra como POS_ANDROID y manda el mismo código de Play; si la
 * Tienda no encontró el release, manda el del archivo (55 o 73), que es menor y se queda como antes.
 */
export const VERSION_MINIMA_VARIAS_CAJAS: Record<TerminalType, number | null> = {
  TPV_ANDROID: null,
  TPV_IOS: null,
  PRINTER_RECEIPT: null,
  PRINTER_KITCHEN: null,
  KDS: null,
  POS_ANDROID: 154,
  POS_IOS: null,
  POS_DESKTOP: null,
}

/** ¿La app de este aparato ya entiende las varias cajas? Versión desconocida = vieja. */
export function conVariasCajas(tipo: TerminalType, versionCode: number | null): boolean {
  const minima = VERSION_MINIMA_VARIAS_CAJAS[tipo]
  return minima != null && versionCode != null && versionCode >= minima
}

/** Lo que dice la FICHA del aparato, sin mirar su versión. */
export function cajaDeLaFicha(t: { cashRegisterId?: string | null; sinCaja?: boolean | null }): Caja {
  if (t.sinCaja === true) return { tipo: 'NINGUNA' }
  return t.cashRegisterId ? { tipo: 'EXTRA', id: t.cashRegisterId } : PRINCIPAL
}

export function cajaEfectiva(t: { type: TerminalType; cashRegisterId: string | null; sinCaja: boolean }, versionCode: number | null): Caja {
  return conVariasCajas(t.type, versionCode) ? cajaDeLaFicha(t) : PRINCIPAL
}

/** La versión que el aparato dejó guardada en su `systemInfo` (la ficha de OTRO aparato no debe usar la cabecera de la petición). */
export function versionGuardada(si: unknown): number | null {
  const v = si !== null && typeof si === 'object' ? (si as { versionCode?: unknown }).versionCode : undefined
  return typeof v === 'number' && Number.isInteger(v) && v > 0 ? v : null
}

/** La versión del aparato: la de la cabecera `X-App-Version-Code` de esta petición o, sin ella, la guardada en su `systemInfo`. */
export function versionDelAparato(systemInfo: unknown): number | null {
  return getContext()?.cliente?.versionCode ?? versionGuardada(systemInfo)
}

/**
 * La caja que se le CUENTA a la app (huella de ajustes y sondeo), o `undefined` si la app es vieja: a una app vieja no se le manda
 * nada nuevo y su huella queda idéntica a la de antes.
 */
export function cajaParaLaApp(t: {
  type: TerminalType
  cashRegisterId?: string | null
  sinCaja?: boolean | null
  systemInfo?: unknown
}): Caja | undefined {
  return conVariasCajas(t.type, versionDelAparato(t.systemInfo)) ? cajaDeLaFicha(t) : undefined
}

export const NOMBRE_DE_LA_PRINCIPAL = 'Caja principal'
export const NOMBRE_DE_NINGUNA = 'Ninguna'

/** `deviceTerminal.caja` de `/settings`: la caja EFECTIVA y, si la ficha dice otra (app vieja), cuál dice (vc-r2 #11). */
export type CajaDeAjustes = { id: string | null; nombre: string; ninguna: boolean; efectiva: boolean; fichaNombre?: string }

export async function cajaParaAjustes(
  db: Pick<Prisma.TransactionClient, 'cashRegister'>,
  venueId: string,
  t: { type: TerminalType; cashRegisterId: string | null; sinCaja: boolean },
  versionCode: number | null,
): Promise<CajaDeAjustes> {
  const nombre = async (c: Caja): Promise<string> => {
    if (c.tipo === 'NINGUNA') return NOMBRE_DE_NINGUNA
    if (c.tipo === 'PRINCIPAL') return NOMBRE_DE_LA_PRINCIPAL
    const fila = await db.cashRegister.findFirst({ where: { id: c.id, venueId }, select: { name: true } })
    if (!fila) throw new Error('La caja del aparato no es de esta sucursal')
    return fila.name
  }
  const efectiva = cajaEfectiva(t, versionCode)
  const ficha = cajaDeLaFicha(t)
  const base = { id: cajaKey(efectiva), nombre: await nombre(efectiva), ninguna: efectiva.tipo === 'NINGUNA' }
  if (cajaKey(ficha) === cajaKey(efectiva) && ficha.tipo === efectiva.tipo) return { ...base, efectiva: true }
  return { ...base, efectiva: false, fichaNombre: await nombre(ficha) }
}

/** El aparato de la petición, como lo trata el SERVIDOR: su caja efectiva, su tipo y su versión (la de la cabecera o la guardada). */
export type AparatoDeLaPeticion = { caja: Caja; tipo: TerminalType; versionCode: number | null }

type Memo = { venueId: string; aparato: AparatoDeLaPeticion | null }
const memos = new WeakMap<object, Memo>()

/**
 * El aparato que hace ESTA petición, o `null` si no hay aparato conocido (DASHBOARD, MCP, un job) o es de otra sucursal. Se memoriza en
 * el contexto de la petición (una sola consulta por petición). Versión: `X-App-Version-Code` de la petición; si no viene,
 * `Terminal.systemInfo.versionCode` si es un entero (si no, versión desconocida = vieja).
 */
export async function elAparatoDeLaPeticion(
  db: Pick<Prisma.TransactionClient, 'terminal'>,
  venueId: string,
): Promise<AparatoDeLaPeticion | null> {
  const ctx = getContext()
  if (!ctx) return null
  const memo = memos.get(ctx)
  if (memo?.venueId === venueId) return memo.aparato

  const donde = ctx.terminalSerial ? { serialNumber: ctx.terminalSerial } : ctx.aparatoDelPos ? { deviceUid: ctx.aparatoDelPos } : null
  if (!donde) return null

  const fila = await db.terminal.findFirst({
    where: { venueId, ...donde },
    select: { venueId: true, type: true, cashRegisterId: true, sinCaja: true, systemInfo: true },
  })
  let aparato: AparatoDeLaPeticion | null = null
  if (fila && fila.venueId === venueId) {
    const versionCode = ctx.cliente?.versionCode ?? versionGuardada(fila.systemInfo)
    aparato = { caja: cajaEfectiva(fila, versionCode), tipo: fila.type, versionCode }
  }
  memos.set(ctx, { venueId, aparato })
  return aparato
}

/**
 * La caja del aparato que hace ESTA petición. Sin aparato conocido, aparato desconocido o de otra sucursal → PRINCIPAL, sin error.
 */
export async function cajaDeLaPeticion(db: Pick<Prisma.TransactionClient, 'terminal'>, venueId: string): Promise<Caja> {
  return (await elAparatoDeLaPeticion(db, venueId))?.caja ?? PRINCIPAL
}

/**
 * La caja que ya quedó guardada en un pago (`cashRegisterId` / `sinCaja`), sin consultar: se validó contra la sucursal al guardarse
 * (`prepararCajaDelCobro`). Sin caja guardada, la principal.
 */
export function cajaDelPago(pago: { cashRegisterId?: string | null; sinCaja?: boolean | null }): Caja {
  return cajaDeLaFicha(pago)
}

/**
 * Task 5 (cajones por caja): la gaveta ABIERTA de ESA caja. Con varias cajas no existe «la abierta de la sucursal»: cada caja tiene la
 * suya (`CashDrawerSession_cashRegisterId_open_key`). «Ninguna» no tiene gaveta: el filtro no casa con nada.
 */
export function sesionAbiertaWhere(venueId: string, caja: Caja): Prisma.CashDrawerSessionWhereInput {
  if (caja.tipo === 'NINGUNA') return { venueId, id: { in: [] } }
  return { venueId, cashRegisterId: cajaKey(caja), status: 'OPEN' }
}

/** La gaveta abierta de la caja (`null` si no hay, o si es «Ninguna», sin consultar). */
export async function sesionAbiertaDeLaCaja(
  db: Pick<Prisma.TransactionClient, 'cashDrawerSession'>,
  venueId: string,
  caja: Caja,
): Promise<{ id: string } | null> {
  if (caja.tipo === 'NINGUNA') return null
  return db.cashDrawerSession.findFirst({ where: sesionAbiertaWhere(venueId, caja), select: { id: true } })
}
