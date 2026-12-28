import { Prisma } from '@prisma/client'
import { enPesos } from '@/services/reservation/preguntaDelAnticipo'
import { zonaValida } from '@/utils/datetime'

/** En qué va un reclamo al banco, según el estado de Stripe. `REVISAR`: uno que no decide nada solo (`prevented`, `appeal_*` o nuevo). */
export type Etapa = 'CONSULTA' | 'RETIRADO' | 'GANADO' | 'PERDIDO' | 'CONSULTA_CERRADA' | 'REVISAR'
const ETAPAS: Record<string, Etapa> = {
  warning_needs_response: 'CONSULTA',
  warning_under_review: 'CONSULTA',
  needs_response: 'RETIRADO',
  under_review: 'RETIRADO',
  won: 'GANADO',
  lost: 'PERDIDO',
  warning_closed: 'CONSULTA_CERRADA',
}
export const etapaDelReclamo = (estado: string): Etapa => ETAPAS[estado] ?? 'REVISAR'

export interface DatosDelAviso {
  etapa: Etapa
  /** Nombre, teléfono o correo de la ficha: con lo que se busca la compra. No siempre es quien reclamó (pudo pagar otra persona). */
  quien: string | null
  /** `nombre`: del paquete, folio del pedido o título de la liga. */
  venta: { tipo: 'PAQUETE' | 'PEDIDO' | 'PAGO'; nombre: string | null }
  importeCents: number
  moneda: string
  cargoCents: number
  /** Lo que ya se le devolvió de ese cargo, también desde la cuenta de Stripe del negocio. */
  devueltoCents: number
  /** El negocio ya mandó su respuesta (`under_review`): se manda una sola vez, no se le vuelve a pedir. */
  contestado: boolean
  limite: Date | null
  /** Lo que todavía puede usar de su paquete; `null` si ya nada. */
  saldo: { restantes: number; ilimitado: boolean; unidad: 'clases' | 'créditos'; vence: Date | null } | null
  /** Una liga de pago: lo reembolsado que Avoqado todavía no tiene anotado. */
  porRegistrarCents?: number
  zona: string | null
  ahora: Date
}

export const importeConMoneda = (cents: number, moneda: string) =>
  enPesos(new Prisma.Decimal(cents).div(100)) + (moneda === 'MXN' ? '' : ` ${moneda}`)
const diaDelNegocio = (f: Date, zona: string | null) =>
  f.toLocaleDateString('es-MX', { day: 'numeric', month: 'long', timeZone: zonaValida(zona) })

const CORREO = 'el enlace llegó al correo con el que activaste tus cobros en línea.'
/** Contestarle al banco, y hasta cuándo. También en el aviso de una cita (`avisoDelReclamoDeCita.ts`). */
export const comoSeContesta = (d: Pick<DatosDelAviso, 'contestado' | 'limite' | 'zona' | 'ahora'>) =>
  d.contestado
    ? 'Ya contestaste: el banco lo está revisando.'
    : d.limite && d.limite > d.ahora
      ? `Contéstale al banco antes del ${diaDelNegocio(d.limite, d.zona)}: ${CORREO}`
      : `Revisa si todavía se puede contestar: ${CORREO}`

/**
 * Lo que comparten este aviso y el de un reembolso hecho desde el Stripe del negocio (`avisoDeDevolucionDeVenta.ts`): cómo se nombra la
 * venta, qué le queda por usar y dónde se arregla en el panel.
 */
export function piezasDelAviso(d: Pick<DatosDelAviso, 'quien' | 'venta' | 'moneda' | 'saldo' | 'zona' | 'porRegistrarCents'>) {
  const dinero = (cents: number) => importeConMoneda(cents, d.moneda)
  const { tipo, nombre } = d.venta
  const cosa =
    tipo === 'PAQUETE'
      ? `del paquete «${nombre}»`
      : tipo === 'PEDIDO'
        ? `del pedido en línea #${nombre}`
        : nombre
          ? `de «${nombre}»`
          : 'de un pago en línea'
  const s = d.saldo
  const una = s?.restantes === 1
  const queda = s && `Le queda${una ? '' : 'n'} ${s.restantes} ${una ? s.unidad.slice(0, -1) : s.unidad}`
  const las = s && `l${s.unidad === 'clases' && !s.ilimitado ? 'a' : 'o'}${una || s.ilimitado ? '' : 's'}`
  const leQueda = s?.ilimitado ? 'Todavía puede usar su paquete' : queda
  const busca = `busca ${d.quien ? `«${d.quien}»` : 'su compra'} en Paquetes de Créditos › Compras`
  return {
    dinero,
    deQue: d.quien ? `${cosa} de ${d.quien}` : cosa,
    queda,
    las,
    /** Le quita TODO lo que le queda: sólo cuando ya se le regresó todo su dinero. */
    quitar: (yaLoTiene: string) =>
      s &&
      `${leQueda}: para quitárse${las}, ${busca}${s.vence ? ` (vence el ${diaDelNegocio(s.vence, d.zona)})` : ''} y toca «Reembolsar». No le regreses dinero aunque esa ventana te lo pida: ${yaLoTiene}. Lo que ya reservó sigue en pie.`,
    /** Sólo recibió una parte: el DUEÑO decide cuántas. Un ilimitado no se puede ajustar. */
    descontar:
      s &&
      `${leQueda}: ${
        s.ilimitado
          ? 'acuerda con el cliente cómo queda.'
          : `si quieres descontarle algo, ${busca}, abre su compra y toca «Ajustar Balance».`
      }`,
    /**
     * Una liga de pago: Avoqado no cambia la venta; anotarlo ahí es lo que descuenta sus reportes. El importe va como se teclea: el panel
     * lee «1,200» como $1.20 (hz:866db0a4:D3).
     */
    registrar: d.porRegistrarCents
      ? `En Avoqado la venta sigue igual. Para que tus reportes descuenten el reembolso, abre el pago en Ventas › Transacciones, toca ⋯ › «Emitir reembolso» › «Reembolsos por importe» y anota ahí ${(d.porRegistrarCents / 100).toFixed(d.porRegistrarCents % 100 ? 2 : 0)}; no le regreses el dinero otra vez.`
      : null,
    junta: (...partes: Array<string | null | false>) => partes.filter(Boolean).join(' '),
  }
}

/**
 * hz:0e9fdf20:D7: lo que lee el DUEÑO en la campanita. Avoqado sólo dice cuántas clases quedan; no las quita, porque mientras el banco
 * decide el negocio puede ganar. Dice dónde quitarlas cuando la clienta ya tiene TODO su dinero (se perdió o el negocio lo devolvió); si
 * sólo tiene una parte, el DUEÑO decide cuántas.
 */
export function avisoDelReclamoDeVenta(d: DatosDelAviso): { title: string; message: string } | null {
  const { dinero, deQue, queda, las, descontar, registrar, junta, ...piezas } = piezasDelAviso(d)
  const quitar = piezas.quitar('ya lo tiene')
  const pesos = dinero(d.importeCents)
  // Contra lo cobrado, no contra lo reclamado: pudo devolver $700 de $1,200 y que le reclamen los otros $500.
  const cargo = dinero(d.cargoCents)
  const yaDevuelto = d.devueltoCents >= d.cargoCents
  const devolvioParte = !yaDevuelto && d.devueltoCents > 0 && `De los ${cargo} que cobraste ya le devolviste ${dinero(d.devueltoCents)}.`
  const contesta = comoSeContesta(d)
  const comprobante = yaDevuelto && `Tú ya se lo habías devuelto${d.contestado ? '.' : ': mándale al banco ese comprobante.'}`

  const s = d.saldo
  const usa = !s
    ? null
    : s.ilimitado
      ? 'Puede seguir usando su paquete mientras el banco decide.'
      : `${queda}: puede seguir usándo${las} mientras el banco decide.`

  switch (d.etapa) {
    case 'CONSULTA':
      return {
        title: `Reclamaron al banco los ${pesos} ${deQue}`,
        message: junta(
          yaDevuelto ? comprobante : 'Todavía no te quitan el dinero.',
          contesta,
          !d.contestado && `Si no contestas, lo más probable es que te lo quite${yaDevuelto ? ' otra vez' : ''}.`,
          devolvioParte,
          yaDevuelto ? quitar : usa,
        ),
      }
    case 'RETIRADO':
      return {
        title: `El banco te retiró los ${pesos} ${deQue}`,
        message: junta(contesta, 'Si te da la razón, el dinero regresa.', comprobante || devolvioParte, yaDevuelto ? quitar : usa),
      }
    case 'PERDIDO': {
      const regresado = d.devueltoCents + d.importeCents
      const queHacer = !s
        ? 'Si ya recibió lo que compró, acuerda con el cliente cómo te lo paga.'
        : regresado >= d.cargoCents
          ? quitar
          : `En total le han regresado ${dinero(regresado)} de los ${cargo} que pagó. ${descontar}`
      return { title: `El banco le regresó al cliente los ${pesos} ${deQue}`, message: junta('Ese dinero ya no regresa.', queHacer) }
    }
    case 'GANADO':
      return { title: `Recuperaste los ${pesos} ${deQue}`, message: 'El banco te dio la razón y el dinero regresa a tu cuenta.' }
    case 'CONSULTA_CERRADA':
      return {
        title: `El banco cerró el reclamo ${deQue}`,
        message: yaDevuelto
          ? junta(`Ya le regresaste los ${cargo}.`, quitar ?? registrar ?? 'No tienes que hacer nada.')
          : devolvioParte
            ? `${devolvioParte} El resto se queda contigo.`
            : 'Te quedas con el dinero. No tienes que hacer nada.',
      }
    case 'REVISAR':
      return null
  }
}
