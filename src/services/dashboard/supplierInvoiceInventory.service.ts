import { createHash } from 'node:crypto'
import cuid from 'cuid'
import { Prisma, PurchaseOrderItemStatus, PurchaseOrderStatus, Unit } from '@prisma/client'
import { Decimal } from '@prisma/client/runtime/library'
import prisma from '../../utils/prismaClient'
import { BadRequestError, ConflictError, NotFoundError } from '../../errors/AppError'
import { areUnitsCompatible, convertUnit } from '../../utils/unitConversion'
import { fitsInventory } from '../../utils/productPresentations'
import { applyItemReceiveStatusInTx, apartarFolio } from './purchaseOrder.service'
import { costosDeLaEntrada } from './fifoBatch.service'
import { recalcularRecetasDeInsumosSinEsperar } from './costRecalculationTrigger.service'
import { invoicePurchaseUnit } from './invoicePurchaseUnit'
import { logAction, type LogActionParams } from './activity-log.service'
import { createSupplierInTx } from './supplier.service'
import { mismoNombre } from '../../utils/mismoNombre'
import { withDeadlockRetry } from '../../utils/serializableRetry'
import { COSTO_POR_UNIDAD_MAXIMO, DECIMALES_DEL_COSTO_POR_UNIDAD } from '../inventory/decimalesDelCosto'
import { modoDeLotesEnTx } from '../inventory/modoDeLotes'

const MAX_LINES = 200
const receiveStatuses: PurchaseOrderStatus[] = [PurchaseOrderStatus.APPROVED, PurchaseOrderStatus.CONFIRMED, PurchaseOrderStatus.SHIPPED]

const ordenModificada = () =>
  new ConflictError('La orden fue modificada o ya tiene una recepción parcial. Revisa y recibe desde la orden para conservar su historial.')

async function buildReview(db: Prisma.TransactionClient, venueId: string, invoiceId: string, includeIeps = false) {
  const invoice = await db.purchaseOrderInvoice.findFirst({
    where: { id: invoiceId, venueId },
    include: {
      supplier: true,
      purchaseOrder: { include: { items: { take: MAX_LINES + 1 } } },
      // El saldo del producto de reventa para la cuenta del saldo al entrar (Codex r5 #8).
      lines: {
        take: MAX_LINES + 1,
        orderBy: { id: 'asc' },
        include: { rawMaterial: true, product: { include: { inventory: { select: { currentStock: true } } } } },
      },
    },
  })
  if (!invoice) throw new NotFoundError('Factura no encontrada en este negocio.')
  if (invoice.inventoryReceivedAt || invoice.purchaseOrder?.status === PurchaseOrderStatus.RECEIVED) {
    throw new ConflictError('Esta factura ya fue recibida. No se volverá a sumar al inventario.')
  }
  if (invoice.purchaseOrderId && !invoice.inventoryPreparedAt) {
    throw new ConflictError('Esta factura ya está ligada a una orden. Recibe la mercancía desde esa orden para evitar duplicarla.')
  }
  if (invoice.inventoryPreparedAt && !invoice.purchaseOrder)
    throw new ConflictError('La orden preparada ya no existe. Revisa su historial antes de crear otra entrada.')
  if (invoice.purchaseOrder && !receiveStatuses.includes(invoice.purchaseOrder.status)) {
    throw new ConflictError('La compra debe estar autorizada y sin recepciones parciales antes de recibir desde esta factura.')
  }
  if (invoice.cfdiType !== 'I')
    throw new BadRequestError(
      'Sólo un CFDI de ingreso (tipo I) permite preparar una compra. Las notas de crédito y complementos no son entradas de inventario.',
    )
  if (invoice.currency !== 'MXN')
    throw new BadRequestError(
      'Para recibir inventario se necesita un XML con moneda MXN verificada. Las facturas antiguas sin moneda y otras monedas requieren revisión.',
    )
  if (
    ![invoice.subtotalCents, invoice.descuentoCents, invoice.ivaCents, invoice.iepsCents, invoice.totalCents].every(
      n => Number.isSafeInteger(n) && n >= 0,
    )
  )
    throw new BadRequestError('El importe total o los impuestos del XML no son válidos.')
  if (!invoice.uuid) throw new BadRequestError('El XML debe estar timbrado y tener folio fiscal.')
  if (!invoice.lines.length || invoice.lines.length > MAX_LINES)
    throw new BadRequestError(`La recepción admite de 1 a ${MAX_LINES} renglones. Divide la compra en órdenes si excede este límite.`)

  const supplierRfc = invoice.emisorRfc.trim().toUpperCase()
  if (!supplierRfc) throw new BadRequestError('El XML no tiene RFC del emisor. Revisa el comprobante.')
  const suppliers = await db.supplier.findMany({
    where: { venueId, taxId: { equals: supplierRfc, mode: 'insensitive' } },
    take: 2,
    orderBy: { id: 'asc' },
  })
  if (suppliers.length > 1)
    throw new ConflictError('Hay varios proveedores con el RFC de esta factura. Revisa sus registros en Proveedores.')
  const supplier = invoice.supplier ?? suppliers[0]
  if (supplier && (supplier.venueId !== venueId || supplier.taxId?.trim().toUpperCase() !== supplierRfc)) {
    throw new BadRequestError('El proveedor ligado a esta factura no corresponde al negocio o al RFC del emisor. Revisa su registro.')
  }
  if (supplier && (!supplier.active || supplier.deletedAt))
    throw new BadRequestError('El proveedor está dado de baja. Reactívalo en Proveedores para recibir esta compra.')
  let supplierName = supplier?.name ?? (invoice.emisorNombre.trim() || supplierRfc)
  if (!supplier) {
    if (invoice.purchaseOrder) throw new ConflictError('La orden ya no tiene un proveedor válido. Revisa su historial.')
    const sameName = await db.supplier.findFirst({ where: { venueId, name: mismoNombre(supplierName) } })
    // A name alone cannot identify an issuer: preserve vendors with no RFC or a different RFC.
    if (sameName) supplierName = `${supplierName} (${supplierRfc})`
    if (sameName && (await db.supplier.findFirst({ where: { venueId, name: mismoNombre(supplierName) } })))
      throw new ConflictError(
        'El nombre y RFC del emisor coinciden con otro registro. Revisa los proveedores antes de preparar esta compra.',
      )
  }

  // A prepared order freezes the cost policy and presentation, like every existing purchase order.
  const includeIepsInCost = invoice.inventoryPreparedAt ? invoice.inventoryIncludeIeps === true : includeIeps
  const presentationLines = invoice.lines.filter(l => l.rawMaterialId && l.presentationName)
  const presentations =
    invoice.purchaseOrder || !presentationLines.length
      ? []
      : await db.rawMaterialPresentation.findMany({
          where: { venueId, OR: presentationLines.map(l => ({ rawMaterialId: l.rawMaterialId!, name: l.presentationName! })) },
          take: MAX_LINES,
        })
  let sumAmount = 0,
    sumDiscount = 0,
    sumIeps = 0
  // El saldo de cada insumo o producto de reventa con lo que ya sumaron los conceptos anteriores de esta factura (r4 #8, r5 #8): dos
  // conceptos del mismo artículo caben cada uno y juntos pueden desbordar la columna del saldo. La llave lleva el tipo: un insumo y un
  // producto son tablas distintas.
  const saldoAlEntrar = new Map<string, Decimal>()
  const lines = invoice.lines.map(line => {
    const target = line.rawMaterial ?? line.product
    if (!target || !!line.rawMaterialId === !!line.productId)
      throw new BadRequestError(`Identifica el producto o insumo de "${line.descripcion}" antes de recibir.`)
    if (target.venueId !== venueId) throw new BadRequestError('El producto o insumo no pertenece a esta sucursal.')
    if (target.deletedAt) throw new BadRequestError(`El producto o insumo "${target.name}" está dado de baja.`)
    if (!target.active) throw new BadRequestError(`El producto o insumo "${target.name}" está inactivo.`)
    const baseUnit = target.unit
    if (!baseUnit || (line.product && !line.product.trackInventory))
      throw new BadRequestError(`Activa el control de inventario y la unidad de "${target.name}".`)
    const quantity = new Decimal(line.cantidad)
    if (!quantity.isFinite() || quantity.lte(0) || quantity.decimalPlaces() > 3)
      throw new BadRequestError(`Cantidad inválida en "${line.descripcion}".`)
    if (
      ![line.importeCents, line.descuentoCents, line.iepsCents].every(n => Number.isSafeInteger(n) && n >= 0) ||
      line.descuentoCents > line.importeCents
    ) {
      throw new BadRequestError(`Importe o descuento inválido en "${line.descripcion}".`)
    }
    const orderItem = invoice.purchaseOrder?.items.find(i => i.id === line.purchaseOrderItemId)
    const presentation = line.presentationName
      ? presentations.find(p => p.rawMaterialId === line.rawMaterialId && p.name === line.presentationName)
      : null
    if (line.presentationName && !orderItem && !presentation) {
      // Preparada y sin su renglón: la orden se corrigió. Esa factura ya no se identifica; se recibe desde la orden.
      if (invoice.purchaseOrder) throw ordenModificada()
      throw new BadRequestError(
        `La presentación "${line.presentationName}" de "${target.name}" ya no existe. Vuelve a identificar el renglón.`,
      )
    }
    const factor = orderItem?.presentationFactor ?? presentation?.factorToBase ?? null
    if (line.presentationName && (!factor || !factor.isFinite() || factor.lte(0)))
      throw new BadRequestError(`Configura la presentación "${line.presentationName}" de "${target.name}" antes de recibir.`)
    if (line.productId && line.presentationName)
      throw new BadRequestError('Las presentaciones de compra de productos de reventa todavía requieren una orden manual.')
    const unit = line.presentationName ? baseUnit : (line.purchaseUnit ?? invoicePurchaseUnit(line.claveUnidad))
    const satUnit = invoicePurchaseUnit(line.claveUnidad)
    if (!line.presentationName && !satUnit)
      throw new BadRequestError(
        `La unidad SAT ${line.claveUnidad ?? 'sin unidad'} necesita una presentación explícita para recibir "${line.descripcion}". Configúrala en el insumo o usa una orden manual.`,
      )
    if (!line.presentationName && satUnit && unit !== satUnit)
      throw new BadRequestError(
        `La unidad de compra de "${line.descripcion}" no coincide con la unidad del XML. Usa una presentación explícita si necesita otra equivalencia.`,
      )
    if (!unit || !areUnitsCompatible(unit, baseUnit) || (line.productId && unit !== baseUnit)) {
      throw new BadRequestError(
        `Confirma la unidad o presentación de "${line.descripcion}". La unidad SAT ${line.claveUnidad ?? 'sin unidad'} no equivale a ${baseUnit}.`,
      )
    }
    // El XML timbrado del proveedor no se puede corregir (hz:b269897f:D1): la conversión de unidad (125.5 g → 0.1255 kg) se redondea
    // a los 3 decimales del inventario (la mitad hacia arriba, como la columna) y el renglón vale exacto el importe del CFDI
    // (`costAmount`), nunca la cantidad redondeada por el precio: 1,000.4 g a $1 el gramo quedan 1.000 kg por $1,000.40. Con
    // presentación no: lo recibido se vuelve a dividir entre el factor y contaría otras cajas (Codex r1 #3).
    const convertida = factor ? quantity.mul(factor) : convertUnit(quantity, unit, baseUnit)
    if (factor && !fitsInventory(quantity, factor))
      throw new BadRequestError(
        `Con la presentación "${line.presentationName}", la cantidad de "${target.name}" da más de 3 decimales. Identifica el renglón con otra o ajusta su equivalencia en el insumo.`,
      )
    const baseQuantity = convertida.isFinite() && !factor ? convertida.toDecimalPlaces(3) : convertida
    if (!baseQuantity.isFinite() || baseQuantity.lte(0) || baseQuantity.decimalPlaces() > 3 || baseQuantity.gt('999999999.999'))
      throw new BadRequestError(
        `La cantidad convertida de "${target.name}" excede la precisión del inventario. Usa una unidad base adecuada.`,
      )
    const netAmount = new Decimal(line.importeCents - line.descuentoCents).div(100)
    const costAmount = netAmount.add(includeIepsInCost ? new Decimal(line.iepsCents).div(100) : 0)
    // Costo por unidad con los decimales de la columna (8 desde hz:ca369b5a:D1; con 4, $1,000 ÷ 3 cajas en gramos se deformaba).
    const unitPrice = costAmount.div(quantity).toDecimalPlaces(DECIMALES_DEL_COSTO_POR_UNIDAD)
    const baseUnitCost = unitPrice.mul(quantity).div(baseQuantity).toDecimalPlaces(DECIMALES_DEL_COSTO_POR_UNIDAD)
    if (unitPrice.gt('999999.9999') || baseUnitCost.gt('999999.9999') || (costAmount.gt(0) && baseUnitCost.eq(0)))
      throw new BadRequestError(`El costo de "${target.name}" excede la precisión del inventario. Revisa su unidad base.`)
    // Los costos que escribirá la recepción al confirmar, con la MISMA cuenta del escritor (`costosDeLaEntrada`, hz:b269897f:D1,
    // r3 #6 y #7) y redondeados como sus columnas: el del lote y el de compra a 8 decimales, el del movimiento a 4. Lo que pasa aquí
    // no truena al confirmar (0.5 g a $600 serían $1,200,000 el kilo; 1,000,000.4 g a $1 el gramo, un movimiento de $1,000,000.40).
    if (line.rawMaterial) {
      const entra = costosDeLaEntrada(
        { unit, unitPrice, presentationFactor: factor },
        baseUnit,
        factor ? baseQuantity.div(factor) : quantity,
        baseQuantity,
      )
      if (
        [entra.costoDelLote, entra.costoDeCompra ?? 0].some(c =>
          new Decimal(c).toDecimalPlaces(DECIMALES_DEL_COSTO_POR_UNIDAD).gt(COSTO_POR_UNIDAD_MAXIMO),
        ) ||
        entra.costImpact.toDecimalPlaces(4).gt('999999.9999')
      )
        throw new BadRequestError(`El costo de "${target.name}" excede la precisión del inventario. Revisa su unidad base.`)
    }
    // El saldo al entrar, con la cuenta de cada escritor: el insumo suma la cantidad en su unidad base y el producto de reventa la
    // suma tal cual a su `Inventory` (su unidad del XML es la del producto, sin presentación; sin fila, la rechaza el escritor).
    // Sólo al RECIBIR (Codex r6 #8): preparar la compra no mete mercancía, y se puede preparar hoy y recibir cuando quepa.
    const recibe = !!invoice.purchaseOrder
    // El escritor de reventa sólo recibe a un producto con su fila de inventario y sin receta (`applyProductItemReceiveStatusInTx`,
    // hz:7dc9092c:D13): la revisión de RECIBIR usa el mismo filtro y el mismo texto, o lo que pasa «Revisar» truena al confirmar
    // (Codex r6 #7).
    if (recibe && line.product && (!line.product.inventory || line.product.inventoryMethod === 'RECIPE'))
      throw new BadRequestError(`El producto "${line.product.name}" no tiene inventario inicializado en esta sucursal.`)
    const llaveDelSaldo = line.rawMaterial ? `insumo:${line.rawMaterial.id}` : `producto:${line.product!.id}`
    const saldoDeHoy = line.rawMaterial ? line.rawMaterial.currentStock : (line.product!.inventory?.currentStock ?? 0)
    const saldo = (saldoAlEntrar.get(llaveDelSaldo) ?? new Decimal(saldoDeHoy)).add(baseQuantity)
    saldoAlEntrar.set(llaveDelSaldo, saldo)
    if (recibe && saldo.gt('999999999.999'))
      throw new BadRequestError(
        `La cantidad convertida de "${target.name}" excede la precisión del inventario. Usa una unidad base adecuada.`,
      )
    if (
      invoice.purchaseOrder &&
      (!orderItem ||
        !orderItem.quantityOrdered.eq(quantity) ||
        !orderItem.quantityReceived.eq(0) ||
        orderItem.rawMaterialId !== line.rawMaterialId ||
        orderItem.productId !== line.productId ||
        orderItem.unit !== unit ||
        // Una orden preparada antes de hz:ca369b5a:D1 guardó el precio con 4 decimales, redondeado desde el cociente exacto (no
        // desde el de 8: $150.98 ÷ 10,099 da 0.0149 y 0.01495000 → 0.0150, Codex D1 código r2 #1): sigue siendo la misma orden.
        !(orderItem.unitPrice.eq(unitPrice) || orderItem.unitPrice.eq(costAmount.div(quantity).toDecimalPlaces(4))) ||
        !orderItem.total.eq(costAmount) ||
        orderItem.presentationName !== line.presentationName)
    ) {
      throw ordenModificada()
    }
    sumAmount += line.importeCents
    sumDiscount += line.descuentoCents
    sumIeps += line.iepsCents
    return {
      lineId: line.id,
      purchaseOrderItemId: orderItem?.id ?? null,
      rawMaterialId: line.rawMaterialId,
      productId: line.productId,
      name: target.name,
      quantity: quantity.toString(),
      unit,
      supplierItemCode: line.supplierItemCode,
      description: line.descripcion,
      claveUnidad: line.claveUnidad,
      presentationName: line.presentationName,
      presentationFactor: factor?.toString() ?? null,
      baseQuantity: baseQuantity.toString(),
      baseUnit,
      netAmount: netAmount.toString(),
      ieps: new Decimal(line.iepsCents).div(100).toString(),
      costAmount: costAmount.toString(),
      unitPrice: unitPrice.toString(),
      baseUnitCost: baseUnitCost.toString(),
    }
  })
  if (
    sumAmount !== invoice.subtotalCents ||
    sumDiscount !== invoice.descuentoCents ||
    (includeIepsInCost && sumIeps !== invoice.iepsCents)
  ) {
    throw new BadRequestError('El desglose de renglones, descuentos o IEPS no cuadra con el XML. Revisa el comprobante antes de recibir.')
  }
  if (invoice.purchaseOrder && invoice.purchaseOrder.items.length !== lines.length)
    throw new ConflictError('La orden fue modificada y tiene otro número de renglones.')
  const subtotal = lines.reduce((s, l) => s.add(l.costAmount), new Decimal(0))
  const total = new Decimal(invoice.totalCents).div(100)
  if (
    invoice.purchaseOrder &&
    (invoice.purchaseOrder.supplierId !== supplier?.id ||
      !invoice.purchaseOrder.subtotal.eq(subtotal) ||
      !invoice.purchaseOrder.total.eq(total) ||
      !invoice.purchaseOrder.taxAmount.eq(total.sub(subtotal)))
  )
    throw new ConflictError('La orden fue modificada. Revisa su proveedor e importes y recibe desde la orden para conservar su historial.')
  const review = {
    invoiceId,
    uuid: invoice.uuid,
    supplierId: supplier?.id ?? null,
    supplier: supplierName,
    supplierRfc,
    supplierWillBeCreated: !supplier,
    action: invoice.purchaseOrder ? ('RECEIVE' as const) : ('PREPARE' as const),
    purchaseOrderId: invoice.purchaseOrderId,
    orderStatus: invoice.purchaseOrder?.status ?? null,
    includeIepsInCost,
    subtotal: subtotal.toString(),
    iva: new Decimal(invoice.ivaCents).div(100).toString(),
    ieps: new Decimal(invoice.iepsCents).div(100).toString(),
    total: total.toString(),
    lines,
  }
  return {
    ...review,
    confirmationToken: createHash('sha256')
      .update(JSON.stringify({ venueId, ...review }))
      .digest('hex'),
  }
}

export async function previewSupplierInvoiceInventory(venueId: string, invoiceId: string, includeIeps = false) {
  return buildReview(prisma, venueId, invoiceId, includeIeps)
}

/** Invoice/order links and every inventory effect commit together. An optimistic claim stops retries/concurrent callers. */
export async function confirmSupplierInvoiceInventory(
  venueId: string,
  invoiceId: string,
  confirmationToken: string,
  staffId: string,
  includeIeps = false,
) {
  // Repite sola la transacción si choca en un bloqueo mutuo con una venta (40P01, hz:a66e7173:D1). La bitácora de cada renglón
  // nace en cada intento y sale en su retorno: sólo la del intento que se confirmó entero (Codex D14 r6).
  const { createdSupplier, asientos, insumos, ...result } = await withDeadlockRetry(
    async tx => {
      const asientos: LogActionParams[] = []
      const insumos = new Set<string>()
      // Lotes con importe (hz:77bc0e80:D41): UNA lectura del modo para toda la factura, la misma para cada renglón.
      const { prendido: lotesConImporte } = await modoDeLotesEnTx(tx)
      await tx.$queryRaw(Prisma.sql`SELECT id FROM "PurchaseOrderInvoice" WHERE id = ${invoiceId} AND "venueId" = ${venueId} FOR UPDATE`)
      const review = await buildReview(tx, venueId, invoiceId, includeIeps)
      if (review.confirmationToken !== confirmationToken)
        throw new ConflictError('La compra cambió desde la revisión. Vuelve a revisarla antes de confirmar.')
      const now = new Date()
      const claim = await tx.purchaseOrderInvoice.updateMany({
        where: {
          id: invoiceId,
          venueId,
          inventoryReceivedAt: null,
          ...(review.action === 'PREPARE'
            ? { purchaseOrderId: null, inventoryPreparedAt: null }
            : { purchaseOrderId: review.purchaseOrderId }),
        },
        data:
          review.action === 'PREPARE'
            ? { inventoryPreparedAt: now, inventoryIncludeIeps: review.includeIepsInCost }
            : { inventoryReceivedAt: now },
      })
      if (claim.count !== 1) throw new ConflictError('Otra persona ya procesó esta factura. Actualiza la pantalla para ver su estado.')
      if (review.action === 'PREPARE') {
        await apartarFolio(tx, venueId)
        let supplierId = review.supplierId
        let createdSupplier: Awaited<ReturnType<typeof createSupplierInTx>> | null = null
        if (!supplierId) {
          // Different invoices for one issuer must not create duplicate suppliers.
          await tx.$executeRaw(
            Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${`supplier:xml:${venueId}:${review.supplierRfc}`}, 0))`,
          )
          const existing = await tx.supplier.findFirst({ where: { venueId, taxId: { equals: review.supplierRfc, mode: 'insensitive' } } })
          if (existing) throw new ConflictError('El proveedor cambió desde la revisión. Vuelve a revisar la compra antes de confirmar.')
          createdSupplier = await createSupplierInTx(tx, venueId, {
            name: review.supplier,
            taxId: review.supplierRfc,
            country: 'MX',
            leadTimeDays: 3,
          })
          supplierId = createdSupplier.id
        }
        const subtotal = new Decimal(review.subtotal),
          total = new Decimal(review.total)
        const itemIds = review.lines.map(() => cuid())
        const order = await tx.purchaseOrder.create({
          data: {
            venueId,
            supplierId,
            orderNumber: `XML-${invoiceId}`,
            status: PurchaseOrderStatus.PENDING_APPROVAL,
            orderDate: now,
            subtotal,
            total,
            taxAmount: total.sub(subtotal),
            taxRate: 0,
            createdBy: staffId,
            notes: `Compra preparada desde CFDI ${review.uuid}. Costo neto sin IVA${review.includeIepsInCost ? ', con IEPS' : ', sin IEPS'}.`,
            items: {
              create: review.lines.map((l, index) => ({
                id: itemIds[index],
                rawMaterialId: l.rawMaterialId,
                productId: l.productId,
                quantityOrdered: new Decimal(l.quantity),
                unit: l.unit as Unit,
                unitPrice: new Decimal(l.unitPrice),
                total: new Decimal(l.costAmount),
                presentationName: l.presentationName,
                presentationFactor: l.presentationFactor ? new Decimal(l.presentationFactor) : null,
              })),
            },
          },
          include: { items: { take: MAX_LINES } },
        })
        await tx.purchaseOrderInvoice.update({
          where: { id: invoiceId, venueId },
          data: { purchaseOrderId: order.id, supplierId },
        })
        for (let index = 0; index < review.lines.length; index++) {
          const line = review.lines[index]
          await tx.purchaseOrderInvoiceLine.update({ where: { id: line.lineId, invoiceId }, data: { purchaseOrderItemId: itemIds[index] } })
          if (line.supplierItemCode)
            await tx.supplierItemCode.upsert({
              where: { venueId_supplierId_code: { venueId, supplierId, code: line.supplierItemCode } },
              create: {
                venueId,
                supplierId,
                code: line.supplierItemCode,
                rawMaterialId: line.rawMaterialId,
                productId: line.productId,
                purchaseUnit: line.unit,
                presentationName: line.presentationName,
                claveUnidad: line.claveUnidad,
                lastDescription: line.description,
                createdById: staffId,
              },
              update: {
                rawMaterialId: line.rawMaterialId,
                productId: line.productId,
                purchaseUnit: line.unit,
                presentationName: line.presentationName,
                claveUnidad: line.claveUnidad,
                lastDescription: line.description,
              },
            })
        }
        return { purchaseOrderId: order.id, status: order.status, action: review.action, createdSupplier, asientos, insumos }
      }
      const orderClaim = await tx.purchaseOrder.updateMany({
        where: {
          id: review.purchaseOrderId!,
          venueId,
          status: { in: receiveStatuses },
          supplierId: review.supplierId!,
          subtotal: new Decimal(review.subtotal),
          total: new Decimal(review.total),
          taxAmount: new Decimal(review.total).sub(review.subtotal),
        },
        data: { status: PurchaseOrderStatus.RECEIVED, receivedDate: now, receivedBy: staffId },
      })
      if (orderClaim.count !== 1) throw new ConflictError('La orden cambió de estado. Revisa su autorización y recepción.')
      for (const line of review.lines) {
        // Una orden preparada antes de hz:ca369b5a:D1 guardó el precio con 4 decimales y el lote nace de él: con 200 kg a $0.0x/g
        // diferiría hasta $10 del XML (Codex D41 plan r5 #8). Toma el de 8 antes de sumar; si ya lo trae, no hay nada que cambiar.
        const precioDe4 = new Decimal(line.costAmount).div(line.quantity).toDecimalPlaces(4)
        if (!precioDe4.eq(line.unitPrice))
          await tx.purchaseOrderItem.updateMany({
            where: { id: line.purchaseOrderItemId!, purchaseOrderId: review.purchaseOrderId!, quantityReceived: 0, unitPrice: precioDe4 },
            data: { unitPrice: new Decimal(line.unitPrice) },
          })
        await applyItemReceiveStatusInTx(
          tx,
          venueId,
          review.purchaseOrderId!,
          line.purchaseOrderItemId!,
          {
            receiveStatus: PurchaseOrderItemStatus.RECEIVED,
            quantityReceived: Number(line.quantity),
            receivedDate: now.toISOString(),
          },
          staffId,
          asientos,
          insumos,
          lotesConImporte,
        )
      }
      return {
        purchaseOrderId: review.purchaseOrderId!,
        status: PurchaseOrderStatus.RECEIVED,
        action: review.action,
        createdSupplier: null,
        asientos,
        insumos,
      }
    },
    { etiqueta: 'confirmSupplierInvoiceInventory', timeout: 30000 },
  )
  asientos.forEach(asiento => void logAction(asiento))
  // Las recetas de los insumos cuyo costo movió la factura, después del commit (hz:a66e7173:D10).
  recalcularRecetasDeInsumosSinEsperar(venueId, [...insumos])
  if (createdSupplier) {
    void logAction({
      staffId,
      venueId,
      action: 'SUPPLIER_CREATED',
      entity: 'Supplier',
      entityId: createdSupplier.id,
      data: { name: createdSupplier.name, taxId: createdSupplier.taxId, source: 'supplier-xml', invoiceId },
    })
  }
  void logAction({
    staffId,
    venueId,
    action: result.action === 'PREPARE' ? 'PURCHASE_INVOICE_PREPARED' : 'PURCHASE_INVOICE_RECEIVED',
    entity: 'PurchaseOrderInvoice',
    entityId: invoiceId,
    data: result,
  })
  return result
}
