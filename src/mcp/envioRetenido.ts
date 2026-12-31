/**
 * hz:39ee10e9:D9 · Lo que se le dice a quien aplica o descarta algo que mandó el celular de un promotor: qué mandó, de quién es, qué se
 * registra y con qué hora, y al terminar lo que de verdad pasó.
 */
import { formatInTimeZone } from 'date-fns-tz'
import { es } from 'date-fns/locale'
import { enLista } from '@/services/credits/coberturaDelSaldo'
import { formatoPesos } from '@/services/giftCards/giftCardLimits'
import type { resolverRetenido, RetenidoRevisado } from '@/services/tpv/campo/celular/graciaDelCelular.service'
import { resolverHoraDelCelular } from '@/services/tpv/campo/horaDelCelular'

export const aLas = (d: Date | string, tz: string) =>
  formatInTimeZone(new Date(d), tz, "'las' HH:mm 'del' d 'de' MMMM 'de' yyyy", { locale: es })
const cuantas = (n: number, una: string) => `${n} ${n === 1 ? una : `${una}s`}`

/** Si no, se registra con la hora del momento en que se confirme. */
const seAceptaSuHora = ({ mando }: RetenidoRevisado) =>
  resolverHoraDelCelular({ ocurrioAt: mando?.ocurrioAt ? new Date(mando.ocurrioAt) : undefined }, new Date()).origen !== 'SERVIDOR'

/** Qué mandó, en una frase que sirve después de «Se registra» y de «Se descarta». */
function queMando(v: RetenidoRevisado): string {
  const { mando: b, persona, sucursal } = v
  const en = `en ${sucursal.name}`
  const hora = b?.ocurrioAt ? `, a ${aLas(b.ocurrioAt, sucursal.timezone)}` : ''
  if (!b) return `lo que mandó ${persona} desde su celular ${en}, que no se puede leer`
  switch (v.tipo) {
    case 'VENTA':
      return `la venta que ${persona} mandó desde su celular: SIM ${b.serialNumber} por ${formatoPesos(b.precioVisto)} en efectivo${
        b.isPortabilidad ? ', con portabilidad' : ''
      }, ${en}${hora}`
    case 'ENTRADA':
      return `la entrada de ${persona} ${en}${hora}`
    case 'SALIDA':
      return `la salida de ${persona} ${en}${hora}${v.entrada ? `, de su entrada de ${aLas(v.entrada, sucursal.timezone)}` : ''}`
    case 'COMIDA_INICIO':
      return `el inicio de la comida de ${persona} ${en}${hora}${v.entrada ? `, de su entrada de ${aLas(v.entrada, sucursal.timezone)}` : ''}`
    case 'COMIDA_FIN':
      return `el fin de la comida de ${persona} ${en}${hora}`
    case 'CUSTODIA_ACEPTAR':
      return `la respuesta de ${persona}: acepta ${cuantas(b.sims.length, 'SIM')} (${b.sims.map((s: { serialNumber: string }) => s.serialNumber).join(', ')})`
    case 'CUSTODIA_RECHAZAR':
      return `la respuesta de ${persona}: rechaza la SIM ${b.serialNumber}`
    case 'EVIDENCIA': {
      const [numero, portado] = [b.linkingNumber, b.portedNumber]
      return deLaEvidencia(v, [laFoto(b), ...(numero ? [`el número ${numero}`] : []), ...(portado ? [`el número portado ${portado}`] : [])])
    }
  }
}

const laFoto = (b: { photoLabel: string }) => `la foto de ${b.photoLabel === 'Portabilidad' ? 'portabilidad' : 'vinculación'}`
const suVenta = ({ venta }: RetenidoRevisado) => (venta ? ` de la SIM ${venta.sim} por ${formatoPesos(venta.precio)}` : '')
const deLaEvidencia = (v: RetenidoRevisado, que: string[]) =>
  `${enLista(que)} que ${v.persona} mandó desde su celular${v.venta ? `, de la venta${suVenta(v)}` : ''}`

const NO_SE_GUARDA = {
  DISABLED: 'este negocio no lo captura',
  LOCKED_BY_BACKOFFICE: 'el que tiene lo puso la oficina',
  SUPERSEDED_BY_NEWER: 'la venta ya tiene uno más nuevo de ese celular',
  NOT_PORTABILIDAD: 'la venta no es de portabilidad',
} as Record<string, string>

/** La foto entra o reemplaza, y cada número entra, reemplaza o no se guarda según cómo está HOY la venta. */
function laEvidencia(v: RetenidoRevisado): string[] {
  const { mando: b } = v
  const r = v.venta?.revision
  if (r?.status === 'COMPLETED')
    return [`La venta${suVenta(v)} ya se aprobó: lo que ${v.persona} mandó desde su celular no se le agrega. Sólo se marca como aplicado.`]
  const numeros = [
    { cual: 'El número', manda: b.linkingNumber, n: r?.linking },
    { cual: 'El número portado', manda: b.portedNumber, n: r?.ported },
  ].filter(x => x.manda)
  const entran = numeros.filter(({ n }) => !n?.porQueNo && n?.antes !== n?.queda)
  return [
    `Se registra ${deLaEvidencia(v, [laFoto(b), ...entran.map(({ cual, manda }) => `${cual.toLowerCase()} ${manda}`)])}.`,
    ...(r?.reemplaza ? [`Reemplaza ${laFoto(b)} que ya tenía.`] : []),
    ...(b.photoUrls.length > 1 ? [`Mandó ${b.photoUrls.length} fotos: sólo entra la primera.`] : []),
    ...numeros.flatMap(({ cual, manda, n }) =>
      n?.porQueNo
        ? [`${cual} ${manda} no se guarda: ${NO_SE_GUARDA[n.porQueNo]}.`]
        : n?.antes === n?.queda && n
          ? [`${cual} ${n.queda} ya lo tenía.`]
          : n?.antes
            ? [`${cual} cambia de ${n.antes} a ${n.queda}.`]
            : [],
    ),
    ...(r?.status === 'FAILED' ? ['La venta vuelve a la lista por revisar y se borra el motivo por el que se regresó.'] : []),
  ]
}

/** Lo que pasa además de registrarlo, y qué pasa si hoy ya no se puede. */
function queMas(v: RetenidoRevisado): string[] {
  switch (v.tipo) {
    case 'VENTA':
      return [
        'La SIM queda vendida y la venta espera su revisión.',
        `El cobro cuenta hoy para las ventas y las comisiones.${
          seAceptaSuHora(v)
            ? ' La venta conserva la hora de su celular: con ella se calcula la comisión de promotor que puede retirar.'
            : ''
        }`,
        'Si al confirmar ya no se puede (la SIM ya se vendió, ya no la tiene o cambió su precio), no se registra y sigue en Por revisar.',
      ]
    case 'ENTRADA':
      return ['Si ya tiene otra entrada a esa hora, no se registra y sigue en Por revisar.']
    case 'SALIDA':
      return ['Si esa hora ya no es del mismo turno, o el gerente ya corrigió esa salida, sólo se anota y no cambia sus horas.']
    case 'COMIDA_INICIO':
      return [
        'Acaba a los 45 minutos, si no marcó antes su fin o su salida.',
        'Si ya registró otra comida en ese turno, o a esa hora ya había salido, no se registra y sigue en Por revisar.',
      ]
    case 'COMIDA_FIN':
      return ['Si a esa hora ya habían pasado los 45 minutos o ya había salido, sólo se anota y la comida no cambia.']
    case 'CUSTODIA_ACEPTAR':
      return ['Quedan en sus manos; las que ya no estén asignadas a su nombre no se aceptan.']
    case 'CUSTODIA_RECHAZAR':
      return ['Su supervisor tiene que recogerla. Si ya la aceptó o ya no la tiene, no cambia nada y sigue en Por revisar.']
    case 'EVIDENCIA':
      return []
  }
}

export function loQueSeAutoriza(v: RetenidoRevisado, accion: 'APLICAR' | 'DESCARTAR', nota?: string): string {
  const que = queMando(v)
  const Que = que[0].toUpperCase() + que.slice(1)
  const conNota = nota ? [`Nota para la bitácora: «${nota}».`] : []
  if (v.yaHecho)
    return [
      v.tipo === 'EVIDENCIA'
        ? `La venta${suVenta(v)} ya tiene ${laFoto(v.mando)} o una más nueva de ese celular: no se le agrega nada.`
        : `${Que}: eso ya estaba registrado.`,
      ...lasQueFaltan(v.faltan),
      accion === 'APLICAR' ? 'Sólo se marca como aplicado; no se registra otra vez.' : 'No se puede descartar: queda como aplicado.',
      ...conNota,
    ].join(' ')
  if (accion === 'DESCARTAR')
    return [
      `Se descarta ${que}. No se registra nada y ya no se puede recuperar.`,
      'Si resulta que ya estaba registrado, no se descarta: queda como aplicado.',
      ...conNota,
    ].join(' ')
  if (v.tipo === 'EVIDENCIA') return [...laEvidencia(v), ...conNota].join(' ')
  const conHora = ['VENTA', 'ENTRADA', 'SALIDA', 'COMIDA_INICIO', 'COMIDA_FIN'].includes(v.tipo)
  return [
    `Se ${v.aMedias ? 'termina de registrar' : 'registra'} ${que}.`,
    ...(conHora && !seAceptaSuHora(v) ? ['La hora de su celular ya no se acepta: queda con la hora en que confirmes.'] : []),
    ...(v.mando?.ubicacionFalsa ? ['El celular avisó que su ubicación podía ser falsa.'] : []),
    ...queMas(v),
    ...(v.turnoAbierto
      ? [`Tiene abierto el turno de ${aLas(v.turnoAbierto, v.sucursal.timezone)}: si ya es de otro día, se cierra como salida olvidada.`]
      : []),
    ...(v.turnoEnOtraSucursal ? ['Tiene un turno abierto en otra sucursal: si ya es de otro día, se cierra como salida olvidada.'] : []),
    ...conNota,
  ].join(' ')
}

/** De lo que ya estaba registrado, las SIM de las que no consta la respuesta: marcarlo como aplicado no las acepta. */
const lasQueFaltan = (faltan: string[] = []) =>
  faltan.length
    ? [
        faltan.length === 1
          ? `Falta la SIM ${faltan[0]}: no consta que la aceptara.`
          : `Faltan las SIM ${enLista(faltan)}: no consta que las aceptara.`,
      ]
    : []

/** Lo que de verdad pasó, leído de lo que contestó el servicio. */
export function loQuePaso(v: RetenidoRevisado, r: Awaited<ReturnType<typeof resolverRetenido>>): string {
  const hecho = (r.resultado ?? {}) as any
  if (r.estado === 'DESCARTADO')
    return r.repetida ? 'Ese envío ya estaba descartado.' : `Quedó descartado: no se registró nada de ${v.persona}.`
  if (r.yaEstabaHecho) return ['No se descartó: eso ya estaba registrado y quedó como aplicado.', ...lasQueFaltan(hecho.faltan)].join(' ')
  if (r.repetida) return 'Ese envío ya estaba aplicado.'
  if (v.tipo === 'EVIDENCIA' && hecho.recuperado) return 'La venta ya tenía esa foto o una más nueva: no se le agregó nada.'
  if (hecho.recuperado || hecho.recuperadoDeLaBitacora)
    return ['Eso ya estaba registrado: sólo quedó marcado como aplicado.', ...lasQueFaltan(hecho.faltan)].join(' ')
  const tz = v.sucursal.timezone
  switch (v.tipo) {
    case 'VENTA':
      return `Quedó registrada la venta de ${v.persona} por ${formatoPesos(Number(hecho.precio))}. Espera su revisión.`
    case 'ENTRADA':
      return `Quedó registrada la entrada de ${v.persona} a ${aLas(hecho.hora, tz)}.`
    case 'SALIDA':
      return hecho.salidaNoUsada
        ? `La salida de ${v.persona} sólo quedó anotada para revisarla: no cuenta para sus horas.`
        : `Quedó registrada la salida de ${v.persona} a ${aLas(hecho.hora, tz)}: ${hecho.totalHours} horas trabajadas.`
    case 'COMIDA_INICIO':
      return `Quedó registrado el inicio de la comida de ${v.persona} a ${aLas(hecho.hora, tz)}.`
    case 'COMIDA_FIN':
      return `Quedó registrado el fin de la comida de ${v.persona} a ${aLas(hecho.hora, tz)}.`
    case 'CUSTODIA_ACEPTAR': {
      const no = ((hecho.fallidas ?? []) as Array<{ serialNumber: string; message?: string }>).map(f => `${f.serialNumber} (${f.message})`)
      const si = `Quedaron en manos de ${v.persona} ${cuantas(hecho.summary.succeeded, 'SIM')}.`
      return no.length ? `${si} No se aceptaron: ${no.join('; ')}.` : si
    }
    case 'CUSTODIA_RECHAZAR':
      return `Quedó rechazada la SIM ${v.mando.serialNumber}: su supervisor tiene que recogerla.`
    case 'EVIDENCIA': {
      if (hecho.outcome === 'SALE_ALREADY_APPROVED') return 'La venta ya estaba aprobada: no se le agregó nada.'
      const foto =
        hecho.photoOutcome === 'SUPERSEDED_BY_NEWER'
          ? 'La venta ya tenía una foto más nueva: ésta no se agregó.'
          : 'La foto quedó en la venta.'
      const sinGuardar = [
        ['El número', v.mando.linkingNumber, hecho.linkingNumberOutcome],
        ['El número portado', v.mando.portedNumber, hecho.portedNumberOutcome],
      ].filter(([, n, o]) => n && o !== 'APPLIED' && o !== 'UNCHANGED')
      return [foto, ...sinGuardar.map(([cual, n]) => `${cual} ${n} no se guardó.`)].join(' ')
    }
  }
}
