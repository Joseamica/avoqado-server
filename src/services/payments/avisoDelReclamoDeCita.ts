import { comoSeContesta, importeConMoneda, type Etapa } from '@/services/payments/avisoDelReclamoDeVenta'

export interface DatosDelAvisoDeCita {
  etapa: Etapa
  /** `null`: «Un cliente». */
  nombre: string | null
  palabra: 'anticipo' | 'depósito'
  importeCents: number
  /** Siempre en pesos, aunque el banco reclame en otra moneda. */
  cargoCents: number
  /** Lo que ya se le devolvió de ese cargo, también desde la cuenta de Stripe del negocio. */
  devueltoCents: number
  moneda: string
  /** El negocio ya mandó su respuesta (`under_review`): se manda una sola vez, no se le vuelve a pedir. */
  contestado: boolean
  limite: Date | null
  zona: string | null
  ahora: Date
  /** La nuestra, como estaba antes del reclamo. */
  devolucion: 'PENDING' | 'FAILED' | 'SUCCEEDED' | null
  /** Lo que sus cuentas le descuentan hoy de este pago. */
  descontadoCents: number
  /** Su cuenta ya le descontó este pago. Éste y el siguiente, sólo si fue ESTE reclamo el que dejó la cita en disputa. */
  yaEnSuCuenta: boolean
  /** Todavía no llega: la caja ya no se lo va a descontar. */
  porVenir: boolean
  /** Ganado, y todavía hay que decidir qué se hace con ese dinero. */
  porDecidir: boolean
  /** Otro reclamo del mismo pago ya retiró dinero: de una consulta no se puede decir «todavía no te lo quitan» ni «te quedas con él». */
  retiradoPorOtro: boolean
}

/**
 * ¿El reclamo es por todo? Si no, la cita no cambia y el aviso no habla de ella. 90 %: una comisión no lo hace «por una parte». Lo que ya
 * se devolvió por fuera también cuenta. En otra moneda no se puede comparar con el cargo, que siempre es en MXN: cuenta como por todo.
 */
export const reclamaTodo = (d: Pick<DatosDelAvisoDeCita, 'importeCents' | 'cargoCents' | 'devueltoCents' | 'moneda'>) =>
  d.moneda !== 'MXN' || (d.devueltoCents + d.importeCents) * 10 >= d.cargoCents * 9

const junta = (...partes: Array<string | false>) => partes.filter(Boolean).join(' ')

/** hz:0e9fdf20:D5: lo que leen el DUEÑO y los gerentes cuando un cliente reclama a su banco lo que pagó al reservar. `null`: no se avisa. */
export function avisoDelReclamoDeCita(d: DatosDelAvisoDeCita): { title: string; message: string } | null {
  const quien = d.nombre ?? 'un cliente'
  const alEmpezar = d.nombre ?? 'Un cliente'
  const pesos = importeConMoneda(d.importeCents, d.moneda)
  const cargo = importeConMoneda(d.cargoCents, 'MXN')
  // Contra lo cobrado, no contra lo reclamado: pudo devolver $700 de $1,200 y que le reclamen los otros $500.
  // La nuestra en camino también cuenta en el cargo, y todavía puede fallar.
  const yaDevuelto = d.devolucion !== 'PENDING' && (d.devueltoCents >= d.cargoCents || d.devolucion === 'SUCCEEDED')
  const comprobante = `Tú ya se lo habías devuelto${d.contestado ? '.' : ': mándale al banco ese comprobante.'}`
  const noSalio = 'La devolución que se había pedido no salió: revisa si ya se la regresaste por otra vía.'

  switch (d.etapa) {
    case 'CONSULTA':
      return {
        title: `${alEmpezar} reclamó a su banco los ${pesos} de su ${d.palabra}`,
        message: junta(
          yaDevuelto
            ? comprobante
            : d.devolucion === 'PENDING'
              ? 'Su devolución va en camino.'
              : !d.retiradoPorOtro && 'Todavía no te quitan el dinero.',
          comoSeContesta(d),
          !d.contestado && !d.retiradoPorOtro && `Si no contestas, lo más probable es que te lo quite${yaDevuelto ? ' otra vez' : ''}.`,
          !yaDevuelto &&
            !d.devolucion &&
            !d.retiradoPorOtro &&
            // «Devolver» regresa el pago completo: por una parte, aunque sea casi todo, le haría devolver de más.
            d.moneda === 'MXN' &&
            d.devueltoCents + d.importeCents >= d.cargoCents &&
            'Si prefieres regresárselos, usa «Devolver» en su cita; si ahí no te deja, hazlo desde tu cuenta de Stripe. Así se cierra el reclamo.',
          d.devolucion === 'FAILED' && noSalio,
        ),
      }
    case 'RETIRADO': {
      // Lo que su cuenta sí le descontó, y no más de lo que se llevó el banco.
      const enSuCuenta = importeConMoneda(d.moneda === 'MXN' ? Math.min(d.descontadoCents, d.importeCents) : d.descontadoCents, 'MXN')
      const suCita =
        reclamaTodo(d) &&
        (d.devolucion
          ? 'Ya se había pedido su devolución: no se lo regreses por otro lado.'
          : d.yaEnSuCuenta
            ? `Su cuenta no cambia. Si todavía no le cobras, cóbrale esos ${enSuCuenta} aparte.`
            : d.porVenir && 'Mientras tanto, cóbrale su cita completa: ese pago ya no se descuenta.')
      return {
        title: `El banco te retiró los ${pesos} del ${d.palabra} de ${quien}`,
        message: junta(
          `${alEmpezar} reclamó ese pago.`,
          comoSeContesta(d),
          'Si te da la razón, el dinero regresa.',
          yaDevuelto ? comprobante : suCita,
        ),
      }
    }
    case 'PERDIDO':
      return {
        title: `El banco le regresó los ${pesos} a ${quien}`,
        message: junta(
          'Ese dinero ya no regresa.',
          yaDevuelto && 'Ya se lo habías devuelto: lo recibió dos veces.',
          !yaDevuelto &&
            !reclamaTodo(d) &&
            `En total le han regresado ${importeConMoneda(d.devueltoCents + d.importeCents, d.moneda)} de los ${cargo} que pagó.`,
          !yaDevuelto &&
            (d.devolucion
              ? 'Ya se había pedido su devolución: revisa si también la recibió.'
              : 'Si ya recibió su servicio y no se lo cobraste completo, acuerda con el cliente cómo te lo paga.'),
        ),
      }
    case 'GANADO':
      return {
        title: `Recuperaste los ${pesos} del ${d.palabra} de ${quien}`,
        message: junta(
          'El banco te dio la razón y el dinero regresa a tu cuenta.',
          // A la ficha sólo si ahí se decide: con una parte ya descontada, «Devolver» regresa el pago completo y cancela su cuenta.
          d.porDecidir &&
            (d.devolucion === 'FAILED'
              ? noSalio
              : d.descontadoCents > 0
                ? junta(
                    d.descontadoCents < d.cargoCents &&
                      `Su cuenta sólo le descontó ${importeConMoneda(d.descontadoCents, 'MXN')} de los ${cargo}: revisa si le debes la diferencia.`,
                    'Si mientras tanto se lo cobraste aparte, regrésale justo eso.',
                  )
                : 'Abre su cita y decide qué se hace con él.'),
          d.devolucion === 'PENDING' && 'Seguimos con la devolución que ya se había pedido.',
        ),
      }
    case 'CONSULTA_CERRADA':
      return {
        title: `El banco cerró el reclamo de ${quien}`,
        message: yaDevuelto
          ? `Ya le regresaste los ${cargo}${d.retiradoPorOtro ? '.' : ': no tienes que hacer nada.'}`
          : junta(
              d.devueltoCents > 0 || d.devolucion || d.retiradoPorOtro
                ? 'Por esta consulta no te quitan dinero.'
                : `Te quedas con los ${pesos}.`,
              // Una devolución que no salió hay que hacerla por otra vía, y al otro reclamo hay que contestarle.
              d.devolucion !== 'FAILED' && !d.retiradoPorOtro && 'No tienes que hacer nada.',
            ),
      }
    case 'REVISAR':
      return null
  }
}
