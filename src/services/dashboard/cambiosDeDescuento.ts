/**
 * Qué cambió en un descuento o un cupón, para la Bitácora: «Cambios: Valor: 10 % → 50 %» (hz:2eb4740a:D3). Lo usan el panel y la tableta.
 *
 * - Compara la fila leída con la que quedó, y sólo en los campos que trae el cambio: lo que otra persona movió en medio no se le cuelga a
 *   ésta. Que el «antes» sea el de verdad lo cuida `dondeEscribir`, que protege cada campo de `CAMPOS_ANOTADOS`.
 * - Las llaves (`tipo`, `tope`, `minSpend`…) son las que el panel ya traduce en `activityLog.detailKeys`, y cada cambio va en su propio
 *   objeto porque así los pinta en orden. Prendido, tipo y alcance llevan sólo el valor nuevo, que es lo que el panel sabe traducir; las
 *   fechas van en ISO para que salgan en la hora del negocio, y en `antes`/`despues` (no `from`/`to`): Postgres guarda las llaves de un
 *   JSON de la más corta a la más larga, y con `to` primero se leía «Después: … · Antes: …».
 */
import { formatoPesos } from '@/services/giftCards/giftCardLimits'
import { logAction, LogActionParams } from './activity-log.service'

type Fila = Record<string, unknown>
type Dato = string | boolean | { antes: string | null; despues: string | null }

export const valorDeDescuento = (d: { type?: unknown; value?: unknown }) =>
  d.type === 'FIXED_AMOUNT' ? formatoPesos(Number(d.value)) : `${Number(d.value)} %`

const texto = (v: unknown) => (v === null || v === undefined || v === '' ? '—' : String(v))
const pesos = (v: unknown) => (v === null || v === undefined ? '—' : formatoPesos(Number(v)))
const fecha = (v: unknown) => (v ? new Date(v as Date).toISOString() : null)
// `daysOfWeek`: 0 = domingo; vacío = todos los días.
const DIAS = ['dom', 'lun', 'mar', 'mié', 'jue', 'vie', 'sáb']
const dias = (v: unknown) =>
  [...((v as number[] | null) ?? [])]
    .sort()
    .map(d => DIAS[d])
    .join(', ') || 'todos'

type Compara = (antes: Fila, despues: Fila) => Dato | null

/** «antes → después», o null si se lee igual. */
const flecha =
  (lee: (fila: Fila) => string): Compara =>
  (antes, despues) =>
    lee(antes) === lee(despues) ? null : `${lee(antes)} → ${lee(despues)}`
const soloElNuevo =
  (campo: string, lee: (v: unknown) => string | boolean): Compara =>
  (antes, despues) =>
    antes[campo] === despues[campo] ? null : lee(despues[campo])
const fechas =
  (campo: string): Compara =>
  (filaAntes, filaDespues) => {
    const [antes, despues] = [fecha(filaAntes[campo]), fecha(filaDespues[campo])]
    return antes === despues ? null : { antes, despues }
  }
/** Cuántos eran y cuántos son, sin ids: «2 → 3 (+2 −1)». */
const cuantos =
  (campo: string): Compara =>
  (antes, despues) => {
    const [eran, son] = [antes, despues].map(fila => new Set((fila[campo] as string[] | null) ?? []))
    const entraron = [...son].filter(id => !eran.has(id)).length
    const salieron = [...eran].filter(id => !son.has(id)).length
    if (!entraron && !salieron) return null
    return `${eran.size} → ${son.size} (${[entraron && `+${entraron}`, salieron && `−${salieron}`].filter(Boolean).join(' ')})`
  }

/** [campo, llave que el panel ya traduce, cómo se compara], en el orden en que se lee. */
const ANOTADOS: [string, string, Compara][] = [
  ['name', 'name', flecha(f => texto(f.name))],
  ['code', 'code', flecha(f => texto(f.code))],
  ['active', 'active', soloElNuevo('active', Boolean)],
  ['type', 'tipo', soloElNuevo('type', t => (t === 'COMP' ? 'CORTESIA' : String(t)))],
  ['value', 'value', flecha(valorDeDescuento)],
  ['scope', 'scope', soloElNuevo('scope', String)],
  ['targetItemIds', 'productIds', cuantos('targetItemIds')],
  ['targetCategoryIds', 'categoryIds', cuantos('targetCategoryIds')],
  ['targetModifierIds', 'modifier', cuantos('targetModifierIds')],
  ['targetModifierGroupIds', 'grupo', cuantos('targetModifierGroupIds')],
  ['minPurchaseAmount', 'minSpend', flecha(f => pesos(f.minPurchaseAmount))],
  ['maxDiscountAmount', 'maxAmount', flecha(f => pesos(f.maxDiscountAmount))],
  ['maxTotalUses', 'tope', flecha(f => texto(f.maxTotalUses))],
  ['maxUses', 'tope', flecha(f => texto(f.maxUses))],
  ['maxUsesPerCustomer', 'maxUsesPerCustomer', flecha(f => texto(f.maxUsesPerCustomer))],
  ['validFrom', 'startsAt', fechas('validFrom')],
  ['validUntil', 'endsAt', fechas('validUntil')],
  ['daysOfWeek', 'daysOfWeek', flecha(f => dias(f.daysOfWeek))],
  ['timeFrom', 'timeFrom', flecha(f => texto(f.timeFrom))],
  ['timeUntil', 'timeUntil', flecha(f => texto(f.timeUntil))],
  ['requiresApproval', 'requiresApproval', soloElNuevo('requiresApproval', Boolean)],
  ['isAutomatic', 'isAutomatic', soloElNuevo('isAutomatic', Boolean)],
]
export const CAMPOS_ANOTADOS = ANOTADOS.map(([campo]) => campo)

/** `cambio` es lo que mandó quien edita: un campo que no trae no es suyo. Volverlo cortesía (`type`) también mueve el valor. */
export function cambiosDeDescuento(antes: Fila, despues: Fila, cambio: Fila): Record<string, Dato>[] {
  return ANOTADOS.flatMap(([campo, llave, compara]) => {
    const loTrae = cambio[campo] !== undefined || (campo === 'value' && cambio.type !== undefined)
    const dato = loTrae ? compara(antes, despues) : null
    return dato === null ? [] : [{ [llave]: dato }]
  })
}

/** `logAction` con algo más en su `data`. Se llama `.logAction(` para que `bitacoraDiceQuien` siga viendo quién firma cada asiento. */
const conDatos = (extra: Record<string, unknown>) => ({
  logAction: ({ data, ...asiento }: LogActionParams) =>
    logAction({ ...asiento, data: { ...(data as object), ...extra } as LogActionParams['data'] }),
})

/** Al crear: cuánto descuenta. */
export const conValor = (descuento: { type?: unknown; value?: unknown }) => conDatos({ value: valorDeDescuento(descuento) })

/** Al cambiar: qué cambió. Si se guardó igual, el asiento queda sin `changes`. */
export const conCambios = (antes: Fila, despues: Fila, cambio: object) => {
  const changes = cambiosDeDescuento(antes, despues, cambio as Fila)
  return conDatos(changes.length > 0 ? { changes } : {})
}
