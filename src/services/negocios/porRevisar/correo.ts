/** «Para revisar» en el correo de la mañana (hz:fefe1a4f:D11): qué se lee y el bloque que va arriba de las ventas. */
import { FRONTEND_URL } from '@/config/env'
import { escapeHtml } from '@/controllers/public/publicHtml'
import { TOPE_DE_SUCURSALES } from '@/services/negocios/panelDeNegocios.service'
import { juntarPorRevisar, leerPorRevisar, type AvisoPorRevisar, type LoLeido } from '@/services/negocios/porRevisar'
import { frasePorRevisar } from '@/services/negocios/porRevisar/frases'
import type { SucursalDelPanel } from '@/services/negocios/sucursalesDelDueno'
import type { Destinatario } from '@/services/notifications/resumenDiario'

export interface BloqueParaRevisar {
  hayAvisos: boolean
  /** Algo de esta persona no se pudo leer, y vale la pena releerlo. */
  aMedias: boolean
  html: string
  text: string
}

export const NADA_QUE_REVISAR: BloqueParaRevisar = { hayAvisos: false, aMedias: false, html: '', text: '' }

const DEL_CORREO: AvisoPorRevisar['type'][] = ['VOIDS', 'REFUNDS', 'CASH_SHORT_AGAIN', 'CASH_SHORT_BY_FLOAT']

/** Lo de todas las personas de la corrida. Con `antes`, sólo lo que aquella vez no se pudo leer; lo que sí, se queda. */
export async function leerParaElCorreo(sucursales: SucursalDelPanel[], T: Date, antes?: LoLeido): Promise<LoLeido> {
  const ids = sucursales.map(s => s.id)
  const falta = { sales: new Set(antes?.sinLeer.sales ?? ids), cash: new Set(antes?.sinLeer.cash ?? ids) }
  const porLeer = sucursales.filter(s => falta.sales.has(s.id) || falta.cash.has(s.id))
  const todo: LoLeido = {
    avisos: [...(antes?.avisos ?? [])],
    sinLeer: { sales: [], cash: [], stock: [] },
    sinPlan: { sales: [], cash: [] },
  }
  for (let i = 0; i < porLeer.length; i += TOPE_DE_SUCURSALES) {
    const { avisos, sinLeer } = await leerPorRevisar(porLeer.slice(i, i + TOPE_DE_SUCURSALES), T)
    // Aquí y no al pintar: `juntarPorRevisar` corta a 100, y lo que el correo no usa dejaría corta la cuenta.
    todo.avisos.push(...avisos.filter(a => DEL_CORREO.includes(a.type) && falta['staffId' in a ? 'sales' : 'cash'].has(a.venueId)))
    for (const grupo of ['sales', 'cash'] as const) todo.sinLeer[grupo].push(...sinLeer[grupo].filter(id => falta[grupo].has(id)))
  }
  return todo
}

/** Dónde se revisa. Sin el permiso de esa página no hay liga: el panel le cerraría la puerta. */
function ligaDe(aviso: AvisoPorRevisar, slug: string, puede: Destinatario['puede']): string | null {
  const panel = `${FRONTEND_URL}/venues/${encodeURIComponent(slug)}`
  if ('sessionId' in aviso) {
    return puede('shifts:read', aviso.venueId) ? `${panel}/shifts?sesion=${encodeURIComponent(aviso.sessionId)}` : null
  }
  // Un descuento de mostrador o una cortesía dada como descuento no dejan renglón en Actividad. Esa página pide lo mismo que ver el aviso.
  if ('kinds' in aviso && aviso.kinds && aviso.kinds.cancelled + aviso.kinds.voided === 0) return `${panel}/reports/discounts`
  if (!('activity' in aviso) || !aviso.activity) return null
  const persona = aviso.staffId ? `&persona=${encodeURIComponent(aviso.staffId)}` : ''
  return `${panel}/settings/activity-log?dia=${encodeURIComponent(aviso.day)}${persona}`
}

/** El mismo bloque en los tres correos; vacío si no hay nada que decir. */
export function bloqueParaRevisar(
  leido: LoLeido,
  { sucursales, esDuenoDeTodas, puede, permisosSinLeer }: Omit<Destinatario, 'staffId' | 'email' | 'esSuNegocio'>,
): BloqueParaRevisar {
  const { items, total, unread } = juntarPorRevisar(leido, sucursales, puede)
  const deVarias = sucursales.length > 1
  // Sólo el dueño de varias tiene un panel donde ver el resto junto.
  const conPanel = deVarias && esDuenoDeTodas
  const tope = conPanel ? 3 : 10
  const renglones = items.slice(0, tope).map(aviso => {
    const { name, slug, currency } = sucursales.find(s => s.id === aviso.venueId)!
    return { texto: frasePorRevisar(aviso, currency, deVarias ? name : undefined), liga: ligaDe(aviso, slug, puede) }
  })
  const sinLeer = [
    ...(permisosSinLeer || unread.includes('sales') ? ['las cancelaciones', 'los reembolsos'] : []),
    ...(permisosSinLeer || unread.includes('cash') ? ['la caja'] : []),
  ]
  const notas = [
    ...(total > tope ? [`Y ${total - tope} más${conPanel ? ' en tu panel' : ''}.`] : []),
    ...(sinLeer.length > 0 ? [`No pudimos revisar ${sinLeer.join(', ').replace(/, ([^,]+)$/, ' ni $1')} de ayer.`] : []),
  ]
  if (renglones.length + notas.length === 0) return NADA_QUE_REVISAR

  const verDetalle = (liga: string) =>
    ` <a href="${escapeHtml(liga)}" style="color: #1a73e8; text-decoration: none; white-space: nowrap;">Ver detalle</a>`
  return {
    hayAvisos: total > 0,
    aMedias: unread.includes('sales') || unread.includes('cash'),
    html: `
    <div style="border: 1px solid #f59e0b; border-radius: 8px; background-color: #fffbeb; padding: 16px; margin: 0 0 24px 0; font-size: 14px; color: #000; overflow-wrap: anywhere;">
      <strong>Para revisar</strong>${[
        ...renglones.map(({ texto, liga }) => `${escapeHtml(texto)}${liga ? verDetalle(liga) : ''}`),
        ...notas.map(escapeHtml),
      ]
        .map(renglon => `\n      <div style="margin-top: 8px;">${renglon}</div>`)
        .join('')}
    </div>`,
    text: ['Para revisar', ...renglones.map(({ texto, liga }) => `- ${texto}${liga ? `\n  ${liga}` : ''}`), ...notas].join('\n'),
  }
}
