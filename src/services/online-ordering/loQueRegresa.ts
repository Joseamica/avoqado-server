/**
 * hz:39ee10e9:D9 · lo que un pedido en línea le regresa a quien lo hizo si no llega a venderse, dicho con sus nombres. Sólo lee, y con las
 * mismas selecciones de quien lo devuelve: `convertirBeneficiosEnCortesiaEnTx` y `regresarPaqueteEnTx`.
 */
import type { Prisma } from '@prisma/client'
import { enLista, nombreJunto } from '@/services/credits/coberturaDelSaldo'
import { creditosPorRegresar } from '@/services/credits/paqueteDelPedido'
import { beneficiosPorRegresar } from './cortesiaDeFolio'

export interface LoQueRegresa {
  /** La fila o el saldo de donde sale: con esto se ve después si ya regresó. */
  de: string
  /** «los 200 puntos», «el premio «Café gratis»», «2 créditos de su paquete (Yoga)». */
  que: string
  /** Del paquete: también regresa al devolver completo un pedido ya pagado. */
  esCredito: boolean
  /** Un premio cuya tarjeta perdió sellos (por una devolución): se quita del pedido, pero no queda por usar. */
  sinSellos?: true
}

export async function loQueRegresa(db: Prisma.TransactionClient, cuenta: { venueId: string; orderId: string }): Promise<LoQueRegresa[]> {
  const [filas, creditos] = await Promise.all([beneficiosPorRegresar(db, cuenta), creditosPorRegresar(db, cuenta)])
  const premiosIds = filas.flatMap(f => f.premioId ?? [])
  const [detalles, premios] = await Promise.all([
    filas.length
      ? db.orderDiscount.findMany({
          where: { id: { in: filas.map(f => f.id) }, order: { venueId: cuenta.venueId } },
          select: {
            id: true,
            name: true,
            couponCode: { select: { code: true } },
            loyaltyTransaction: { select: { points: true } },
          },
          take: filas.length,
        })
      : [],
    premiosIds.length
      ? db.stampReward.findMany({
          where: { id: { in: premiosIds }, venueId: cuenta.venueId },
          select: { id: true, rewardLabel: true, stampCard: { select: { stampsEarned: true, stampsRequired: true } } },
          take: premiosIds.length,
        })
      : [],
  ])
  const beneficios = filas.flatMap((f): LoQueRegresa[] => {
    const d = detalles.find(x => x.id === f.id)
    const premio = premios.find(x => x.id === f.premioId)
    const puntos = Math.abs(d?.loyaltyTransaction?.points ?? 0)
    const de = { de: f.id, esCredito: false }
    return [
      ...(puntos ? [{ ...de, que: puntos === 1 ? 'el punto' : `los ${puntos} puntos` }] : []),
      ...(premio
        ? [
            {
              ...de,
              que: `el premio «${premio.rewardLabel}»`,
              ...(premio.stampCard.stampsEarned < premio.stampCard.stampsRequired ? { sinSellos: true as const } : {}),
            },
          ]
        : []),
      ...(d?.couponCode ? [{ ...de, que: `el cupón ${d.couponCode.code}` }] : []),
      ...(!puntos && !premio && !d?.couponCode && d ? [{ ...de, que: `el uso del descuento «${d.name}»` }] : []),
    ]
  })
  return [
    ...beneficios,
    ...creditos.map(c => ({
      de: c.balanceId,
      esCredito: true,
      que: `${c.unidades === 1 ? '1 crédito' : `${c.unidades} créditos`} de su paquete (${nombreJunto(c.clases)})`,
    })),
  ]
}

/** «Ana L. recupera los 200 puntos y el premio «Café gratis» que usó en el pedido.» Vacío si no hay nada que regresar. */
export function fraseDeLoQueRegresa(quien: string, regresa: LoQueRegresa[], verbo: 'recupera' | 'recuperó' = 'recupera'): string {
  const vuelve = regresa.filter(r => !r.sinSellos)
  const sinSellos = regresa.filter(r => r.sinSellos)
  return [
    vuelve.length > 0 && `${quien} ${verbo} ${enLista(vuelve.map(r => r.que))} que usó en el pedido.`,
    ...sinSellos.map(r => `No ${verbo} ${r.que}: a su tarjeta le faltan sellos y vuelve a tenerlo al completarla.`),
  ]
    .filter(Boolean)
    .join(' ')
}
