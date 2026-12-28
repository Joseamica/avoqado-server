/**
 * Permisos 4d-2 (hz:a3cf9914:D28): las llaves del PIN del gerente para atender pedidos en línea desde la TPV. Atan la autorización
 * a ESE folio (o guardado) y ESA acción; la de «Ya llegó», además, al tope y a los beneficios que se quitan (ajuste 6). El mismo texto
 * exacto lo arma la TPV (`LlavesDeAutorizacion.kt`).
 */
import { Prisma } from '@prisma/client'

// Permisos 4e-1 (hz:1c2e2347:D7): «Aceptar» y «Rechazar» del POS también se autorizan atados a ESE pedido y ESA acción. Shake al salir
// (hz:a5bfc2b4:D1): «Preparar ya» lleva la suya, para que un PIN dado para aceptar no lo adelante.
// hz:be9ff982:D1: «Ya llegó» de uno ya pagado con tarjeta: su llave no lleva total ni beneficios, porque no se cobra nada.
export type AccionDeFolio = 'listo' | 'entregado' | 'cancelar' | 'aceptar' | 'rechazar' | 'preparar' | 'ya-llego'

export const llaveDeFolio = (accion: AccionDeFolio, orderId: string) => `pedido-en-linea:${accion}:${orderId}`

export const llaveDeGuardado = (guardadoId: string) => `pedido-guardado:cancelar:${guardadoId}`

/** `t<centavos>` o `t-` (sin total aceptado: el del guardado); `q<beneficios ordenados, sin repetir, con «+»>` o `q-`. */
export function llaveDeYaLlego(guardadoId: string, totalAceptado?: string, quitar?: string[]): string {
  const t = totalAceptado === undefined ? '-' : new Prisma.Decimal(totalAceptado).mul(100).toFixed(0)
  const q = [...new Set(quitar ?? [])].sort().join('+') || '-'
  return `pedido-guardado:ya-llego:${guardadoId}:t${t}:q${q}`
}

const LLAVE =
  /^(?:pedido-en-linea:(listo|entregado|cancelar|aceptar|rechazar|preparar|ya-llego):([A-Za-z0-9]{8,64})|pedido-guardado:(cancelar):([A-Za-z0-9]{8,64})|pedido-guardado:(ya-llego):([A-Za-z0-9]{8,64}):t(?:\d{1,12}|-):q(?:(?:CUPON|PREMIO|PUNTOS)(?:\+(?:CUPON|PREMIO|PUNTOS)){0,2}|-))$/

/** La misma forma que acepta el emisor del PIN (`permissionOverride.mobile.schema.ts`). */
export const FORMA_DE_LLAVE_DE_PEDIDO = LLAVE.source.slice(1, -1)

export function leerLlaveDePedido(llave: string): { tipo: 'folio' | 'guardado' | 'ya-llego'; accion: string; id: string } | null {
  const m = LLAVE.exec(llave)
  if (!m) return null
  if (m[1]) return { tipo: 'folio', accion: m[1], id: m[2] }
  if (m[3]) return { tipo: 'guardado', accion: m[3], id: m[4] }
  return { tipo: 'ya-llego', accion: m[5], id: m[6] }
}
