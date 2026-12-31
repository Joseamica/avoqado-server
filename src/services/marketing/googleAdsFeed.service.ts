/**
 * El primer cobro real de un negocio que llegó por un anuncio de Google (hz:9401be1e:D1).
 *
 * Google Ads recoge cada día este CSV (Data Manager › fuente HTTPS) y lo suma a una conversión «importar desde clics». La prueba
 * gratis no cuenta: sólo sale quien YA pagó, con la misma definición de «primer pago» que el aviso a Meta. No hay estado ni tabla:
 * cada lectura vuelve a listar los primeros pagos del plan (suscripción o «Por cobrar»; la compra de una terminal no) de
 * los últimos 90 días y Google descarta los repetidos por `Order ID` (el id de
 * la organización, que no cambia). No lleva nada personal: la marca del clic, la hora, el importe y ese id.
 */
import { Prisma } from '@prisma/client'
import logger from '../../config/logger'
import { registroContableSql } from '../superadmin/registrosDelAlta'
import { primerPagoPorOrganizacion, SIN_DEMO_NI_SUCURSAL_MOVIDA } from './metaConversions.service'

const DAY_MS = 86_400_000
/** La ventana de conversión más larga de Google Ads: un clic de antes ya no se le puede atribuir a un anuncio. */
const VENTANA_MS = 90 * DAY_MS
export const LIMITE = 5_000

export const ENCABEZADO = 'Google Click ID,GBRAID,WBRAID,Conversion Name,Conversion Time,Conversion Value,Conversion Currency,Order ID'
export const NOMBRE_DE_LA_CONVERSION = 'Primer cobro'

/** La marca del clic viene de un alta SIN sesión: sólo pasa con su alfabeto (nada que abra una fórmula o rompa el CSV). */
const marca = (v: unknown) => (typeof v === 'string' && /^[A-Za-z0-9_][A-Za-z0-9_-]*$/.test(v) ? v : '')

export type PrimerCobro = { organizationId: string; eventTime: Date; cents: bigint; currency: string | null; utm: Prisma.JsonValue }

export function csvDeCobros(cobros: PrimerCobro[]): string {
  const filas = cobros.flatMap(c => {
    const utm = (c.utm ?? {}) as Record<string, unknown>
    const [gclid, gbraid, wbraid] = [marca(utm.gclid), marca(utm.gbraid), marca(utm.wbraid)]
    if (!gclid && !gbraid && !wbraid) return []
    const moneda = /^[A-Z]{3}$/.test(c.currency ?? '') ? (c.currency as string) : 'MXN'
    const hora = c.eventTime.toISOString().replace(/\.\d{3}Z$/, 'Z')
    return [[gclid, gbraid, wbraid, NOMBRE_DE_LA_CONVERSION, hora, (Number(c.cents) / 100).toFixed(2), moneda, c.organizationId].join(',')]
  })
  return [ENCABEZADO, ...filas].join('\n') + '\n'
}

export async function archivoDeGoogleAds(now = new Date()): Promise<string> {
  const registro = await registroContableSql({ incluirDemos: true })
  const cobros = await primerPagoPorOrganizacion({
    desde: new Date(now.getTime() - VENTANA_MS),
    filtro: Prisma.sql`${registro}
      AND (NULLIF(op."acquisitionUtm"->>'gclid', '') IS NOT NULL
        OR NULLIF(op."acquisitionUtm"->>'gbraid', '') IS NOT NULL
        OR NULLIF(op."acquisitionUtm"->>'wbraid', '') IS NOT NULL)
      -- El clic es anterior al registro: si pagó más de 90 días después, Google ya lo rechaza.
      AND f.at < o."createdAt" + interval '90 days'
      AND ${SIN_DEMO_NI_SUCURSAL_MOVIDA}`,
    // Los más nuevos primero: si algún día no cupieran, los que faltan son los que Google ya recogió.
    orden: Prisma.sql`f.at DESC, o."id"`,
    limite: LIMITE,
  })
  if (cobros.length === LIMITE) logger.warn(`[Google Ads] El archivo llegó a su tope de ${LIMITE} cobros: los más viejos no salen`)
  return csvDeCobros(cobros)
}
