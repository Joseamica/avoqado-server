import type { Request } from 'express'
import type { AuthContext } from '../security'
import { getContext } from '../observability/executionContext'
import { requestDeviceUid } from './requestDeviceUid'

/**
 * hz:6ee38407:D1: cada venta y cada cobro que crea una petición del POS de ANDROID o WINDOWS queda con el aparato que la
 * mandó (`createdByDeviceUid`). Antes ninguna lo guardaba: con varias PC y tablets en un negocio no se podía saber qué caja
 * vendió qué.
 *
 * 🔴 No es `terminalId`: ése dice «se cobró en una terminal» y lo leen el efectivo duplicado (su `null` del POS es el comodín), los
 * reembolsos, el origen de la venta y la comanda tardía. Este campo es aparte: sale en las respuestas como un campo nuevo y opcional
 * (las apps ignoran lo que no conocen) y ninguna pantalla lo enseña todavía. Esconderlo con `serverOnlyOmit` dejaba los tipos
 * prometiendo un campo que no llegaba (Codex código r1-r3).
 */

/** El aparato de una petición YA autenticada: sólo un token del POS sin serial de TPV, con el mismo lector que el alta del aparato. */
export function aparatoDelPosDe(auth: Pick<AuthContext, 'origen' | 'terminalSerialNumber'>, req: Request): string | undefined {
  if (auth.origen !== 'POS' || auth.terminalSerialNumber) return undefined
  return requestDeviceUid(req) ?? undefined
}

/** El que anota la extensión ahora: el de la petición en curso, nunca dentro del montaje `/tpv` ni fuera de una petición. */
export function aparatoDeLaPeticion(): string | undefined {
  const ctx = getContext()
  return ctx?.rutaDeLaTpv ? undefined : ctx?.aparatoDelPos
}

type Datos = Record<string, unknown>

/** Pone el aparato en una fila (o en cada fila de un `createMany`) que no lo traiga. Un valor explícito, también `null`, gana. */
export function conAparato<T>(data: T, aparato: string): T {
  const una = (fila: Datos): Datos => (fila.createdByDeviceUid === undefined ? { ...fila, createdByDeviceUid: aparato } : fila)
  if (Array.isArray(data)) return data.map(fila => una(fila as Datos)) as T
  if (data && typeof data === 'object') return una(data as Datos) as T
  return data
}

type Escritura = { args: { data?: unknown }; query: (args: any) => Promise<unknown> }
type Upsert = { args: { create?: unknown }; query: (args: any) => Promise<unknown> }

const anotar = ({ args, query }: Escritura) => {
  const aparato = aparatoDeLaPeticion()
  return query(aparato ? { ...args, data: conAparato(args.data, aparato) } : args)
}
// Un `upsert` sólo anota si CREA: una venta que ya existía (el «ya estaba» de una clave repetida) conserva su aparato.
const anotarUpsert = ({ args, query }: Upsert) => {
  const aparato = aparatoDeLaPeticion()
  return query(aparato ? { ...args, create: conAparato(args.create, aparato) } : args)
}

/**
 * Varias cajas (hz:de3ca3e4:D1): pone en el create de un pago la caja y la hora que `prepararCajaDelCobro` (`cajaDelCobro.ts`) dejó
 * resueltas en el contexto, UNA vez y sólo si el pago es de la misma sucursal. Un valor explícito gana. Sin nada preparado, el pago
 * queda como hoy (principal, sin hora).
 * ponytail: acoplado por contexto al siguiente `payment.create`; si un escritor prepara y no crea, lo preparado lo limpia el
 * siguiente `marcarCobroDeLaPeticion` (cada petición o intento) o lo toma el siguiente create de la sucursal en esa petición.
 */
export function conCobroPreparado<T>(data: T): T {
  const ctx = getContext()
  const p = ctx?.cobroPreparado
  if (!p || !data || typeof data !== 'object' || (data as Datos).venueId !== p.venueId) return data
  ctx.cobroPreparado = undefined
  return { cashRegisterId: p.cashRegisterId, sinCaja: p.sinCaja, horaDelCobro: p.horaDelCobro, ...(data as Datos) } as T
}

const anotarPago = ({ args, query }: Escritura) => anotar({ args: { ...args, data: conCobroPreparado(args.data) }, query })

/**
 * La única pieza que escribe `createdByDeviceUid` (y, en el pago, la caja del cobro). Va ANTES de `extensionCancellableTransactions` en `prismaClient.ts`: esa
 * extensión abre las transacciones con su cliente padre, y así el `tx` de `$transaction(async tx => …)` (el abono de Mesas) también
 * la ve. Las escrituras anidadas (`order.create({ data: { payments: { create } } })`) no pasan por aquí: hoy no hay.
 *
 * Freno del MCP (`prismaExtensionChainGuard`): sus ganchos NO lanzan consultas propias, sólo agregan el dato a los argumentos y
 * llaman a `query(args)`; así una operación de un lote `$transaction([…])` sigue siendo exactamente una.
 */
export const extensionAparatoDelPos = {
  name: 'aparatoDelPos',
  query: {
    order: { create: anotar, createMany: anotar, createManyAndReturn: anotar, upsert: anotarUpsert },
    payment: { create: anotarPago, createMany: anotar, createManyAndReturn: anotar, upsert: anotarUpsert },
  },
} as const
