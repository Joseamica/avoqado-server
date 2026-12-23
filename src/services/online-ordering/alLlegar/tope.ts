import { OnlineOrderChargeStatus, OnlineOrderStatus, Prisma } from '@prisma/client'
import { ConflictError } from '@/errors/AppError'
import { MAX_AL_LLEGAR_PER_PHONE, MAX_AL_LLEGAR_PER_VENUE, borradoresNadieWhere } from '../constants'
import { guardadoNormalVivoWhere } from './vivo'

/** La clienta: su ficha y, si lo probó, su teléfono canónico. Lo suyo cuenta por cualquiera de los dos. */
export interface ClientaDelTope {
  customerId: string | null
  telefono: string | null
}

/**
 * hz:be9ff982:D1: UN solo cálculo del tope «al llegar», para sus dos escritores (guardar y pagar en caja, o pagar con tarjeta al pedir).
 * Bajo el candado de admisión (lo toma quien llama). Cada intento cuenta una vez:
 *  - el guardado normal vivo;
 *  - el borrador de tarjeta «al llegar» sin resolver, también con su página de Stripe vencida (Stripe todavía puede confirmarlo);
 *  - ya confirmado, su pedido en espera SIN vencer, con cualquier cargo salvo liberado o fallido.
 * Los de la salida de una clase (hz:a5bfc2b4:D1) no entran: su tope es el de la barra. Aparte y además, el de cobros sin resolver de D661
 * (`admitirTarjetaEnNadie`).
 */
export async function cuentaDelTopeAlLlegar(
  tx: Prisma.TransactionClient,
  venueId: string,
  { customerId, telefono }: ClientaDelTope,
  now: Date,
): Promise<{ sucursal: number; clienta: number }> {
  const guardados = guardadoNormalVivoWhere(venueId, now)
  const borradores: Prisma.OnlineOrderChargeWhereInput = {
    ...borradoresNadieWhere(venueId),
    request: { path: ['alLlegar', 'valeHasta'], not: Prisma.AnyNull },
  }
  const pagados: Prisma.OnlineOrderWhereInput = {
    venueId,
    status: OnlineOrderStatus.AWAITING_ARRIVAL,
    salidaDeReservaId: null,
    pickupDeadlineAt: { gt: now },
    charge: { status: { notIn: [OnlineOrderChargeStatus.RELEASED, OnlineOrderChargeStatus.CAPTURE_FAILED] } },
  }
  /** Sin ficha ni teléfono, un `OR` vacío: nada es suyo. */
  const suyo = <T>(porFicha: (id: string) => T, porTelefono: (t: string) => T): T[] => [
    ...(customerId ? [porFicha(customerId)] : []),
    ...(telefono ? [porTelefono(telefono)] : []),
  ]
  const contar = async (g: Prisma.OnlineOrderGuardadoWhereInput, b: Prisma.OnlineOrderChargeWhereInput, p: Prisma.OnlineOrderWhereInput) =>
    (await tx.onlineOrderGuardado.count({ where: g })) +
    (await tx.onlineOrderCharge.count({ where: b })) +
    (await tx.onlineOrder.count({ where: p }))
  return {
    sucursal: await contar(guardados, borradores, pagados),
    clienta: await contar(
      {
        ...guardados,
        OR: suyo<Prisma.OnlineOrderGuardadoWhereInput>(
          id => ({ customerId: id }),
          t => ({ verifiedPhone: t }),
        ),
      },
      {
        // `borradores` ya trae su propio `OR`.
        AND: [
          borradores,
          {
            OR: suyo<Prisma.OnlineOrderChargeWhereInput>(
              id => ({ request: { path: ['customerId'], equals: id } }),
              t => ({ request: { path: ['telefonoVerificado'], equals: t } }),
            ),
          },
        ],
      },
      {
        ...pagados,
        order: {
          OR: suyo<Prisma.OrderWhereInput>(
            id => ({ customerId: id }),
            t => ({ customerPhone: t }),
          ),
        },
      },
    ),
  }
}

/** ¿Cabe uno más? Los dos escritores contestan lo mismo: 3 por clienta y 60 por sucursal. */
export async function exigirLugarAlLlegar(
  tx: Prisma.TransactionClient,
  venueId: string,
  clienta: ClientaDelTope,
  now: Date,
): Promise<void> {
  const cuenta = await cuentaDelTopeAlLlegar(tx, venueId, clienta, now)
  if (cuenta.clienta >= MAX_AL_LLEGAR_PER_PHONE) {
    throw new ConflictError('Ya tienes pedidos guardados en este negocio.', 'TOO_MANY_PENDING_ORDERS')
  }
  if (cuenta.sucursal >= MAX_AL_LLEGAR_PER_VENUE) {
    throw new ConflictError('Hay muchos pedidos esperando en este negocio. Pide directo en caja.', 'TOO_MANY_UNPAID_FOLIOS')
  }
}
