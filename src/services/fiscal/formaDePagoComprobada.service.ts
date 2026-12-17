/**
 * hz:9509ef76:D2 (founder, 17-dic-2026: «lo que tú consideres bien hecho y basado en regla del mercado»): Rappi, Uber Eats y DiDi Food no
 * dicen si el cliente pagó con crédito o débito, así que su factura sale con 31 «Intermediario pagos» (RMF 2.7.1.37). Si el cliente le
 * enseña al dueño su comprobante, el dueño la comprueba aquí y ESA venta (sólo esa) se factura y se sustituye con 04 o 28. El SAT no da por
 * buena la palabra del comprador (minuta del 11-sep-2025): por eso lo decide el negocio, con su nota, y queda en la bitácora.
 *
 * Único escritor de `Payment.formaPagoComprobada`; su único lector es `formaDeclarada`. NO toca `tenderSatFormaPago`: lo leen los reembolsos
 * (`esCobroConTarjeta`), y un cobro de Rappi no se vuelve «cobro con tarjeta» para devolver dinero.
 */
import { Prisma } from '@prisma/client'
import prisma from '../../utils/prismaClient'
import { bloquearOrdenParaFacturar } from './admisionIva'
import { esCobroDeApp, formaDeclarada, SELECT_CLAVE_SAT } from './formaDePagoGanadora'
import { DONDE_TIMBRE_EN_DUDA } from './timbreEnDuda'

export type ClaveComprobable = '04' | '28' | '31'

const NOMBRE_DE_LA_APP: Record<string, string> = { rappi: 'Rappi', uber_eats: 'Uber Eats', didi_food: 'DiDi Food' }

/** Lo que cobró una app en esta venta: completado y no devolución. */
const COBROS_DE_APP = {
  status: 'COMPLETED' as const,
  type: { not: 'REFUND' as const },
  processor: { in: Object.keys(NOMBRE_DE_LA_APP) },
}
const SELECT_COBRO = {
  id: true,
  method: true,
  processor: true,
  tenderSatFormaPago: true,
  tenderCountsAsCash: true,
  formaPagoComprobada: true,
  tenderType: { select: SELECT_CLAVE_SAT },
} as const

type Lector = Pick<Prisma.TransactionClient, 'payment'>

/** Los cobros de app de la venta (el mayor primero) y la forma con que sale HOY la factura (la de `formaDeclarada`). */
async function cobrosDeApp(db: Lector, venueId: string, orderId: string) {
  const pagos = (
    await db.payment.findMany({
      where: { orderId, venueId, ...COBROS_DE_APP },
      orderBy: [{ amount: 'desc' }, { id: 'asc' }],
      take: 20,
      select: SELECT_COBRO,
    })
  ).filter(p => esCobroDeApp(p.processor))
  if (pagos.length === 0) return null
  return { pagos, app: NOMBRE_DE_LA_APP[pagos[0].processor!] ?? 'la app', clave: formaDeclarada(pagos[0]) ?? '31' }
}

/** Para «Facturar», «Sustituir» y el portal QR: qué forma lleva lo que cobró la app en esta venta. `null` si no la cobró una app. */
export async function formaDeLaApp(venueId: string, orderId: string): Promise<{ app: string; clave: string } | null> {
  const r = await cobrosDeApp(prisma, venueId, orderId)
  return r && { app: r.app, clave: r.clave }
}

export type ResultadoForma =
  | { ok: true; clave: ClaveComprobable; cambio: boolean }
  | { ok: false; code: 'NO_ENCONTRADA' | 'NO_ES_DE_APP' | 'FACTURA_EN_CURSO'; message: string }
  // Codex código r3 #1/#5: con la de ahora, la pantalla se pone al día sin depender de otra consulta y el siguiente «Guardar» compara
  // contra la que se le dijo a la persona.
  | { ok: false; code: 'CAMBIO_EN_OTRA_PANTALLA'; message: string; actual: string }

/**
 * Cambia la forma de lo que cobró la app en una venta. `anterior` es la forma que la persona VIO (la efectiva): si otra pantalla la cambió
 * mientras tanto, no se pisa. Se guarda la clave tal cual, también la 31 (Codex plan r1 #1: si el dueño puso otra forma en su tipo de pago
 * «Rappi», regresar a «nada» no sería 31).
 *
 * Bajo el MISMO candado de la orden que toma la emisión (`bloquearOrdenParaFacturar`): con una factura de la venta timbrándose o en duda no
 * se cambia (saldría con la forma vieja diciendo la nueva; Codex plan r1 #4). Con una factura YA timbrada sí: el dueño la sustituye.
 */
export async function confirmarFormaDePago(params: {
  venueId: string
  orderId: string
  clave: ClaveComprobable
  /** La forma que la persona vio (la efectiva; puede ser otra clave si el dueño la puso en su tipo de pago). */
  anterior: string
  nota: string
  staffId: string | null
}): Promise<ResultadoForma> {
  const { venueId, orderId, clave, anterior, nota, staffId } = params
  return prisma.$transaction(async tx => {
    const orden = await bloquearOrdenParaFacturar(tx, orderId)
    if (!orden || orden.venueId !== venueId) {
      return { ok: false, code: 'NO_ENCONTRADA', message: 'Esta venta no existe o no es de este negocio.' } as const
    }
    const cobros = await cobrosDeApp(tx, venueId, orderId)
    if (!cobros) {
      return {
        ok: false,
        code: 'NO_ES_DE_APP',
        message: 'Esta venta no se cobró en Rappi, Uber Eats ni DiDi Food: su forma de pago es la de su cobro.',
      } as const
    }
    // Ya está como se pide (un doble clic, o dos personas eligiendo lo mismo): listo, sin otra bitácora.
    if (cobros.clave === clave) return { ok: true, clave, cambio: false } as const
    if (cobros.clave !== anterior) {
      return {
        ok: false,
        code: 'CAMBIO_EN_OTRA_PANTALLA',
        actual: cobros.clave,
        message:
          'Alguien más cambió la forma de pago de esta venta mientras la veías. Arriba ya sale la de ahora: revísala antes de guardar otra vez.',
      } as const
    }
    // La de la venta, o una global que la trae en su manifiesto (Codex código r1 #2): la global la captura bajo este mismo candado de la
    // orden y luego timbra fuera de él, así que mientras se timbra (o queda en duda) cambiarla diría «sale con 28» de algo que sale con 31.
    // La global puede ser de otro negocio de la organización (el emisor), por eso esa rama no filtra por `venueId`.
    const enCurso = await tx.cfdi.findFirst({
      where: {
        type: 'INGRESO',
        AND: [
          { OR: [{ status: 'STAMPING' }, DONDE_TIMBRE_EN_DUDA] },
          {
            OR: [
              { venueId, orderId, isGlobal: false },
              { isGlobal: true, manifiestoGlobal: { some: { orderId } } },
            ],
          },
        ],
      },
      select: { isGlobal: true },
    })
    if (enCurso) {
      return {
        ok: false,
        code: 'FACTURA_EN_CURSO',
        message: enCurso.isGlobal
          ? 'La factura global que incluye esta venta se está timbrando. Espera a que termine y vuelve a intentarlo.'
          : 'La factura de esta venta se está timbrando. Espera a que termine; si sale con la forma que no es, sustitúyela y cámbiala ahí.',
      } as const
    }
    const ids = cobros.pagos.map(p => p.id)
    await tx.payment.updateMany({ where: { id: { in: ids }, venueId }, data: { formaPagoComprobada: clave } })
    await tx.activityLog.create({
      data: {
        action: 'PAYMENT_SAT_FORMA_CONFIRMED',
        entity: 'Order',
        entityId: orderId,
        staffId,
        venueId,
        data: { anterior, nueva: clave, nota, app: cobros.app, pagos: ids },
      },
    })
    return { ok: true, clave, cambio: true } as const
  })
}
