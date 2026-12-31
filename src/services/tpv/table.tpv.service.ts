import { rechazarSiCuentaAnuladaEnTx } from '../shared/cuentaCancelada'
import { cobrosQueNoVuelvenEnTx } from '../shared/cargoPorRenglones'
import type { HttpEnvelope } from '../mobile/http-operation.mobile.service'
import { lockTableOrderScope, tableSelect, type LockedTableScope, type TableRow } from '../shared/tableOrderLock'
import { TableStatus, TableShape, Order, PaymentStatus, Prisma } from '@prisma/client'
import logger from '../../config/logger'
import { BadRequestError, ForbiddenError, NotFoundError } from '../../errors/AppError'
import prisma from '../../utils/prismaClient'
import socketManager from '../../communication/sockets'
import { SocketEventType } from '../../communication/sockets/types'
import { assertVenueSalesEnabled } from '../venueSalesGuard'
import { logAction } from '../dashboard/activity-log.service'
import { turnoAbiertoDeLaCaja } from '../shared/turnoDeCaja'
import { cajaDeLaPeticion } from '../shared/cajaDelAparato'
import { cajaDelCobroDeLaPeticion } from '../shared/cajaDelCobro'
import { ORDER_LOCK_WAIT_BUDGET, lockExistingOrderForPayment, turnoDeLaOrdenQueNace, ventaDeLaColaEnTx } from '../shared/paymentShiftClaim'
import { ESTADOS_FUERA_DE_LA_MESA, esCuentaVivaSinPagar } from '../shared/cuentaEnLaMesa'
import { exigirQueNoSeaDeEncargo } from '../shared/cuentaDeEncargo'
import { PAGO_PARA_SALDO_SELECT } from '../shared/orderBalance'
import { ESTADOS_DE_PAGO_DEL_RESTANTE } from './restanteDeLaMesa'
import { tarjetaDeLaCuenta } from './tarjetaDeLaCuenta'
import { asegurarFichasLibres, cederNumeroDeFicha, comensalesParaLaApp, rechazarSiEsFicha } from './fichas.service'
import { assertCardOrderMoneyFrozenInTx } from '../online-ordering/card/guards'
import { CUENTA_YA_EN_ESA_MESA } from '../mobile/yaEstabaHecho'

/**
 * D51: margen sobre la hora de la apertura sin red. La apertura EN LÍNEA perdida de ese mismo aparato pudo nacer un poco DESPUÉS (el
 * servidor la creó cuando el aparato ya se había rendido a los ~10 s, o su reloj va atrasado): se sigue adoptando.
 * ponytail: margen fijo. Techos: si otra caja cambia la mesa dentro de estos 30 s, lo que tenga se une (como hoy); un servidor que tarde
 * más (o un reloj atrasado más) deja su apertura vacía aparte (visible, sin dinero; se cancela).
 */
const APERTURA_EN_LINEA_TARDIA_MS = 30 * 1000

/** hz:2d85d6fc:D3: los extras de un renglón, iguales en el plano y al editar una mesa. */
const EXTRAS_DEL_RENGLON = {
  select: { name: true, price: true, notes: true, modifier: { select: { name: true } } },
  orderBy: { id: 'asc' },
} satisfies Prisma.OrderItem$modifiersArgs

const extrasParaLaApp = (extras: Prisma.OrderItemModifierGetPayload<typeof EXTRAS_DEL_RENGLON>[]) =>
  extras.map(m => ({
    name: m.name ?? m.modifier?.name ?? 'Extra',
    price: Number(m.price),
    ...(m.notes ? { notes: m.notes } : {}),
  }))

interface TableStatusResponse {
  id: string
  number: string
  capacity: number
  positionX: number | null
  positionY: number | null
  shape: string
  rotation: number
  status: TableStatus
  areaId: string | null
  areaName: string | null
  /** Plano en el POS (2026-10-09): orden y forma del área de la mesa. Opcionales: create/updateTable no los mandan. */
  areaSortOrder?: number | null
  areaFloorShape?: 'WIDE' | 'SQUARE' | 'TALL' | null
  /** Tamaño propio (spec 2026-10-12), 0–1 de la cuadrícula de su área; null = automático. Opcional: create/updateTable no lo mandan. */
  width?: number | null
  height?: number | null
  /** Cuentas fuera del plano (23-oct): mesa ARCHIVADA que sigue aquí porque tiene una cuenta viva. Va sin posición. Opcional. */
  archived?: boolean
  /** Ficha de barra (cuenta con nombre): sin posición ni área; las apps no la dibujan en el plano. */
  isTabSlot: boolean
  currentOrder: {
    id: string
    orderNumber: string
    covers: number | null
    total: number
    itemCount: number
    /** Order.version for optimistic concurrency on add-round (additive). */
    version: number
    items: Array<{
      id: string
      productName: string
      quantity: number
      unitPrice: number
      total: number
      course: string | null
      isCortesia: boolean
      cortesiaReason: string | null
      /** hz:2d85d6fc:D3 (aditivo): los extras, para distinguir dos productos iguales al dar una cortesía. `notes` sólo si la parte la trae. */
      modifiers: Array<{ name: string; price: number; notes?: string }>
    }>
    waiter: {
      id: string
      name: string
    } | null
    createdAt: Date
  } | null
  /** Multi-cheque: TODAS las cuentas abiertas de la mesa (resumen ligero).
   *  Opcional: create/updateTable devuelven la mesa sin este campo. */
  openOrders?: Array<{
    id: string
    orderNumber: string
    covers: number | null
    total: number
    itemCount: number
    version: number
    name: string | null
    /** Additive: dueño de la cuenta — los POS lo comparan contra su staffId
     *  para pintar read-only cuando enforceTableOwnership está encendido. */
    waiterId: string | null
    waiterName: string | null
    createdAt: Date
    /**
     * hz:d9cc7052:D2 (aditivo): lo que debe la cuenta, en pesos, con los MISMOS números que «Ver cuenta» (`tarjetaDeLaCuenta`). `total`
     * (la columna) no sirve para restar: a veces trae la propina y a veces no. `null` = de otro sistema o de reparto en efectivo.
     */
    saldo: { total: number; pagado: number; restante: number } | null
    /** hz:d9cc7052:D2 (aditivo): la cuenta de la que nació por una ronda tardía. El efectivo sin red de ésa puede caer aquí. */
    cuentaAparteDe: string | null
  }>
}

/** Sin descuentos ni cargos: sólo arman los renglones de la tarjeta, que el plano no usa; los totales salen de la cabecera y los pagos. */
function saldoParaElPlano(orden: Parameters<typeof tarjetaDeLaCuenta>[0] & { payments: Parameters<typeof tarjetaDeLaCuenta>[3] }) {
  const tarjeta = tarjetaDeLaCuenta(orden, [], [], orden.payments)
  return tarjeta && { total: tarjeta.total, pagado: tarjeta.pagado, restante: tarjeta.restante }
}

/**
 * Get all tables with their current status and active orders for floor plan display
 * Returns table layout data with real-time order information
 */
export async function getTablesWithStatus(venueId: string): Promise<TableStatusResponse[]> {
  logger.info(`📋 [TABLE SERVICE] Getting tables with status for venue ${venueId}`)

  // Multi-cheque (Square's separate checks): every OPEN order per table, not
  // just the denormalized currentOrder pointer. Lightweight summaries only.
  const openOrders = await prisma.order.findMany({
    where: {
      venueId,
      tableId: { not: null },
      // La misma lista con que el plano de mesas decide si una mesa tiene cuenta (shared/cuentaEnLaMesa).
      status: { notIn: [...ESTADOS_FUERA_DE_LA_MESA] },
    },
    select: {
      id: true,
      tableId: true,
      orderNumber: true,
      covers: true,
      total: true,
      version: true,
      customerName: true,
      createdAt: true,
      _count: { select: { items: true } },
      servedById: true,
      servedBy: { select: { firstName: true, lastName: true } },
      // Lo que pide `tarjetaDeLaCuenta` (olvidar uno no compila). Los pagos salen en UNA consulta más, sólo de las cuentas abiertas.
      originSystem: true,
      source: true,
      externalId: true,
      status: true,
      paymentStatus: true,
      contratoDePrecio: true,
      subtotal: true,
      discountAmount: true,
      serviceChargeAmount: true,
      taxAmount: true,
      thirdPartyCashDue: true,
      cashTipDue: true,
      rondaTardiaDeId: true,
      payments: {
        where: { status: { in: ESTADOS_DE_PAGO_DEL_RESTANTE } },
        select: { ...PAGO_PARA_SALDO_SELECT, status: true, thirdPartyCashAmount: true },
      },
    },
    orderBy: { createdAt: 'asc' },
  })
  const openByTable = new Map<string, typeof openOrders>()
  for (const o of openOrders) {
    const list = openByTable.get(o.tableId!) ?? []
    list.push(o)
    openByTable.set(o.tableId!, list)
  }

  const tables = await prisma.table.findMany({
    // Only active tables — soft-deleted ones (active: false) must not resurface
    // on the floor plan. Mirrors getFloorElements, which already filters active.
    // 🔴 Salvo una archivada con una cuenta VIVA (la abrió o la movió un aparato sin red con el plano viejo): sin ella, esa cuenta no
    // se veía en ningún aparato (cuentas fuera del plano, 23-oct). Mismo conjunto que cuenta `tablesVersionSql`.
    where: { venueId, OR: [{ active: true }, { id: { in: [...openByTable.keys()] } }] },
    include: {
      area: {
        select: { id: true, name: true, sortOrder: true, floorShape: true },
      },
      currentOrder: {
        include: {
          items: {
            include: {
              product: {
                select: { id: true, name: true },
              },
              modifiers: EXTRAS_DEL_RENGLON,
            },
          },
          servedBy: {
            select: { id: true, firstName: true, lastName: true },
          },
        },
      },
    },
    orderBy: { number: 'asc' },
  })

  const response: TableStatusResponse[] = tables.map(table => ({
    id: table.id,
    number: table.number,
    capacity: table.capacity,
    // La archivada va SIN posición: su lugar pudo tomarlo otra mesa; las apps la ponen en «Sin ubicación en el plano» (Codex r1 #1).
    positionX: table.active ? table.positionX : null,
    positionY: table.active ? table.positionY : null,
    ...(table.active ? {} : { archived: true }),
    isTabSlot: table.isTabSlot,
    shape: table.shape,
    rotation: table.rotation,
    status: table.status,
    areaId: table.areaId,
    areaName: table.area?.name || null,
    areaSortOrder: table.area?.sortOrder ?? null,
    areaFloorShape: table.area?.floorShape ?? null,
    width: table.width,
    height: table.height,
    // 🔴 Sólo se manda el puntero si la orden SIGUE ABIERTA. Al cobrar una
    // cuenta dividida, `Table.currentOrderId` se queda apuntando a la que se
    // acaba de pagar; mandarla hacía que el POS mostrara "Pagar $310.50" de
    // algo ya cobrado y el mesero no pudiera llegar a la cuenta viva.
    // (Medido en una D3 sobre la mesa M2, 2026-07-28. El cliente además se
    // defiende solo vía DiningTable.primaryCheck.)
    currentOrder:
      table.currentOrder && !['COMPLETED', 'CANCELLED', 'DELETED'].includes(String(table.currentOrder.status))
        ? {
            id: table.currentOrder.id,
            orderNumber: table.currentOrder.orderNumber,
            covers: comensalesParaLaApp(table.currentOrder.covers),
            total: Number(table.currentOrder.total),
            itemCount: table.currentOrder.items.length,
            version: table.currentOrder.version,
            items: table.currentOrder.items.map(item => ({
              id: item.id,
              productName: item.productName || item.product?.name || 'Unknown',
              quantity: item.quantity,
              unitPrice: Number(item.unitPrice),
              total: Number(item.total),
              course: item.course ?? null,
              isCortesia: item.isCortesia,
              cortesiaReason: item.cortesiaReason,
              modifiers: extrasParaLaApp(item.modifiers),
            })),
            waiter: table.currentOrder.servedBy
              ? {
                  id: table.currentOrder.servedBy.id,
                  name: `${table.currentOrder.servedBy.firstName} ${table.currentOrder.servedBy.lastName}`,
                }
              : null,
            createdAt: table.currentOrder.createdAt,
          }
        : null,
    // Multi-cheque: TODAS las cuentas abiertas de la mesa (resumen ligero).
    // Additive — clients that only read currentOrder are untouched.
    openOrders: (openByTable.get(table.id) ?? []).map(o => ({
      id: o.id,
      orderNumber: o.orderNumber,
      covers: comensalesParaLaApp(o.covers),
      total: Number(o.total),
      itemCount: o._count.items,
      version: o.version,
      name: o.customerName ?? null,
      // waiterId additive: los POS lo comparan contra su staffId para pintar
      // read-only cuando enforceTableOwnership está encendido.
      waiterId: o.servedById ?? null,
      waiterName: o.servedBy ? `${o.servedBy.firstName} ${o.servedBy.lastName}`.trim() : null,
      createdAt: o.createdAt,
      saldo: saldoParaElPlano(o),
      cuentaAparteDe: o.rondaTardiaDeId ?? null,
    })),
  }))

  logger.info(`✅ [TABLE SERVICE] Retrieved ${response.length} tables (${response.filter(t => t.status === 'OCCUPIED').length} occupied)`)

  return response
}

/**
 * Assign a table to start a new order or return existing order if table is occupied
 * If table has existing order, returns that order (for adding more items)
 * If table is free, creates new order and marks table as OCCUPIED
 */
export async function assignTable(
  venueId: string,
  tableId: string,
  staffId: string,
  covers: number, // 0 = «Sin comensales»
  terminalId?: string | null, // Terminal that created this order (for sales attribution)
  /**
   * Huella del reducer offline (plan 2026-10-13-sync-retoma-por-llave): corre DENTRO de esta transacción en sus tres
   * salidas, así que la admisión y la prueba de que ocurrió commitean juntas — o ninguna.
   */
  dentroDeLaTx?: (
    tx: Prisma.TransactionClient,
    admitida: { orderId: string; isNewOrder: boolean; otrasCuentas?: string[] },
  ) => Promise<void>,
  /**
   * S3 «Efectivo sin red en el turno correcto»: sólo el reducer `OPEN_TABLE` del outbox lo pasa, con la caja en que el POS
   * (ANDROID/iOS) abrió la mesa sin red. Si esa caja es de un turno que ya no es el vivo, o es una caja cerrada sin turno ligado, la
   * cuenta nace SIN turno (misma regla que `createOrderWithItems`: `ventaDeLaColaEnTx` + `turnoDeLaOrdenQueNace`). Sin él, como hoy.
   */
  ventaDeLaCola?: { cashDrawerSessionId: string },
  /**
   * D51 (hz:8024bc1c:D51, 13-nov-2026): sólo el reducer `OPEN_TABLE`, con la hora en que el aparato abrió la mesa SIN red
   * (`createdAtLocal`, nunca en el futuro). Una cuenta viva que nació DESPUÉS es de otra visita (otra caja canceló la de antes y abrió
   * otra, o movió ahí otra cuenta): adoptarla metía lo pedido y cobrado sin red en la cuenta ajena. Se adopta sólo si la MESA no cambió
   * después de esa hora (`Table.updatedAt`: abrir, mover, cancelar o cerrar la tocan) y la cuenta ya había nacido, las dos con
   * `APERTURA_EN_LINEA_TARDIA_MS` de margen. Si no, la cuenta nace JUNTO a las vivas, sin soltarlas ni moverles el puntero, y
   * `dentroDeLaTx` recibe `otrasCuentas` (para la nota y la propiedad de mesa, en la misma transacción). Sin ella, como hoy.
   */
  abiertaSinRedEn?: Date,
  /**
   * D71 (hz:8024bc1c:D71, founder 13-nov-2026: «A, cuenta propia»): sólo el reducer `OPEN_TABLE`, con `abiertaSinRedEn`, cuando la
   * «propiedad de mesa» está encendida y el mesero no puede manejar mesas ajenas. Sólo se adoptan cuentas de ESE mesero (ni siquiera
   * una sin mesero: Codex r2 #1); una cuenta de otro mesero nunca se adopta ni se suelta de la mesa: la de este aparato nace junto a ella, a su nombre. Antes
   * el reducer la rechazaba (TABLE_OWNED_BY_OTHER) y el efectivo ya cobrado sin red quedaba en cuarentena. Sin él, como D51.
   */
  soloCuentasDe?: string,
  /**
   * D8 (hz:033d44ca:D8, 16-nov-2026): sólo el reducer `OPEN_TABLE`, con `abiertaSinRedEn`. El aparato soltó sin red esta mesa tras cobrar
   * su cuenta y abrió OTRA visita, POR SU COLA (nunca intentó abrirla en línea: no hay una apertura perdida que unir). No se adopta
   * NINGUNA cuenta viva de la mesa (la anterior que quedó debiendo, una separada de ella, la de otra caja): la nueva nace junto a ellas,
   * sin soltarlas ni moverles el puntero, con la nota de D51. Sin él, como D51/D71. En una ficha de barra (`isTabSlot`) la hora basta:
   * abrir en una ficha por la cola nunca adopta otra cuenta, aunque no venga este flag.
   */
  visitaNueva?: boolean,
  /** «Nombre de la cuenta» (`Order.customerName`), ya validado (`nombreDeCuentaDe`): sólo lo lleva la cuenta que NACE. */
  customerName?: string,
): Promise<{ order: Order; isNewOrder: boolean }> {
  logger.info(`🪑 [TABLE SERVICE] Assigning table ${tableId} with ${covers} covers (staff: ${staffId}, terminal: ${terminalId || 'none'})`)

  const result = await prisma.$transaction(async tx => {
    // Serialize admissions before discovering participants; other table writers retain the topology guard.
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(${7_310_115}::int, hashtext(${JSON.stringify([venueId, tableId])}))::text`
    const scope = await lockTableOrderScope(tx, { venueId, orderIds: [], tableIds: [tableId] }).catch(error => {
      if (error instanceof NotFoundError && error.message === 'Venue not found') {
        throw new NotFoundError('Table not found or does not belong to this venue')
      }
      throw error
    })
    // Verify table exists and belongs to venue
    const table = await tx.table.findFirst({
      where: { id: tableId, venueId },
      include: {
        currentOrder: {
          include: {
            items: {
              include: {
                product: {
                  select: { id: true, name: true },
                },
              },
            },
          },
        },
      },
    })

    if (!table) {
      throw new NotFoundError(`Table not found or does not belong to this venue`)
    }

    // Verify staff exists and belongs to venue
    const staffVenue = await tx.staffVenue.findFirst({
      where: { staffId, venueId },
      include: { staff: true },
    })

    if (!staffVenue) {
      throw new BadRequestError(`Staff member not found or not assigned to this venue`)
    }

    // Reserved tables can only be opened through reservation check-in flow
    if (table.status === TableStatus.RESERVED) {
      throw new BadRequestError('Mesa reservada para una reservación próxima')
    }

    // D51: con la hora de la apertura sin red, sólo se adopta lo que ya estaba en la mesa (sin ella, cualquiera, como hoy). Que la
    // CUENTA sea anterior no basta: se puede mover a la mesa una cuenta vieja o reescribir su fecha (Codex r3 #1 y r4 #1); que la
    // MESA no haya cambiado, sí (cada apertura, movimiento, cancelación o cierre escribe la fila de la mesa).
    const adoptarHasta = abiertaSinRedEn ? new Date(abiertaSinRedEn.getTime() + APERTURA_EN_LINEA_TARDIA_MS) : undefined
    const mesaQuieta = !adoptarHasta || table.updatedAt.getTime() <= adoptarHasta.getTime()
    // D71: con la propiedad de mesa, además, sólo lo de ESTE mesero. Una cuenta sin mesero tampoco (Codex r2 #1): su apertura en línea
    // perdida nació a su nombre (`servedById: staffId`, abajo), así que una sin mesero no es suya y absorbería su venta.
    const delMesero = (o: { servedById: string | null }) => !soloCuentasDe || o.servedById === soloCuentasDe
    // D8: una visita nueva declarada (sólo con la hora sin red) no adopta nada. Fichas de barra: lo que llega por la cola con la hora
    // (sólo el reducer `OPEN_TABLE` la pasa) nunca adopta: la cuenta con nombre nace junto a la que otra caja abrió ahí. La ruta /open
    // (sin la hora) adopta como hoy: es el camino de los POS viejos y de la TPV.
    const sinAdoptar = !!adoptarHasta && (!!visitaNueva || !!table.isTabSlot)
    const adoptable = (o: { createdAt: Date; servedById: string | null }) =>
      !sinAdoptar && delMesero(o) && (!adoptarHasta || (mesaQuieta && o.createdAt.getTime() <= adoptarHasta.getTime()))

    // If table already has an active order, return it
    const punteroVivo =
      !!table.currentOrder &&
      table.status === 'OCCUPIED' &&
      !['COMPLETED', 'CANCELLED', 'DELETED'].includes(table.currentOrder.status) &&
      table.currentOrder.paymentStatus !== 'PAID'
    // Codex apps viejas #2 (29-nov): la ruta /open (sin la hora: POS viejos y TPV) en una ficha con una cuenta viva no adopta: es la
    // cuenta de OTRO cliente (la app vieja vio la ficha libre sin refrescar). 409 para que refresque y elija otra. Su «Ver cuenta» de
    // una mesa ocupada no pasa por aquí, y el POS nuevo abre fichas por la cola (con la hora), que ya nunca adopta.
    // 403 y no 409 a propósito (Codex r15 #1): ANDROID 2.25.45–2.25.63 y WINDOWS sólo leen el texto del SERVIDOR en un 403 (como
    // TABLE_OWNED_BY_OTHER); sin `required` no piden PIN de gerente. Con 409 el mesero veía «HTTP 409». Costo aceptado (r15 #2): la
    // pantalla legacy «Órdenes» de TPV 2.9.1–2.20.0 ya no reentra a una cuenta de barra tocando la ficha; «Mesas» sí la cobra.
    const cuentaViva = (o: { tableId: string | null; status: string; paymentStatus: string }) =>
      o.tableId === table.id && !['COMPLETED', 'CANCELLED', 'DELETED'].includes(o.status) && o.paymentStatus !== 'PAID'
    if (!adoptarHasta && table.isTabSlot && (punteroVivo || scope.orders.some(cuentaViva))) {
      throw new ForbiddenError('Ese lugar de barra ya lo ocupa otra cuenta. Actualiza y elige otro.', 'TAB_SLOT_TAKEN')
    }
    if (table.currentOrder && punteroVivo && adoptable(table.currentOrder)) {
      logger.info(`✅ [TABLE SERVICE] Table ${table.number} already has order ${table.currentOrder.orderNumber}`)
      await rechazarSiCuentaAnuladaEnTx(tx, { venueId, orderId: table.currentOrder.id })
      await dentroDeLaTx?.(tx, { orderId: table.currentOrder.id, isNewOrder: false })

      return {
        order: table.currentOrder,
        isNewOrder: false,
        table,
        staffVenue,
      }
    }

    let vivas: typeof scope.orders = []
    // D8: la visita nueva tampoco suelta de la mesa una cuenta viva aunque la mesa no diga OCUPADA: queda junto a ella.
    if (table.status === 'OCCUPIED' || sinAdoptar) {
      vivas = scope.orders
        .filter(o => o.tableId === table.id && !['COMPLETED', 'CANCELLED', 'DELETED'].includes(o.status) && o.paymentStatus !== 'PAID')
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      const candidate = vivas[0]
      const sibling =
        candidate && mesaQuieta && !sinAdoptar
          ? await tx.order.findFirst({
              where: {
                // D51: con la hora, la más antigua que se PUEDE adoptar (la misma regla que `adoptable`).
                id: adoptarHasta ? { in: vivas.map(o => o.id) } : candidate.id,
                venueId,
                tableId: table.id,
                status: { notIn: ['COMPLETED', 'CANCELLED', 'DELETED'] },
                paymentStatus: { not: 'PAID' },
                ...(adoptarHasta ? { createdAt: { lte: adoptarHasta } } : {}),
                ...(soloCuentasDe ? { servedById: soloCuentasDe } : {}),
              },
              orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
              include: { items: { include: { product: { select: { id: true, name: true } } } } },
            })
          : null
      if (sibling) {
        await rechazarSiCuentaAnuladaEnTx(tx, { venueId, orderId: sibling.id })
        // El puntero sólo se repara si ya no apunta a una cuenta viva (D51: la posterior que no se adoptó lo conserva).
        if (!punteroVivo) await tx.table.update({ where: { id: table.id }, data: { currentOrderId: sibling.id } })
        await dentroDeLaTx?.(tx, { orderId: sibling.id, isNewOrder: false })
        return { order: sibling, isNewOrder: false, table, staffVenue }
      }
    }
    // D51: quedan cuentas vivas que no se adoptaron → la de este aparato nace junto a ellas (otra visita en la misma mesa).
    const juntoAOtras = adoptarHasta ? vivas.map(o => o.id) : []

    await assertVenueSalesEnabled(venueId, tx)

    // Multi-cheque invariant: "open orders bound to this tableId" must mean
    // "checks of the CURRENT seating". Opening a table from AVAILABLE detaches
    // any zombie open orders left bound to it by older flows/abandoned data,
    // otherwise they would block clearTable and hijack the sibling repoint.
    // The orders themselves survive (reports); they just leave the table.
    // D51: junto a cuentas vivas de otra visita no hay zombis que soltar: se quedan en la mesa.
    // D71: con la propiedad de mesa, la cuenta de otro mesero tampoco se suelta (aunque la mesa no diga OCUPADA): se queda en la mesa y
    // la nota la nombra.
    const pegadasALaMesa = scope.orders.filter(o => o.tableId === table.id).map(o => o.id)
    const ajenasQueSeQuedan =
      !juntoAOtras.length && soloCuentasDe && pegadasALaMesa.length
        ? (
            await tx.order.findMany({
              where: {
                venueId,
                tableId: table.id,
                id: { in: pegadasALaMesa },
                status: { notIn: ['COMPLETED', 'CANCELLED', 'DELETED'] },
                servedById: { not: soloCuentasDe },
              },
              select: { id: true },
              orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
              take: pegadasALaMesa.length,
            })
          ).map(o => o.id)
        : []
    if (!juntoAOtras.length)
      await tx.order.updateMany({
        where: {
          venueId,
          tableId: table.id,
          id: { in: pegadasALaMesa.filter(id => !ajenasQueSeQuedan.includes(id)) },
          status: { notIn: ['COMPLETED', 'CANCELLED', 'DELETED'] },
        },
        data: { tableId: null },
      })

    // Create new order. D30: sin `orderNumber` — el folio lo pone la base (`order_number_next()`); el `ORD-${Date.now()}` de antes
    // repitió folio cuando dos cajas abrieron mesas en el mismo milisegundo (ensayo del 17-nov).

    // 🔴 Abrir mesa ocurre EN el mostrador, dentro del turno de caja abierto ahora
    // (`../shared/turnoDeCaja.ts`). Desde la fase 1, `getActiveShifts` cuenta las órdenes del
    // turno agrupando por `Order.shiftId`: sin esto, un restaurante entero salía con «0 órdenes».
    // Opcional a propósito — un negocio que no abrió caja sigue atendiendo mesas.
    // Varias cajas: una mesa de la cola nace en el turno de la caja en que se VENDIÓ (la caja capturada o su turno), igual que su cobro
    // en el claim; no en la caja que tiene el aparato al subirla.
    const venta = ventaDeLaCola ? await ventaDeLaColaEnTx(tx, venueId, ventaDeLaCola) : null
    const caja = venta
      ? await cajaDelCobroDeLaPeticion(tx, venueId, { sesionCapturadaId: venta.cajaId ?? null, turnoCapturadoId: venta.expectedShiftId })
      : await cajaDeLaPeticion(tx, venueId)
    const turnoVivo = await turnoAbiertoDeLaCaja(tx, venueId, caja)
    const currentShift = venta ? await turnoDeLaOrdenQueNace(tx, venueId, venta, turnoVivo) : turnoVivo

    const newOrder = await tx.order.create({
      data: {
        venueId,
        shiftId: currentShift?.id ?? null,
        tableId: table.id,
        covers,
        ...(customerName ? { customerName } : {}),
        servedById: staffId,
        terminalId: terminalId || null, // Track which terminal created this order
        status: 'PENDING',
        paymentStatus: PaymentStatus.PENDING,
        kitchenStatus: 'PENDING',
        subtotal: 0,
        discountAmount: 0,
        taxAmount: 0,
        total: 0,
        contratoDePrecio: 'IVA_INCLUIDO', // nace vacía; todo renglón que entra después trae IVA incluido (plan 2)
        version: 1,
      },
      include: {
        items: {
          include: {
            product: {
              select: { id: true, name: true },
            },
          },
        },
      },
    })

    // Update table status and link to order (D51: junto a otra visita, la mesa sigue apuntando a la suya). D71 (Codex r1 #1): si el
    // puntero es de una cuenta de otro mesero que se queda (la mesa en «Limpieza» con su cuenta viva), tampoco se toca la mesa.
    const punteroDeOtroMesero = !!table.currentOrderId && ajenasQueSeQuedan.includes(table.currentOrderId)
    if (!juntoAOtras.length && !punteroDeOtroMesero)
      await tx.table.update({
        where: { id: tableId },
        data: {
          status: 'OCCUPIED',
          currentOrderId: newOrder.id,
        },
      })

    logger.info(`✅ [TABLE SERVICE] Created order ${newOrder.orderNumber} for table ${table.number}`)
    const otrasCuentas = [...juntoAOtras, ...ajenasQueSeQuedan]
    await dentroDeLaTx?.(tx, { orderId: newOrder.id, isNewOrder: true, ...(otrasCuentas.length ? { otrasCuentas } : {}) })

    return { order: newOrder, isNewOrder: true, table, staffVenue }
  }, ORDER_LOCK_WAIT_BUDGET)

  if (!result.isNewOrder) return { order: result.order.covers === 0 ? { ...result.order, covers: null } : result.order, isNewOrder: false }
  const { order: newOrder, table, staffVenue } = result

  void logAction({
    action: 'TABLE_OPENED',
    entity: 'Table',
    entityId: table.id,
    staffId,
    venueId,
    data: { orderId: newOrder.id, covers: comensalesParaLaApp(covers) },
  })

  // Ficha de barra ocupada: reponer el surtido de libres fuera de la transacción, sin esperar ni propagar su error.
  if (table.isTabSlot) {
    void asegurarFichasLibres(venueId).catch(error => logger.warn(`[TABLE SERVICE] Reabasto de fichas falló (no fatal): ${error?.message}`))
  }

  // Emit Socket.IO event for real-time table status update
  const broadcastingService = socketManager.getBroadcastingService()
  if (broadcastingService) {
    broadcastingService.broadcastToVenue(venueId, SocketEventType.TABLE_STATUS_CHANGE, {
      tableId: table.id,
      tableNumber: table.number,
      status: 'OCCUPIED',
      orderId: newOrder.id,
      orderNumber: newOrder.orderNumber,
      covers: comensalesParaLaApp(covers),
      waiter: {
        id: staffVenue.staffId,
        name: `${staffVenue.staff.firstName} ${staffVenue.staff.lastName}`,
      },
    })
  }

  return {
    order: covers === 0 ? { ...newOrder, covers: null } : newOrder,
    isNewOrder: true,
  }
}

/** Una cuenta de la cadena de rondas tardías (D7). */
export type CuentaDeRondaTardia = {
  id: string
  version: number
  status: string
  paymentStatus: string
  servedById: string | null
  tableId: string | null
}
const SELECT_CUENTA_DE_RONDA_TARDIA = {
  id: true,
  version: true,
  status: true,
  paymentStatus: true,
  servedById: true,
  tableId: true,
} as const
/**
 * Tope de la cadena, el MISMO para leerla y para crecerla (Codex r2 #3): cada eslabón exige que el anterior ya se haya cobrado antes
 * de otra ronda tardía. Llegado el tope, otra ronda tardía se rechaza (queda por revisar) en vez de nacer donde nadie la encuentra.
 */
export const ESLABONES_MAX = 50

/**
 * D7 (hz:033d44ca:D7): las cuentas aparte que las rondas tardías de UN aparato abrieron a partir de `cuentaPedida`, en orden. Cada una
 * nace de la anterior cuando ésta ya se cobró antes de la siguiente ronda tardía. Se recorre por la llave única
 * (`rondaTardiaDeId`, `rondaTardiaAparato`): sin ventana de tiempo y con índice. Es por aparato y no por mesero: lo que una tablet
 * guardó sin red es una sola visita, la que ella veía.
 */
export async function cadenaDeRondaTardia(
  db: Prisma.TransactionClient,
  venueId: string,
  cuentaPedida: string,
  aparato: string,
): Promise<CuentaDeRondaTardia[]> {
  const cadena: CuentaDeRondaTardia[] = []
  let padre = cuentaPedida
  for (let i = 0; i < ESLABONES_MAX; i++) {
    const hija = await db.order.findFirst({
      where: { venueId, rondaTardiaDeId: padre, rondaTardiaAparato: aparato },
      select: SELECT_CUENTA_DE_RONDA_TARDIA,
    })
    if (!hija) break
    cadena.push(hija)
    padre = hija.id
  }
  return cadena
}

/**
 * hz:80ad6cb1:D2 (Codex c-plan-b #1, c-r4 #5): las cuentas de las que nació `cuenta` por rondas tardías del aparato que la abrió
 * (`aparato`), de la más cercana a la más lejana. El cobro sin red de ESE aparato a una de ellas cae en la última cuenta aparte de su
 * cadena (`cuentaAparteDelCobroTardio`, que sigue sólo los eslabones de ese aparato): la TPV no cobra con tarjeta la cuenta aparte
 * mientras tenga efectivo propio de alguna sin subir. El recorrido para en el primer eslabón que abrió otro aparato (el efectivo de ése
 * no llega aquí) o en una cuenta que no es de la sucursal. Sólo si la cuenta nació así; mismo tope que la cadena, en UNA consulta
 * (Codex c-r5 #7: con una lectura por eslabón, una cadena larga podía vencer el GET de una TPV vieja).
 */
export async function origenesDeRondaTardia(
  db: Prisma.TransactionClient,
  venueId: string,
  cuenta: { rondaTardiaDeId?: string | null; rondaTardiaAparato?: string | null },
): Promise<{ origenes: string[]; aparato: string | null }> {
  const aparato = cuenta.rondaTardiaAparato ?? null
  const inicio = cuenta.rondaTardiaDeId ?? null
  if (!aparato || !inicio) return { origenes: [], aparato }
  const filas = await db.$queryRaw<Array<{ id: string }>>`
    WITH RECURSIVE cadena(id, padre, aparato, n, vistos) AS (
      SELECT o.id, o."rondaTardiaDeId", o."rondaTardiaAparato", 1, ARRAY[o.id]
      FROM "Order" o WHERE o.id = ${inicio} AND o."venueId" = ${venueId}
      UNION ALL
      SELECT o.id, o."rondaTardiaDeId", o."rondaTardiaAparato", c.n + 1, c.vistos || o.id
      FROM cadena c JOIN "Order" o ON o.id = c.padre AND o."venueId" = ${venueId}
      WHERE c.aparato = ${aparato} AND c.n < ${ESLABONES_MAX} AND NOT (o.id = ANY(c.vistos))
    )
    SELECT id FROM cadena ORDER BY n`
  return { origenes: filas.map(f => f.id), aparato }
}

/** La cuenta todavía debe: viva (no cerrada ni anulada) y sin pagar. */
export function cuentaQueDebe(c: { status: string; paymentStatus: string }): boolean {
  return !(ESTADOS_FUERA_DE_LA_MESA as readonly string[]).includes(c.status) && c.paymentStatus !== 'PAID'
}

/**
 * D7 (hz:033d44ca:D7, founder 16-nov-2026: «A, cuenta aparte»): la cuenta donde cae una ronda que el aparato mandó SIN red a una cuenta
 * de mesa que otra caja ya cobró. Sólo la usa la cola sin red (`ADD_ITEMS`). Nunca adopta una cuenta viva de la mesa (puede ser otra
 * visita). Bajo el MISMO candado que `assignTable`: si la última cuenta aparte de este aparato para esa cuenta todavía debe, es ésa
 * (un reintento, una retoma u otra ronda no abren otra); si no hay o ya se cobró, nace una nueva, a nombre del mesero, colgada de la
 * última (la llave única la protege también de dos peticiones a la vez).
 * - Mesa sin cuentas vivas (y no reservada): la cuenta aparte la ocupa, para que la caja la vea en el plano con su saldo.
 * - Mesa con otra visita viva: nace junto a ella, sin soltarla ni moverle el puntero (como D51).
 * - Mesa reservada: nace junto, sin tocar la mesa.
 * La versión se lee DENTRO de la transacción (Codex r1 #4): si alguien la cobra antes de que entre la ronda, la versión ya no
 * coincide y la ronda se reintenta (VERSION_CONFLICT → RETRY), en vez de chocar con «ya está pagada».
 * `dentroDeLaTx` escribe la nota en la misma transacción que la cuenta nueva.
 */
export async function cuentaAparteParaRondaTardia(p: {
  venueId: string
  tableId: string
  staffId: string
  covers: number
  cuentaPedida: string
  aparato: string
  dentroDeLaTx: (tx: Prisma.TransactionClient, nueva: { orderId: string; otrasCuentas: string[] }) => Promise<void>
  /** D93: la hora del aparato de la ronda sin red, YA validada por el reducer (`horaRealDelAparato`), sólo para reportes. */
  clientCreatedAt?: Date | null
}): Promise<{ orderId: string; version: number; isNewOrder: boolean }> {
  const { venueId, tableId, staffId } = p
  const result = await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(${7_310_115}::int, hashtext(${JSON.stringify([venueId, tableId])}))::text`
    const scope = await lockTableOrderScope(tx, { venueId, orderIds: [], tableIds: [tableId] })
    const cadena = await cadenaDeRondaTardia(tx, venueId, p.cuentaPedida, p.aparato)
    const ultima = cadena.at(-1)
    if (ultima && cuentaQueDebe(ultima)) return { orderId: ultima.id, version: ultima.version, isNewOrder: false as const }
    if (cadena.length >= ESLABONES_MAX) {
      throw new BadRequestError(
        `Esta cuenta ya tiene ${ESLABONES_MAX} cuentas aparte de rondas tardías de este aparato. Revísala con la caja.`,
      )
    }

    const table = await tx.table.findFirst({
      where: { id: tableId, venueId },
      select: { id: true, number: true, status: true, isTabSlot: true },
    })
    if (!table) throw new NotFoundError('Table not found or does not belong to this venue')
    await assertVenueSalesEnabled(venueId, tx)
    // Ficha de barra: la cuenta aparte lleva el nombre de la cuenta de la que nace (la ronda es de la misma persona).
    const origen = ultima?.id ?? p.cuentaPedida
    const cuentaDeOrigen = await tx.order.findFirst({
      where: { id: origen, venueId },
      select: { customerName: true, createdAt: true, clientCreatedAt: true, cobrosPorServicioQuitados: true },
    })
    const customerName = table.isTabSlot ? cuentaDeOrigen?.customerName : null

    const otrasCuentas = scope.orders.filter(o => o.tableId === table.id && cuentaQueDebe(o)).map(o => o.id)
    const turnoVivo = await turnoAbiertoDeLaCaja(tx, venueId, await cajaDeLaPeticion(tx, venueId))
    const nueva = await tx.order.create({
      data: {
        venueId,
        // D93 («B»): la cuenta aparte nace de una ronda pedida sin red; lleva su hora del aparato, sólo para reportes.
        ...(p.clientCreatedAt ? { clientCreatedAt: p.clientCreatedAt } : {}),
        shiftId: turnoVivo?.id ?? null,
        tableId: table.id,
        covers: p.covers,
        cobrosPorServicioQuitados: cuentaDeOrigen ? await cobrosQueNoVuelvenEnTx(tx, venueId, cuentaDeOrigen) : [],
        ...(customerName ? { customerName } : {}),
        // D30: la cuenta aparte recibe su propio folio de la base (sin `orderNumber`).
        servedById: staffId,
        terminalId: null,
        status: 'PENDING',
        paymentStatus: PaymentStatus.PENDING,
        kitchenStatus: 'PENDING',
        subtotal: 0,
        discountAmount: 0,
        taxAmount: 0,
        total: 0,
        contratoDePrecio: 'IVA_INCLUIDO', // nace vacía; la ronda que entra después trae IVA incluido (plan 2)
        version: 1,
        rondaTardiaDeId: origen,
        rondaTardiaAparato: p.aparato,
      },
      select: { id: true, orderNumber: true, version: true },
    })
    const tomaLaMesa = otrasCuentas.length === 0 && table.status !== TableStatus.RESERVED
    if (tomaLaMesa) await tx.table.update({ where: { id: table.id }, data: { status: 'OCCUPIED', currentOrderId: nueva.id } })
    await p.dentroDeLaTx(tx, { orderId: nueva.id, otrasCuentas })
    const staff = tomaLaMesa ? await tx.staff.findUnique({ where: { id: staffId }, select: { firstName: true, lastName: true } }) : null
    return {
      orderId: nueva.id,
      version: nueva.version,
      isNewOrder: true as const,
      tomaLaMesa,
      table,
      orderNumber: nueva.orderNumber,
      staff,
    }
  }, ORDER_LOCK_WAIT_BUDGET)

  if (!result.isNewOrder) return { orderId: result.orderId, version: result.version, isNewOrder: false }
  logger.info(`🪑 [TABLE SERVICE] Ronda tardía: cuenta aparte ${result.orderNumber} en la mesa ${result.table.number}`)
  if (result.tomaLaMesa) {
    socketManager.getBroadcastingService()?.broadcastToVenue(venueId, SocketEventType.TABLE_STATUS_CHANGE, {
      tableId: result.table.id,
      tableNumber: result.table.number,
      status: 'OCCUPIED',
      orderId: result.orderId,
      orderNumber: result.orderNumber,
      covers: comensalesParaLaApp(p.covers),
      waiter: { id: staffId, name: result.staff ? `${result.staff.firstName} ${result.staff.lastName}`.trim() : '' },
    })
  }
  return { orderId: result.orderId, version: result.version, isNewOrder: true }
}

/**
 * Clear table after payment is completed
 * Marks table as AVAILABLE and removes currentOrderId link
 *
 * `performedBy` is the actor (`authContext.userId`, or the author of the replayed CLEAR_TABLE intent): it signs the
 * TABLE_CLEARED row. "Liberar mesa" was not audited from any path until 2026-07-27, and until hz:00e03653:D9 the POS paths
 * (offline sync and `/mobile`) signed it as «Sistema».
 */
export async function clearTableInTransaction(tx: Prisma.TransactionClient, venueId: string, tableId: string) {
  logger.info(`🧹 [TABLE SERVICE] Clearing table ${tableId}`)
  const scope = await lockTableOrderScope(tx, { venueId, orderIds: [], tableIds: [tableId] }).catch(error => {
    if (error instanceof NotFoundError && error.message === 'Venue not found') {
      throw new NotFoundError('Table not found or does not belong to this venue')
    }
    throw error
  })
  const table = scope.tables.find(row => row.id === tableId)!
  const where = {
    venueId,
    tableId,
    status: { notIn: ['COMPLETED', 'CANCELLED', 'DELETED'] as Array<'COMPLETED' | 'CANCELLED' | 'DELETED'> },
  }
  const unpaid = await tx.order.findFirst({
    where: { ...where, paymentStatus: { not: PaymentStatus.PAID } },
    select: { orderNumber: true },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  })
  if (unpaid) throw new BadRequestError(`Cannot clear table with unpaid order ${unpaid.orderNumber}`)
  const ordersCleared: string[] = []
  const affectedRefs: HttpEnvelope['affectedRefs'] = [{ kind: 'Table', id: table.id }]
  let cursor: string | undefined
  for (;;) {
    const page = await tx.order.findMany({
      where,
      select: { id: true, orderNumber: true },
      orderBy: { id: 'asc' },
      take: 100,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    })
    ordersCleared.push(...page.map(order => order.orderNumber))
    affectedRefs.push(...page.map(order => ({ kind: 'Order' as const, id: order.id })))
    if (page.length < 100) break
    cursor = page[page.length - 1].id
  }
  await tx.table.update({ where: { id: table.id }, data: { status: 'AVAILABLE', currentOrderId: null } })
  return { table, ordersCleared, affectedRefs }
}

export async function publishClearedTable(
  venueId: string,
  result: Awaited<ReturnType<typeof clearTableInTransaction>>,
  staffId?: string,
): Promise<void> {
  const { table, ordersCleared } = result
  logger.info(`✅ [TABLE SERVICE] Table ${table.number} cleared and marked as AVAILABLE`)
  void logAction({
    action: 'TABLE_CLEARED',
    entity: 'Table',
    entityId: table.id,
    staffId: staffId ?? null,
    venueId,
    data: { number: table.number, ordersCleared },
  })
  const broadcastingService = socketManager.getBroadcastingService()
  if (broadcastingService)
    broadcastingService.broadcastToVenue(venueId, SocketEventType.TABLE_STATUS_CHANGE, {
      tableId: table.id,
      tableNumber: table.number,
      status: 'AVAILABLE',
      orderId: null,
      orderNumber: null,
      covers: null,
      waiter: null,
    })
}

export async function clearTable(venueId: string, tableId: string, performedBy?: string): Promise<void> {
  const result = await prisma.$transaction(tx => clearTableInTransaction(tx, venueId, tableId), ORDER_LOCK_WAIT_BUDGET)
  await publishClearedTable(venueId, result, performedBy)
}

/**
 * naf9f31c (encargo 64000e): el «Liberar mesa» sin red que nombra una cuenta libera la mesa SÓLO si esa cuenta sigue en ella,
 * comprobado bajo el MISMO candado que la liberación (Codex r1 #1): sin eso, otro aparato podía mover la cuenta y reservar la
 * mesa entre la revisión y la escritura, y la liberación le borraba la reservación. La cuenta va como candidata opcional: si
 * desaparece mientras se espera el candado, tampoco se libera nada.
 * @returns `false` = la cuenta ya no está en la mesa; no se escribió nada.
 */
export async function clearTableDeLaCuenta(venueId: string, tableId: string, orderId: string, performedBy?: string): Promise<boolean> {
  const result = await prisma.$transaction(async tx => {
    const scope = await lockTableOrderScope(tx, { venueId, orderIds: [orderId], optionalOrderId: orderId, tableIds: [tableId] })
    if (scope.orders.find(order => order.id === orderId)?.tableId !== tableId) return null
    return clearTableInTransaction(tx, venueId, tableId)
  }, ORDER_LOCK_WAIT_BUDGET)
  if (!result) return false
  await publishClearedTable(venueId, result, performedBy)
  return true
}

/**
 * TABLE_SERVICE — libera la mesa cuando su ÚLTIMA cuenta abierta queda saldada.
 *
 * 🔴 Por qué existe (mesa M9, 2026-08-03): liberar la mesa después de cobrar era
 * responsabilidad del CLIENTE — `TablesViewModel.finishTableAfterPayment()` en
 * Android (y su espejo en iOS) llamaba `clearTable` por HTTP directo, NO como
 * intent. Si esa llamada no ocurría, `Table.status` se quedaba en `OCCUPIED`
 * para siempre mientras la orden pasaba a COMPLETED. Resultado: una mesa que el
 * plano pinta ocupada, sin cuenta viva, que **no se puede abrir ni anular ni
 * liberar** — porque la única salida ("liberar mesa") vive detrás de un tap que
 * muere en `primaryCheck ?: return`. Se pierde una mesa del salón, permanente.
 *
 * Formas de perder esa llamada, todas reales:
 *  - Sin red: `repository.clearTable` es HTTP crudo, no va por el outbox. El
 *    `PAY_CASH` replayado por el reducer NO libera la mesa (sólo `CLEAR_TABLE`).
 *  - App matada / sesión de mesa perdida entre el cobro y la liberación.
 *  - Se cobró desde OTRO dispositivo (TPV, otra tablet) que no tenía la sesión.
 *
 * La corrección de fondo es que la liberación NO puede depender de que un
 * cliente siga vivo en el momento correcto: el server la hace al saldarse la
 * última cuenta. Idempotente y en una transacción propia, separada del cobro:
 * el bookkeeping del plano jamás debe tumbar un cobro ya aprobado.
 *
 * Devuelve `true` sólo si esta llamada fue la que liberó la mesa.
 */
export async function releaseTableIfSettled(venueId: string, tableId: string): Promise<boolean> {
  const table = await prisma.$transaction(async tx => {
    const exists = await tx.table.findFirst({ where: { id: tableId, venueId }, select: { id: true } })
    if (!exists) return null
    const scope = await lockTableOrderScope(tx, { venueId, orderIds: [], tableIds: [tableId] })
    const current = scope.tables[0]
    const stillOpen = await tx.order.findFirst({
      where: { venueId, tableId, status: { notIn: ['COMPLETED', 'CANCELLED', 'DELETED'] } },
      select: { id: true },
    })
    if (stillOpen || current.status === 'RESERVED' || (current.status === 'AVAILABLE' && current.currentOrderId === null)) return null
    await tx.table.update({ where: { id: tableId }, data: { status: 'AVAILABLE', currentOrderId: null } })
    return current
  }, ORDER_LOCK_WAIT_BUDGET)
  if (!table) return false

  logger.info(`✅ [TABLE SERVICE] Table ${table.number} auto-released — última cuenta saldada`)

  void logAction({
    action: 'TABLE_AUTO_RELEASED',
    entity: 'Table',
    entityId: table.id,
    staffId: null,
    venueId,
    data: { number: table.number, previousStatus: table.status },
  })

  const broadcastingService = socketManager.getBroadcastingService()
  if (broadcastingService) {
    broadcastingService.broadcastToVenue(venueId, SocketEventType.TABLE_STATUS_CHANGE, {
      tableId: table.id,
      tableNumber: table.number,
      status: 'AVAILABLE',
      orderId: null,
      orderNumber: null,
      covers: null,
      waiter: null,
    })
  }

  return true
}

/** Las mesas de cuentas liquidadas desde el panel, después del commit: un fallo aquí nunca desmiente el pago. */
export async function liberarMesasLiquidadas(venueId: string, tableIds: string[]): Promise<void> {
  for (const tableId of new Set(tableIds)) {
    try {
      await releaseTableIfSettled(venueId, tableId)
    } catch (error) {
      logger.error('⚠️ No se pudo liberar la mesa tras liquidar la cuenta (el pago NO se ve afectado)', {
        tableId,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
}

/**
 * TABLE_SERVICE — move an OPEN check to another table (Square's "Mover").
 * The order keeps everything (items, courses, payments in flight are blocked
 * anyway); only the table binding changes. Source table is released, target
 * becomes OCCUPIED. Both sides broadcast TABLE_STATUS_CHANGE.
 */
export async function moveOrderToTableInTransaction(tx: Prisma.TransactionClient, venueId: string, orderId: string, targetTableId: string) {
  logger.info(`🔀 [TABLE SERVICE] Moving order ${orderId} to table ${targetTableId}`)
  // Una ficha de barra no es destino (para eso está Unir).
  await rechazarSiEsFicha(tx, venueId, targetTableId, 'Una cuenta no se mueve a un lugar de barra: usa Unir')
  let scope: LockedTableScope
  try {
    scope = await lockTableOrderScope(tx, { venueId, orderIds: [orderId], tableIds: [targetTableId] })
  } catch (error) {
    if (error instanceof NotFoundError) {
      throw new NotFoundError(
        error.message.startsWith('Table')
          ? 'Target table not found or does not belong to this venue'
          : 'Order not found or does not belong to this venue',
      )
    }
    throw error
  }
  await rechazarSiCuentaAnuladaEnTx(tx, { venueId, orderId })
  const order = await tx.order.findFirst({
    where: { id: orderId, venueId },
    select: {
      id: true,
      orderNumber: true,
      tableId: true,
      status: true,
      paymentStatus: true,
      covers: true,
      servedBy: { select: { id: true, firstName: true, lastName: true } },
    },
  })
  if (!order) throw new NotFoundError('Order not found or does not belong to this venue')
  // Antes que «ya está cerrada»: la cola puede repetir el cambio cuando la cuenta ya se cobró en su mesa nueva (hz:dcc82294:D6).
  if (order.tableId === targetTableId) throw new BadRequestError('La cuenta ya está en esa mesa', CUENTA_YA_EN_ESA_MESA)
  if (['COMPLETED', 'CANCELLED', 'DELETED'].includes(order.status))
    throw new BadRequestError('La cuenta ya está cerrada — no se puede mover')
  if (order.paymentStatus === PaymentStatus.PAID) throw new BadRequestError('La cuenta ya está pagada — no se puede mover')
  // Pedido en línea con la tarjeta apartada (sin cobrar): en una mesa se ofrecería el cobro de siempre ⇒ 409, antes de escribir.
  await assertCardOrderMoneyFrozenInTx(tx, { venueId, orderId: order.id }, { soloRebaja: true })
  const destination = scope.tables.find(table => table.id === targetTableId)!
  if (destination.currentOrderId || destination.status === 'OCCUPIED')
    throw new BadRequestError(`La mesa ${destination.number} ya tiene una cuenta abierta`)
  if (destination.status === TableStatus.RESERVED) throw new BadRequestError(`La mesa ${destination.number} está reservada`)

  // UNIQUE currentOrderId: release every captured source pointer before claiming the destination.
  const pointerIds = scope.tables.filter(table => table.currentOrderId === order.id).map(table => table.id)
  if (pointerIds.length)
    await tx.table.updateMany({
      where: { venueId, id: { in: pointerIds }, currentOrderId: order.id },
      data: { status: 'AVAILABLE', currentOrderId: null },
    })
  await tx.order.update({ where: { id: order.id }, data: { tableId: destination.id } })
  const reconciled = await reconcileTableAfterOrderRemovedInTransaction(tx, scope, order.id)
  const target = await tx.table.update({
    where: { id: destination.id },
    data: { status: 'OCCUPIED', currentOrderId: order.id },
    select: tableSelect,
  })
  const sourceTable = reconciled.tables.find(table => table.id === order.tableId) ?? null
  const affectedRefs: HttpEnvelope['affectedRefs'] = [
    { kind: 'Order', id: order.id },
    ...[...reconciled.tables, target].map(table => ({ kind: 'Table' as const, id: table.id })),
  ]
  return { order, sourceTable, target, affectedRefs }
}

export async function publishMovedOrder(
  venueId: string,
  result: Awaited<ReturnType<typeof moveOrderToTableInTransaction>>,
  staffId?: string,
): Promise<void> {
  const { order, sourceTable, target } = result
  logger.info(`✅ [TABLE SERVICE] Order ${order.orderNumber} moved to table ${target.number}`)
  const broadcastingService = socketManager.getBroadcastingService()
  if (broadcastingService) {
    const waiter = order.servedBy ? { id: order.servedBy.id, name: `${order.servedBy.firstName} ${order.servedBy.lastName}` } : null
    if (sourceTable)
      broadcastingService.broadcastToVenue(venueId, SocketEventType.TABLE_STATUS_CHANGE, {
        tableId: sourceTable.id,
        tableNumber: sourceTable.number,
        status: sourceTable.status,
        orderId: null,
        orderNumber: null,
        covers: null,
        waiter: null,
      })
    broadcastingService.broadcastToVenue(venueId, SocketEventType.TABLE_STATUS_CHANGE, {
      tableId: target.id,
      tableNumber: target.number,
      status: 'OCCUPIED',
      orderId: order.id,
      orderNumber: order.orderNumber,
      covers: comensalesParaLaApp(order.covers),
      waiter,
    })
  }
}

export async function moveOrderToTable(venueId: string, orderId: string, targetTableId: string): Promise<void> {
  const result = await prisma.$transaction(tx => moveOrderToTableInTransaction(tx, venueId, orderId, targetTableId), ORDER_LOCK_WAIT_BUDGET)
  await publishMovedOrder(venueId, result)
}

/**
 * TABLE_SERVICE — reconcile a table's occupancy after one of its bound orders
 * is removed by a path OTHER than moveOrderToTable (Fix 1, "zombie table",
 * 2026-08-07 — `/tpv` layer only, see
 * .superpowers/sdd/2026-07-24-tpv-plan-b-superficie-tpv-server/zombie-table-and-staff-picker.md).
 *
 * 🔴 Root cause this closes: `mergeOrders`' own table-release step
 * (`src/services/mobile/order.mobile.service.ts` — FROZEN, iOS/Android build
 * against it in parallel sessions) only frees/repoints a table when
 * `Table.currentOrderId === source.id`. A child order created by
 * SPLIT_ORDER/SPLIT_BY_SEAT never gets `Table.currentOrderId` pointed at it
 * (see splitOrderItems' own comment on that), so when that child is later the
 * table's LAST open order and gets merged away, the lookup misses, the
 * release silently no-ops, and the table stays OCCUPIED with openOrders: []
 * forever — reproduced twice on hardware, endpoint even returns `tableFreed:
 * false`.
 *
 * Since `/mobile` cannot be touched, this reconciles from the `/tpv` layer
 * instead — called by order-table.tpv.controller.ts's `mergeOrders` AFTER the
 * shared service succeeds. Mirrors `moveOrderToTable`'s sibling-reconciliation
 * above: looks up the removed order's OWN `tableId` (the FK, always correct —
 * unlike the denormalized `currentOrderId` pointer that caused the bug) and
 * sets the table to whatever the remaining LIVE siblings on that table imply.
 * Idempotent — safe to call even when the shared service already released the
 * table correctly (no sibling found twice → same no-op write).
 */
export async function reconcileTableAfterOrderRemovedInTransaction(
  tx: Prisma.TransactionClient,
  scope: LockedTableScope,
  removedOrderId: string,
): Promise<{ tableFreed: boolean; tables: TableRow[] }> {
  const removed = scope.orders.find(o => o.id === removedOrderId)
  const relevant = scope.tables.filter(t => t.id === removed?.tableId || t.currentOrderId === removedOrderId)
  const tables: TableRow[] = []
  for (const table of relevant) {
    // Ola 9 (r13 daño 1): una hermana ya PAGADA (liquidada desde el DASHBOARD, aunque siga CONFIRMED) no retiene la mesa, como en
    // `clearTable` (`CUENTA_VIVA_SIN_PAGAR`).
    const vivas = scope.orders.filter(o => o.id !== removedOrderId && o.tableId === table.id && esCuentaVivaSinPagar(o))
    // D71 (Codex r3 #1): si la cuenta que se va NO era la principal y la principal sigue viva en la mesa, se queda. Antes se
    // re-apuntaba siempre a la más antigua: mover o cancelar la cuenta aparte de una mesa sin red le quitaba el lugar a la del otro.
    const sibling =
      vivas.find(o => o.id === table.currentOrderId) ??
      vivas.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))[0]
    tables.push(
      await tx.table.update({
        where: { id: table.id },
        data: sibling ? { status: 'OCCUPIED', currentOrderId: sibling.id } : { status: 'AVAILABLE', currentOrderId: null },
        select: tableSelect,
      }),
    )
  }
  return { tableFreed: tables.some(t => t.status === 'AVAILABLE' && t.currentOrderId === null), tables }
}

export async function reconcileTableAfterOrderRemoved(venueId: string, removedOrderId: string): Promise<{ tableFreed: boolean }> {
  const reconciled = await prisma.$transaction(async tx => {
    const existing = await tx.order.findFirst({ where: { id: removedOrderId, venueId }, select: { id: true } })
    if (!existing) return { tableFreed: false, tables: [] }
    const scope = await lockTableOrderScope(tx, { venueId, orderIds: [removedOrderId] })
    return reconcileTableAfterOrderRemovedInTransaction(tx, scope, removedOrderId)
  }, ORDER_LOCK_WAIT_BUDGET)
  const broadcastingService = socketManager.getBroadcastingService()
  for (const table of reconciled.tables) {
    logger.info(`✅ [TABLE SERVICE] Table ${table.number} reconciled after order removal`)
    if (broadcastingService)
      broadcastingService.broadcastToVenue(venueId, SocketEventType.TABLE_STATUS_CHANGE, {
        tableId: table.id,
        tableNumber: table.number,
        status: table.status,
        orderId: table.currentOrderId,
        orderNumber: null,
        covers: null,
        waiter: null,
      })
  }
  return { tableFreed: reconciled.tableFreed }
}

/**
 * TABLE_SERVICE — reassign an OPEN check to another waiter (Square's
 * "Asignar"). Sales attribution (tips, corte) follows servedById.
 */
export async function assignOrderWaiterInTransaction(tx: Prisma.TransactionClient, venueId: string, orderId: string, staffId: string) {
  if (!(await lockExistingOrderForPayment(tx, { venueId, orderId })))
    throw new NotFoundError('Order not found or does not belong to this venue')

  const order = await tx.order.findFirst({
    where: { id: orderId, venueId },
    select: { id: true, orderNumber: true, status: true, paymentStatus: true, tableId: true, covers: true, workOrderId: true },
  })
  if (!order) {
    throw new NotFoundError('Order not found or does not belong to this venue')
  }
  exigirQueNoSeaDeEncargo(order.workOrderId)
  if (['COMPLETED', 'CANCELLED', 'DELETED'].includes(order.status)) {
    throw new BadRequestError('La cuenta ya está cerrada — no se puede reasignar')
  }

  const staffVenue = await tx.staffVenue.findFirst({
    where: { staffId, venueId },
    include: { staff: { select: { id: true, firstName: true, lastName: true } } },
  })
  if (!staffVenue) {
    throw new BadRequestError('Staff member not found or not assigned to this venue')
  }

  await tx.order.update({ where: { id: order.id }, data: { servedById: staffId } })

  const staffName = `${staffVenue.staff.firstName} ${staffVenue.staff.lastName}`.trim()
  return { data: { staffName }, order, staff: staffVenue.staff }
}

export async function publishOrderWaiterAssignment(
  venueId: string,
  result: Awaited<ReturnType<typeof assignOrderWaiterInTransaction>>,
): Promise<void> {
  const {
    order,
    staff,
    data: { staffName },
  } = result
  try {
    logger.info(`✅ [TABLE SERVICE] Order ${order.orderNumber} assigned to ${staffName}`)

    // Floor payloads poll the waiter, but broadcast so open floor plans refresh.
    const broadcastingService = socketManager.getBroadcastingService()
    if (broadcastingService && order.tableId) {
      const table = await prisma.table.findUnique({ where: { id: order.tableId }, select: { id: true, number: true } })
      if (table) {
        broadcastingService.broadcastToVenue(venueId, SocketEventType.TABLE_STATUS_CHANGE, {
          tableId: table.id,
          tableNumber: table.number,
          status: 'OCCUPIED',
          orderId: order.id,
          orderNumber: order.orderNumber,
          covers: comensalesParaLaApp(order.covers),
          waiter: { id: staff.id, name: staffName },
        })
      }
    }
  } catch (error) {
    logger.error('[TABLE SERVICE] Error broadcasting waiter assignment after commit', { orderId: order.id, error })
  }
}

export async function assignOrderWaiter(venueId: string, orderId: string, staffId: string): Promise<{ staffName: string }> {
  logger.info(`👤 [TABLE SERVICE] Assigning order ${orderId} to staff ${staffId}`)
  const result = await prisma.$transaction(tx => assignOrderWaiterInTransaction(tx, venueId, orderId, staffId), ORDER_LOCK_WAIT_BUDGET)
  await publishOrderWaiterAssignment(venueId, result)
  return result.data
}

/**
 * Create a new table
 */
export async function createTable(
  venueId: string,
  data: {
    number: string
    capacity: number
    shape: string
    rotation?: number
    positionX?: number
    positionY?: number
    areaId?: string | null
  },
): Promise<TableStatusResponse> {
  logger.info(`➕ [TABLE SERVICE] Creating table - Number: ${data.number}, Capacity: ${data.capacity}`)

  // Validate venue exists
  const venue = await prisma.venue.findUnique({
    where: { id: venueId },
  })

  if (!venue) {
    throw new NotFoundError(`Venue not found: ${venueId}`)
  }

  // Validate number is unique (una ficha de barra con ese número cede abajo, al crear)
  const existingTable = await prisma.table.findFirst({
    where: {
      venueId,
      number: data.number,
      isTabSlot: false,
    },
  })

  if (existingTable) {
    throw new BadRequestError(`Table number ${data.number} already exists`)
  }

  // Validate area exists if provided
  if (data.areaId) {
    const area = await prisma.area.findFirst({
      where: { id: data.areaId, venueId },
    })

    if (!area) {
      throw new NotFoundError(`Area not found in venue ${venueId}`)
    }
  }

  // Validate capacity is positive
  if (data.capacity < 1) {
    throw new BadRequestError(`Capacity must be at least 1`)
  }

  // Validate shape is valid
  if (!['ROUND', 'SQUARE', 'RECTANGLE'].includes(data.shape)) {
    throw new BadRequestError(`Invalid shape: ${data.shape}`)
  }

  // Validate coordinates if provided (0-1 range)
  if (data.positionX !== undefined && (data.positionX < 0 || data.positionX > 1)) {
    throw new BadRequestError(`Invalid positionX: ${data.positionX}. Must be between 0 and 1`)
  }
  if (data.positionY !== undefined && (data.positionY < 0 || data.positionY > 1)) {
    throw new BadRequestError(`Invalid positionY: ${data.positionY}. Must be between 0 and 1`)
  }

  // Create table
  const newTable = await prisma.$transaction(async tx => {
    await cederNumeroDeFicha(tx, venueId, data.number)
    return tx.table.create({
      data: {
        venueId,
        number: data.number,
        capacity: data.capacity,
        shape: data.shape as TableShape,
        rotation: data.rotation ?? 0,
        positionX: data.positionX ?? 0.5, // Default to center
        positionY: data.positionY ?? 0.5,
        areaId: data.areaId ?? undefined, // Convert null to undefined for Prisma
        qrCode: `table-${venueId}-${data.number}-${Date.now()}`, // Generate unique QR code
        status: 'AVAILABLE',
      },
      include: {
        area: {
          select: { id: true, name: true },
        },
      },
    })
  })

  logger.info(`✅ [TABLE SERVICE] Table ${newTable.number} created successfully`)

  // Return formatted response
  return {
    id: newTable.id,
    number: newTable.number,
    capacity: newTable.capacity,
    positionX: newTable.positionX,
    positionY: newTable.positionY,
    shape: newTable.shape,
    rotation: newTable.rotation,
    status: newTable.status,
    areaId: newTable.areaId,
    areaName: newTable.area?.name || null,
    isTabSlot: newTable.isTabSlot,
    currentOrder: null, // New tables don't have orders
  }
}

/** Las fichas de barra (cuentas con nombre) no tienen lugar en el plano y nunca se borran: las mantiene el servidor. */
const FICHA_NO_SE_EDITA = 'Los lugares de barra no se acomodan, editan ni borran: los mantiene Avoqado'

/**
 * Update table position on floor plan
 * Coordinates are normalized 0-1 values (relative to venue canvas)
 */
export async function updateTablePosition(
  venueId: string,
  tableId: string,
  positionX: number,
  positionY: number,
): Promise<{ id: string; number: string; positionX: number; positionY: number }> {
  logger.info(`📍 [TABLE SERVICE] Updating table position - Table: ${tableId}, X: ${positionX}, Y: ${positionY}`)

  // Validate table exists and belongs to venue
  const table = await prisma.table.findFirst({
    where: { id: tableId, venueId },
  })

  if (!table) {
    throw new NotFoundError(`Table not found in venue ${venueId}`)
  }
  if (table.isTabSlot) throw new BadRequestError(FICHA_NO_SE_EDITA, 'TAB_SLOT_NOT_ALLOWED')

  // Validate coordinates are in valid range (0-1)
  if (positionX < 0 || positionX > 1 || positionY < 0 || positionY > 1) {
    throw new BadRequestError(`Invalid coordinates. Position values must be between 0 and 1 (X: ${positionX}, Y: ${positionY})`)
  }

  // Update table position
  const updatedTable = await prisma.table.update({
    where: { id: tableId },
    data: {
      positionX,
      positionY,
    },
    select: {
      id: true,
      number: true,
      positionX: true,
      positionY: true,
    },
  })

  logger.info(`✅ [TABLE SERVICE] Table ${table.number} position updated to (${positionX}, ${positionY})`)

  // Return with non-null assertion since we just set these values
  return {
    id: updatedTable.id,
    number: updatedTable.number,
    positionX: updatedTable.positionX!,
    positionY: updatedTable.positionY!,
  }
}

/**
 * Update table properties (number, capacity, shape, rotation, areaId)
 */
export async function updateTable(
  venueId: string,
  tableId: string,
  data: {
    number?: string
    capacity?: number
    shape?: string
    rotation?: number
    areaId?: string | null
  },
): Promise<TableStatusResponse> {
  logger.info(`🔧 [TABLE SERVICE] Updating table - Table: ${tableId}, Data: ${JSON.stringify(data)}`)

  // Validate table exists and belongs to venue
  const table = await prisma.table.findFirst({
    where: { id: tableId, venueId },
  })

  if (!table) {
    throw new NotFoundError(`Table not found in venue ${venueId}`)
  }
  if (table.isTabSlot) throw new BadRequestError(FICHA_NO_SE_EDITA, 'TAB_SLOT_NOT_ALLOWED')

  // Validate area exists if provided
  if (data.areaId) {
    const area = await prisma.area.findFirst({
      where: { id: data.areaId, venueId },
    })

    if (!area) {
      throw new NotFoundError(`Area not found in venue ${venueId}`)
    }
  }

  // Validate number is unique if being changed (una ficha de barra con ese número cede abajo, al escribir)
  if (data.number && data.number !== table.number) {
    const existingTable = await prisma.table.findFirst({
      where: {
        venueId,
        number: data.number,
        id: { not: tableId },
        isTabSlot: false,
      },
    })

    if (existingTable) {
      throw new BadRequestError(`Table number ${data.number} already exists`)
    }
  }

  // Validate capacity is positive
  if (data.capacity !== undefined && data.capacity < 1) {
    throw new BadRequestError(`Capacity must be at least 1`)
  }

  // Validate shape is valid
  if (data.shape && !['ROUND', 'SQUARE', 'RECTANGLE'].includes(data.shape)) {
    throw new BadRequestError(`Invalid shape: ${data.shape}`)
  }

  // Update table
  const updatedTable = await prisma.$transaction(async tx => {
    if (data.number && data.number !== table.number) await cederNumeroDeFicha(tx, venueId, data.number)
    return tx.table.update({
      where: { id: tableId },
      data: {
        ...(data.number !== undefined && { number: data.number }),
        ...(data.capacity !== undefined && { capacity: data.capacity }),
        ...(data.shape !== undefined && { shape: data.shape as TableShape }),
        ...(data.rotation !== undefined && { rotation: data.rotation }),
        ...(data.areaId !== undefined && { areaId: data.areaId ?? undefined }),
      },
      include: {
        area: {
          select: { id: true, name: true },
        },
        currentOrder: {
          include: {
            items: {
              include: {
                product: {
                  select: { id: true, name: true },
                },
                modifiers: EXTRAS_DEL_RENGLON,
              },
            },
            servedBy: {
              select: { id: true, firstName: true, lastName: true },
            },
          },
        },
      },
    })
  })

  logger.info(`✅ [TABLE SERVICE] Table ${updatedTable.number} updated successfully`)

  // Return formatted response
  return {
    id: updatedTable.id,
    number: updatedTable.number,
    capacity: updatedTable.capacity,
    positionX: updatedTable.positionX,
    positionY: updatedTable.positionY,
    shape: updatedTable.shape,
    rotation: updatedTable.rotation,
    status: updatedTable.status,
    areaId: updatedTable.areaId,
    areaName: updatedTable.area?.name || null,
    isTabSlot: updatedTable.isTabSlot,
    currentOrder: updatedTable.currentOrder
      ? {
          id: updatedTable.currentOrder.id,
          orderNumber: updatedTable.currentOrder.orderNumber,
          covers: comensalesParaLaApp(updatedTable.currentOrder.covers),
          total: Number(updatedTable.currentOrder.total),
          itemCount: updatedTable.currentOrder.items.length,
          version: updatedTable.currentOrder.version,
          items: updatedTable.currentOrder.items.map(item => ({
            id: item.id,
            productName: item.productName || item.product?.name || 'Unknown',
            quantity: item.quantity,
            unitPrice: Number(item.unitPrice),
            total: Number(item.total),
            course: item.course ?? null,
            isCortesia: item.isCortesia,
            cortesiaReason: item.cortesiaReason,
            modifiers: extrasParaLaApp(item.modifiers),
          })),
          waiter: updatedTable.currentOrder.servedBy
            ? {
                id: updatedTable.currentOrder.servedBy.id,
                name: `${updatedTable.currentOrder.servedBy.firstName} ${updatedTable.currentOrder.servedBy.lastName}`,
              }
            : null,
          createdAt: updatedTable.currentOrder.createdAt,
        }
      : null,
  }
}

/**
 * Delete a table (soft delete by setting active = false)
 */
export async function deleteTable(venueId: string, tableId: string): Promise<void> {
  logger.info(`🗑️ [TABLE SERVICE] Deleting table - Table: ${tableId}`)

  const table = await prisma.$transaction(async tx => {
    await lockTableOrderScope(tx, { venueId, orderIds: [], tableIds: [tableId] }).catch(error => {
      if (
        error instanceof NotFoundError &&
        (error.message === 'Venue not found' || error.message === 'Table not found or does not belong to this venue')
      ) {
        throw new NotFoundError(`Table not found in venue ${venueId}`)
      }
      throw error
    })
    // Validate table exists and belongs to venue
    const table = await tx.table.findFirst({
      where: { id: tableId, venueId },
    })

    if (!table) {
      throw new NotFoundError(`Table not found in venue ${venueId}`)
    }
    if (table.isTabSlot) throw new BadRequestError(FICHA_NO_SE_EDITA, 'TAB_SLOT_NOT_ALLOWED')

    // Check if table has active order
    if (table.currentOrderId) {
      const order = await tx.order.findUnique({
        where: { id: table.currentOrderId },
        select: { paymentStatus: true, orderNumber: true },
      })

      if (order && order.paymentStatus !== PaymentStatus.PAID) {
        throw new BadRequestError(`Cannot delete table with active unpaid order ${order.orderNumber}`)
      }
    }

    // Soft delete table by setting active = false
    await tx.table.update({
      where: { id: tableId },
      data: {
        active: false,
      },
    })

    return table
  }, ORDER_LOCK_WAIT_BUDGET)

  logger.info(`✅ [TABLE SERVICE] Table ${table.number} deleted (soft delete)`)
}

export async function setTableStatusInTransaction(tx: Prisma.TransactionClient, venueId: string, tableId: string, status: TableStatus) {
  // El estado de una ficha de barra lo deciden sus cuentas: no se reserva ni se cambia a mano.
  await rechazarSiEsFicha(tx, venueId, tableId, 'Un lugar de barra no cambia de estado a mano: lo deciden sus cuentas')
  const scope = await lockTableOrderScope(tx, { venueId, orderIds: [], tableIds: [tableId] })
  const table = scope.tables[0]
  if (
    status === TableStatus.AVAILABLE &&
    (table.currentOrderId || scope.orders.some(o => o.tableId === tableId && !['COMPLETED', 'CANCELLED', 'DELETED'].includes(o.status)))
  ) {
    throw new BadRequestError(`La mesa ${table.number} tiene una cuenta abierta — ciérrala o cóbrala antes de marcarla disponible.`)
  }
  return tx.table.update({ where: { id: tableId }, data: { status }, select: { number: true, status: true } })
}
