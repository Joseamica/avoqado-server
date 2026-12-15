import { PurchaseOrderItemStatus, PurchaseOrderStatus } from '@prisma/client'
import { Decimal } from '@prisma/client/runtime/library'

import AppError from '../../errors/AppError'
import {
  calcularTotalesDeOrden,
  calcularTotalesPorRenglon,
  importeDeTasa,
  importeDelRenglon,
  ordenPorRenglon,
  purchaseOrderAmountOverflow,
  purchaseOrderHeaderOverflow,
  type IvaCompra,
} from './purchaseOrderAmounts'

/**
 * «Cerrar lo que falta» de una orden de compra (hz:5e629f81:D1), como el «Cancelado» de Square y la edición del pedido de CONTPAQi:
 * lo pedido de cada renglón que se cierra baja a lo recibido, su importe y la cabecera se recalculan con la MISMA cuenta que crear y
 * editar, y lo pedido al principio se guarda aparte (`quantityOrderedOriginal`) para el cumplimiento del proveedor. Así todo lector
 * que mira «pedido − recibido» (estado, «ya pedido», la tablet) queda bien sin cambiarlo.
 *
 * Pura a propósito: la usan la vista previa y el cierre, así nunca dicen cosas distintas.
 */

export type RenglonParaCerrar = {
  id: string
  nombre: string
  unidad: string
  quantityOrdered: Decimal
  quantityReceived: Decimal
  quantityOrderedOriginal: Decimal | null
  unitPrice: Decimal
  total: Decimal
  ivaCompra: string | null
  receiveStatus: PurchaseOrderItemStatus
}

export type OrdenParaCerrar = {
  status: PurchaseOrderStatus
  subtotal: Decimal
  taxAmount: Decimal
  taxRate: Decimal
  commission: Decimal
  commissionRate: Decimal
  total: Decimal
  items: RenglonParaCerrar[]
}

export type RenglonCerrado = {
  id: string
  nombre: string
  unidad: string
  /** pendiente: la persona lo eligió · descartado: ya estaba «Dañado» o «No se tramitará» y entra siempre (Codex r1 #5, r3 #2). */
  tipo: 'pendiente' | 'descartado'
  receiveStatusNuevo: PurchaseOrderItemStatus
  pedidoAntes: Decimal
  recibido: Decimal
  cerrado: Decimal
  original: Decimal
  importeAntes: Decimal
  importeDespues: Decimal
}

type Cabecera = { subtotal: Decimal; taxAmount: Decimal; commission: Decimal; total: Decimal }

export type Cierre = {
  renglones: RenglonCerrado[]
  cabeceraAntes: Cabecera
  cabeceraDespues: Cabecera & { taxRate: Decimal }
}

export const TEXTO_NO_PENDIENTE = 'Ese renglón ya no está pendiente.'
export const TEXTO_CABECERA_DEL_CFDI =
  'No se puede cerrar lo que falta de esta orden: su impuesto no sale de su tasa (vino de la factura del proveedor o se capturó a mano).'

const esPendiente = (i: RenglonParaCerrar) =>
  (i.receiveStatus === PurchaseOrderItemStatus.PENDING || i.receiveStatus === PurchaseOrderItemStatus.RECEIVED) &&
  new Decimal(i.quantityReceived).lessThan(i.quantityOrdered)

const esDescartado = (i: RenglonParaCerrar) =>
  (i.receiveStatus === PurchaseOrderItemStatus.DAMAGED || i.receiveStatus === PurchaseOrderItemStatus.NOT_PROCESSED) &&
  new Decimal(i.quantityOrdered).greaterThan(new Decimal(i.quantityReceived))

/** Lo que todavía espera mercancía: lo que la persona elige cerrar. */
export function pendientesDe(orden: OrdenParaCerrar): RenglonParaCerrar[] {
  return orden.items.filter(esPendiente)
}

export function calcularCierre(orden: OrdenParaCerrar, itemIds: string[]): Cierre {
  const elegidos = new Set(itemIds)
  const pendientes = new Set(pendientesDe(orden).map(i => i.id))
  if ([...elegidos].some(id => !pendientes.has(id))) {
    throw new AppError(TEXTO_NO_PENDIENTE, 409, true, 'PURCHASE_ORDER_ITEM_NOT_PENDING')
  }

  const renglones: RenglonCerrado[] = []
  const nuevos = orden.items.map(item => {
    // Lo ya «Dañado» o «No se tramitará» entra SIEMPRE: la ficha ya lo resta del total y la cabecera no; dejarlo fuera guardaba $216
    // mientras la ficha decía $116 (Codex r3 #2). Quien lo va a corregir lo hace antes de cerrar (la ventana lo dice).
    const tipo = elegidos.has(item.id) ? 'pendiente' : esDescartado(item) ? 'descartado' : null
    if (!tipo) return item
    // Siempre lo recibido: un descartado tiene recibido 0, y así ningún renglón queda con más recibido que pedido.
    const recibido = new Decimal(item.quantityReceived)
    const importeDespues = importeDelRenglon({ unitPrice: item.unitPrice, quantityOrdered: recibido })
    const receiveStatusNuevo =
      tipo === 'descartado'
        ? item.receiveStatus
        : recibido.greaterThan(0)
          ? PurchaseOrderItemStatus.RECEIVED
          : PurchaseOrderItemStatus.NOT_PROCESSED
    renglones.push({
      id: item.id,
      nombre: item.nombre,
      unidad: item.unidad,
      tipo,
      receiveStatusNuevo,
      pedidoAntes: new Decimal(item.quantityOrdered),
      recibido,
      cerrado: new Decimal(item.quantityOrdered).sub(recibido),
      original: new Decimal(item.quantityOrderedOriginal ?? item.quantityOrdered),
      importeAntes: new Decimal(item.total),
      importeDespues,
    })
    return { ...item, quantityOrdered: recibido, total: importeDespues }
  })

  const cabeceraAntes: Cabecera = {
    subtotal: new Decimal(orden.subtotal),
    taxAmount: new Decimal(orden.taxAmount),
    commission: new Decimal(orden.commission),
    total: new Decimal(orden.total),
  }

  let cabeceraDespues: Cierre['cabeceraDespues']
  if (ordenPorRenglon(orden)) {
    const t = calcularTotalesPorRenglon(
      nuevos.map(i => ({ unitPrice: i.unitPrice, quantityOrdered: i.quantityOrdered, ivaCompra: i.ivaCompra as IvaCompra })),
      orden.commissionRate,
    )
    cabeceraDespues = { subtotal: t.subtotal, taxAmount: t.taxAmount, commission: t.commission, total: t.totalAmount, taxRate: t.taxRate }
  } else {
    // D51: el IVA y la comisión guardados tienen que salir EXACTOS de sus tasas sobre el subtotal guardado. Una orden armada desde el
    // CFDI guarda el IVA del XML con la tasa en 0 (y a veces mezcla tasas o IEPS): prorratearlo lo trasladaría al artículo equivocado
    // (Codex r1 #7), y con un centavo de tolerancia una de $0.06 + $0.01 de IVA del XML pasaba (r2 #5). No se recalcula aquí.
    const saleDeSuTasa = (guardado: Decimal, tasa: Decimal) => new Decimal(guardado).equals(importeDeTasa(cabeceraAntes.subtotal, tasa))
    if (!saleDeSuTasa(cabeceraAntes.taxAmount, orden.taxRate) || !saleDeSuTasa(cabeceraAntes.commission, orden.commissionRate)) {
      throw new AppError(TEXTO_CABECERA_DEL_CFDI, 400, true, 'PURCHASE_ORDER_HEADER_NOT_DERIVABLE')
    }
    // El subtotal es la suma de los importes que quedan (Codex r1 #6: restarle al subtotal viejo podía dar negativo).
    const subtotal = nuevos.reduce((s, i) => s.add(i.total), new Decimal(0))
    const t = calcularTotalesDeOrden(subtotal, orden.taxRate, orden.commissionRate)
    cabeceraDespues = {
      subtotal: t.subtotal,
      taxAmount: t.taxAmount,
      commission: t.commission,
      total: t.totalAmount,
      taxRate: new Decimal(orden.taxRate),
    }
  }

  const overflow =
    renglones.map(r => purchaseOrderAmountOverflow('importe del renglón', r.importeDespues)).find(Boolean) ??
    purchaseOrderHeaderOverflow({ ...cabeceraDespues, totalAmount: cabeceraDespues.total })
  if (overflow) throw new AppError(overflow, 400)

  return { renglones, cabeceraAntes, cabeceraDespues }
}
