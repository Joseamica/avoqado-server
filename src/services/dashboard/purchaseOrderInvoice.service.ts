import { Prisma, Unit } from '@prisma/client'
import { Decimal } from '@prisma/client/runtime/library'
import { areUnitsCompatible } from '../../utils/unitConversion'
import { fitsInventory } from '../../utils/productPresentations'
import { invoicePurchaseUnit } from './invoicePurchaseUnit'
import { BadRequestError, ConflictError, NotFoundError } from '../../errors/AppError'
import logger from '../../config/logger'
import prisma from '../../utils/prismaClient'
import { parseCfdiReceived, type CfdiConcepto } from '../fiscal/cfdiReceived.parser'
import { resolveScopeOrNull } from '../fiscal/chartOfAccounts.service'
import { logAction } from './activity-log.service'
import { decideMatchVerdict } from './invoiceMatchVerdict'
import { matchInvoiceLines, type OrderLineForMatch } from './invoiceLineMatcher'

/**
 * Subir el CFDI del proveedor a una orden de compra y conciliarlo.
 *
 * 🔴 Esto NO toca inventario ni costos, nunca. `StockBatch.costPerUnit` se congela al
 * RECIBIR desde `PurchaseOrderItem.unitPrice`. Si el proveedor facturó otro precio, se
 * guarda el veredicto y se avisa: revaluar el lote cambiaría el costo de ventas que YA
 * ocurrieron con él, y reportes que el dueño ya vio dejarían de cuadrar.
 *
 * La factura no dice qué compraste — la orden ya lo sabe. Esto comprueba que te cobraron
 * lo que pediste.
 */

export interface AttachInvoiceParams {
  venueId: string
  purchaseOrderId: string
  xml: string
  /** URL del XML ya subido a almacenamiento. */
  xmlUrl?: string | null
  uploadedById?: string | null
}

/** The invoice evidence column is Decimal(12,3); reject overflow or rounding before either import writes. */
function validateInvoiceQuantities(conceptos: CfdiConcepto[]) {
  for (const concepto of conceptos) {
    const quantity = new Decimal(concepto.cantidad)
    if (!quantity.isFinite() || quantity.abs().gt('999999999.999') || quantity.decimalPlaces() > 3) {
      throw new BadRequestError(
        `La cantidad de "${concepto.descripcion}" excede la precisión admitida: máximo 999999999.999 y tres decimales.`,
      )
    }
  }
}

function invoiceCreationError(error: unknown): never {
  if (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === 'P2002' &&
    Array.isArray(error.meta?.target) &&
    error.meta.target.includes('venueId') &&
    error.meta.target.includes('uuid')
  )
    throw new ConflictError('Esta factura ya está registrada en este negocio.')
  throw error
}

export async function attachInvoiceToPurchaseOrder(params: AttachInvoiceParams) {
  const { venueId, purchaseOrderId, xml, xmlUrl, uploadedById } = params

  const scope = await resolveScopeOrNull(venueId)
  if (!scope) {
    throw new BadRequestError('Este negocio aún no tiene un RFC configurado. Configura la facturación (CFDI) primero.')
  }

  // Valida de paso que el RECEPTOR seamos nosotros: no se importa un CFDI ajeno.
  const { expense, conceptos, currency, cfdiType } = parseCfdiReceived(xml, scope.rfc)
  validateInvoiceQuantities(conceptos)

  // Una nota de crédito no es una factura de compra: reduce lo que debes. Tratarla como
  // factura sumaría dos veces. Se rechaza con un mensaje claro en vez de conciliarla mal.
  if (expense.comprobanteTipo !== 'INGRESO') {
    throw new BadRequestError(
      `Este CFDI es de tipo ${expense.comprobanteTipo}, no una factura de compra. Las notas de crédito todavía no se pueden asociar a una orden.`,
    )
  }

  const order = await prisma.purchaseOrder.findFirst({
    where: { id: purchaseOrderId, venueId }, // acotado al negocio: un id ajeno no aparece
    select: {
      id: true,
      total: true,
      updatedAt: true,
      supplierId: true,
      supplier: { select: { id: true, name: true, taxId: true } },
      items: { select: { id: true, total: true, quantityOrdered: true, rawMaterialId: true, productId: true } },
    },
  })
  if (!order) throw new NotFoundError('Orden de compra no encontrada en este negocio')

  const existing = await prisma.purchaseOrderInvoice.findFirst({
    where: { venueId, uuid: expense.uuid ?? '' },
    select: { id: true, purchaseOrderId: true },
  })
  if (existing) {
    throw new ConflictError(
      existing.purchaseOrderId === purchaseOrderId
        ? 'Esta factura ya está asociada a esta orden.'
        : 'Esta factura ya está asociada a otra orden de compra.',
    )
  }

  // `Supplier.taxId` es el RFC del proveedor, y es OPCIONAL. Sin él no se puede comprobar
  // nada: `null` significa "no verificable", no "proveedor equivocado". Marcar mismatch ahí
  // acusaría al proveedor de un dato que falta de nuestro lado.
  const supplierTaxId = order.supplier?.taxId?.toUpperCase().trim()
  const supplierMatches = supplierTaxId ? supplierTaxId === expense.proveedorRfc.toUpperCase().trim() : null

  // Un renglón con lo pedido en 0 (se cerró con «Cerrar lo que falta» sin que llegara nada) ni casa ni cuenta como «sin facturar»
  // (hz:5e629f81:D1, Codex r1 #8).
  const vigentes = order.items.filter(item => new Decimal(item.quantityOrdered).greaterThan(0))
  const orderLines: OrderLineForMatch[] = vigentes.map(item => ({
    id: item.id,
    totalCents: Math.round(Number(item.total) * 100),
    quantity: Number(item.quantityOrdered),
  }))

  // Los códigos que este proveedor ya usó, traducidos a NUESTRO catálogo (fase 2:
  // `SupplierItemCode`, código → insumo/producto). El mapeo es del proveedor, no de una
  // orden — por eso aquí se traduce a los renglones de ESTA orden por su material.
  const knownMaterials = await loadKnownSupplierCodes(
    venueId,
    order.supplierId,
    conceptos.map(c => c.supplierItemCode),
  )
  const knownCodes: Record<string, string> = {}
  const claimed = new Set<string>()
  for (const [code, target] of knownMaterials) {
    const item = vigentes.find(
      i =>
        !claimed.has(i.id) &&
        ((target.rawMaterialId && i.rawMaterialId === target.rawMaterialId) || (target.productId && i.productId === target.productId)),
    )
    if (item) {
      knownCodes[code] = item.id
      claimed.add(item.id)
    }
  }

  const match = matchInvoiceLines(conceptos, orderLines, { knownCodes })

  // Una orden puede facturarse en varias entregas: el veredicto compara contra la SUMA de
  // lo ya facturado, no contra esta factura sola (riesgo documentado en el spec).
  const previous = await prisma.purchaseOrderInvoice.aggregate({
    where: { venueId, purchaseOrderId },
    _sum: { totalCents: true },
  })

  const verdict = decideMatchVerdict({
    supplierMatches,
    invoiceTotalCents: expense.totalCents,
    orderTotalCents: Math.round(Number(order.total) * 100),
    previousInvoicesTotalCents: previous._sum.totalCents ?? 0,
    unmatchedConceptos: match.unmatchedConceptos,
    unmatchedOrderItemIds: match.unmatchedOrderItemIds,
  })

  const invoice = await prisma
    .$transaction(async tx => {
      // D51 (Codex r1 #3): con la orden bloqueada (orden → renglones, como toda escritura de la orden) y subiendo su versión. Así
      // una edición que se abrió antes y guarda después recibe «La orden cambió mientras la editabas» en vez de recrear los
      // renglones encima de la factura recién conciliada, que perdía su liga sin que nadie lo viera. Y si la orden cambió
      // mientras se leía la factura, la conciliación de arriba ya no vale: se pide subirla otra vez.
      await tx.$queryRaw(Prisma.sql`SELECT id FROM "PurchaseOrder" WHERE id = ${purchaseOrderId} AND "venueId" = ${venueId} FOR UPDATE`)
      const vigente = await tx.purchaseOrder.findFirst({ where: { id: purchaseOrderId, venueId }, select: { updatedAt: true } })
      if (!vigente || vigente.updatedAt.getTime() !== order.updatedAt.getTime()) {
        throw new ConflictError('La orden cambió mientras se revisaba la factura; vuelve a subirla.', 'PURCHASE_ORDER_CHANGED')
      }
      const creada = await tx.purchaseOrderInvoice.create({
        data: {
          purchaseOrderId,
          venueId,
          // Se guarda el proveedor de la ORDEN aunque el emisor no coincida: el desajuste vive
          // en `matchStatus`, y perder la referencia haría más difícil verlo.
          supplierId: order.supplierId,
          uuid: expense.uuid ?? '',
          serie: expense.serie ?? null,
          folio: expense.folio ?? null,
          emisorRfc: expense.proveedorRfc,
          emisorNombre: expense.proveedorNombre,
          fechaEmision: new Date(`${expense.fechaEmision}T00:00:00.000Z`),
          subtotalCents: expense.subtotalCents,
          descuentoCents: expense.descuentoCents ?? 0,
          ivaCents: expense.ivaCents ?? 0,
          totalCents: expense.totalCents,
          currency,
          cfdiType,
          iepsCents: expense.iepsCents ?? 0,
          xmlUrl: xmlUrl ?? null,
          matchStatus: verdict.status,
          matchNotes: verdict.notes as unknown as object,
          uploadedById: uploadedById ?? null,
          lines: {
            create: match.lines.map(line => {
              const item = line.purchaseOrderItemId ? order.items.find(i => i.id === line.purchaseOrderItemId) : null
              const known = line.concepto.supplierItemCode ? knownMaterials.get(line.concepto.supplierItemCode) : null
              return {
                purchaseOrderItemId: line.purchaseOrderItemId,
                // Qué ES el renglón: del renglón casado, o del código ya aprendido. Nunca por texto.
                rawMaterialId: item?.rawMaterialId ?? known?.rawMaterialId ?? null,
                productId: item?.rawMaterialId ? null : (item?.productId ?? (known?.rawMaterialId ? null : (known?.productId ?? null))),
                supplierItemCode: line.concepto.supplierItemCode,
                descripcion: line.concepto.descripcion,
                claveProdServ: line.concepto.claveProdServ,
                claveUnidad: line.concepto.claveUnidad,
                cantidad: line.concepto.cantidad,
                valorUnitarioCents: line.concepto.valorUnitarioCents,
                importeCents: line.concepto.importeCents,
                descuentoCents: line.concepto.descuentoCents,
                iepsCents: line.concepto.iepsCents ?? 0,
              }
            }),
          },
        },
        include: { lines: true },
      })
      await tx.purchaseOrder.update({ where: { id: purchaseOrderId }, data: { updatedAt: new Date() } })
      return creada
    })
    .catch(invoiceCreationError)

  // Aprender: cada renglón que casó con un renglón de la orden que SÍ sabe qué es, y que
  // traía código del proveedor, alimenta `SupplierItemCode`. Es lo que hace que la próxima
  // factura de este proveedor case sola — sin trabajo extra del usuario (spec, fase 2).
  // No bloquea: si el aprendizaje falla, la factura ya quedó conciliada.
  try {
    for (const line of match.lines) {
      const code = line.concepto.supplierItemCode
      if (!code || !line.purchaseOrderItemId) continue
      const item = order.items.find(i => i.id === line.purchaseOrderItemId)
      if (!item || (!item.rawMaterialId && !item.productId)) continue
      await prisma.supplierItemCode.upsert({
        where: { venueId_supplierId_code: { venueId, supplierId: order.supplierId, code } },
        create: {
          venueId,
          supplierId: order.supplierId,
          code,
          rawMaterialId: item.rawMaterialId,
          productId: item.rawMaterialId ? null : item.productId,
          lastDescription: line.concepto.descripcion,
          createdById: uploadedById ?? null,
        },
        // Evidence matching proves the target only, not a purchase-unit conversion. Clear the old conversion.
        update: {
          purchaseUnit: null,
          presentationName: null,
          claveUnidad: line.concepto.claveUnidad,
          rawMaterialId: item.rawMaterialId,
          productId: item.rawMaterialId ? null : item.productId,
          lastDescription: line.concepto.descripcion,
        },
      })
    }
  } catch (error) {
    logger.warn('factura: no se pudo aprender un código del proveedor; la conciliación no se afecta', {
      venueId,
      invoiceId: invoice.id,
      error: error instanceof Error ? error.message : String(error),
    })
  }

  logAction({
    staffId: uploadedById ?? undefined,
    venueId,
    action: `PURCHASE_INVOICE_${verdict.status}`,
    entity: 'PurchaseOrderInvoice',
    entityId: invoice.id,
    data: { purchaseOrderId, uuid: invoice.uuid, ...verdict.notes },
  })

  return invoice
}

/**
 * Tras «Cerrar lo que falta» (hz:5e629f81:D1), el veredicto de cada factura de la orden se vuelve a decidir con el total nuevo, con las
 * MISMAS ligas que ya tenía cada línea: no se vuelve a casar por importe (Codex r2 #6: una leche de $100 casaba con la harina que
 * bajó a $100) ni se toca qué artículo es cada línea. Lo cubierto se cuenta con todas las facturas de la orden hasta ésa (r2 #7: con
 * dos facturas, la segunda marcaba «sin facturar» lo que cubrió la primera), y un renglón con lo pedido en 0 no cuenta. Se llama con
 * la orden bloqueada; aquí se bloquean sus facturas (orden → facturas, como al subir una).
 */
export async function reconciliarFacturasDeLaOrdenEnTx(
  tx: Prisma.TransactionClient,
  venueId: string,
  purchaseOrderId: string,
): Promise<void> {
  const bloqueadas = await tx.$queryRaw<{ id: string }[]>(
    Prisma.sql`SELECT id FROM "PurchaseOrderInvoice" WHERE "purchaseOrderId" = ${purchaseOrderId} AND "venueId" = ${venueId} ORDER BY id FOR UPDATE`,
  )
  if (bloqueadas.length === 0) return

  const orden = await tx.purchaseOrder.findFirstOrThrow({
    where: { id: purchaseOrderId, venueId },
    select: { total: true, supplier: { select: { taxId: true } }, items: { select: { id: true, quantityOrdered: true } } },
  })
  const facturas = await tx.purchaseOrderInvoice.findMany({
    where: { purchaseOrderId, venueId },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    include: { lines: { select: { purchaseOrderItemId: true } } },
    take: bloqueadas.length,
  })
  const supplierTaxId = orden.supplier?.taxId?.toUpperCase().trim()
  const vigentes = orden.items.filter(item => new Decimal(item.quantityOrdered).greaterThan(0)).map(item => item.id)
  const vigente = new Set(vigentes)

  let yaFacturado = 0
  const cubiertos = new Set<string>()
  for (const factura of facturas) {
    for (const linea of factura.lines) if (linea.purchaseOrderItemId) cubiertos.add(linea.purchaseOrderItemId)
    const verdict = decideMatchVerdict({
      supplierMatches: supplierTaxId ? supplierTaxId === factura.emisorRfc.toUpperCase().trim() : null,
      invoiceTotalCents: factura.totalCents,
      orderTotalCents: Math.round(Number(orden.total) * 100),
      previousInvoicesTotalCents: yaFacturado,
      // Una línea ligada a un renglón que se cerró en 0 cobra algo que no llegó: cuenta como por revisar (Codex r3 #1).
      unmatchedConceptos: factura.lines.filter(linea => !linea.purchaseOrderItemId || !vigente.has(linea.purchaseOrderItemId)).length,
      unmatchedOrderItemIds: vigentes.filter(id => !cubiertos.has(id)),
    })
    await tx.purchaseOrderInvoice.update({
      where: { id: factura.id },
      data: { matchStatus: verdict.status, matchNotes: verdict.notes as unknown as object },
    })
    yaFacturado += factura.totalCents
  }
}

/**
 * Códigos que este proveedor ya usó, traducidos a nuestro catálogo (`SupplierItemCode`).
 *
 * 🔴 La fase 1 guardaba código → renglón de una orden VIEJA, que no sirve para casar órdenes
 * nuevas. El mapeo estable es código → insumo/producto; a qué renglón corresponde se decide
 * orden por orden.
 */
type KnownSupplierCode = {
  rawMaterialId: string | null
  productId: string | null
  claveUnidad?: string | null
  purchaseUnit?: Unit | null
  presentationName?: string | null
}
async function loadKnownSupplierCodes(
  venueId: string,
  supplierId: string,
  codes: Array<string | null>,
): Promise<Map<string, KnownSupplierCode>> {
  const wanted = [...new Set(codes.filter((c): c is string => !!c))]
  if (!wanted.length) return new Map()
  const rows = await prisma.supplierItemCode.findMany({
    where: { venueId, supplierId, code: { in: wanted } },
    select: { code: true, rawMaterialId: true, productId: true, claveUnidad: true, purchaseUnit: true, presentationName: true },
    take: wanted.length,
  })
  return new Map(rows.map(row => [row.code, row]))
}

export interface RegisterSupplierInvoiceParams {
  venueId: string
  xml: string
  xmlUrl?: string | null
  uploadedById?: string | null
}

/**
 * Fase 2 — la factura SIN orden previa.
 *
 * No hay contra qué conciliar: se registra como evidencia, se identifica lo que los códigos
 * aprendidos ya reconocen, y lo demás lo confirma una persona (`identifyInvoiceLine`).
 * Nunca se adivina por texto, y nunca toca inventario ni costos.
 */
export async function registerSupplierInvoice(params: RegisterSupplierInvoiceParams) {
  const { venueId, xml, xmlUrl, uploadedById } = params

  const scope = await resolveScopeOrNull(venueId)
  if (!scope) {
    throw new BadRequestError('Este negocio aún no tiene un RFC configurado. Configura la facturación (CFDI) primero.')
  }

  const { expense, conceptos, currency, cfdiType } = parseCfdiReceived(xml, scope.rfc)
  validateInvoiceQuantities(conceptos)
  if (expense.comprobanteTipo !== 'INGRESO') {
    throw new BadRequestError(
      `Este CFDI es de tipo ${expense.comprobanteTipo}, no una factura de compra. Las notas de crédito todavía no se pueden asociar.`,
    )
  }

  const existing = await prisma.purchaseOrderInvoice.findFirst({
    where: { venueId, uuid: expense.uuid ?? '' },
    select: { id: true },
  })
  if (existing) throw new ConflictError('Esta factura ya está registrada en este negocio.')

  // El proveedor se reconoce por su RFC. Si no está dado de alta (o no tiene RFC capturado),
  // la factura igual se guarda — con el emisor del CFDI como rastro — y se avisa.
  const supplier = await prisma.supplier.findFirst({
    where: { venueId, taxId: { equals: expense.proveedorRfc, mode: 'insensitive' } },
    select: { id: true },
  })

  const knownMaterials = supplier
    ? await loadKnownSupplierCodes(
        venueId,
        supplier.id,
        conceptos.map(c => c.supplierItemCode),
      )
    : new Map<string, KnownSupplierCode>()

  // Lo aprendido guarda el nombre de la presentación: si la renombraron o la borraron, o con esta cantidad no cabe en el inventario, el
  // renglón queda por identificar desde ahora y no falla hasta «Revisar» (hz:2f62da98:D1 y D2).
  const conPresentacion = [...knownMaterials.values()].filter(k => k.rawMaterialId && k.presentationName)
  const presentaciones = conPresentacion.length
    ? await prisma.rawMaterialPresentation.findMany({
        where: { venueId, OR: conPresentacion.map(k => ({ rawMaterialId: k.rawMaterialId!, name: k.presentationName! })) },
        take: conPresentacion.length,
      })
    : []
  const sirve = (known: KnownSupplierCode, cantidad: number) => {
    const p = presentaciones.find(x => x.rawMaterialId === known.rawMaterialId && x.name === known.presentationName)
    return !!p && fitsInventory(cantidad, p.factorToBase)
  }

  let unidentifiedLines = 0
  const lines = conceptos.map(concepto => {
    const aprendido = concepto.supplierItemCode ? knownMaterials.get(concepto.supplierItemCode) : null
    const usaPresentacion = !!aprendido?.presentationName && aprendido.claveUnidad === concepto.claveUnidad
    const known = aprendido && usaPresentacion && !sirve(aprendido, concepto.cantidad) ? null : aprendido
    if (!known) unidentifiedLines += 1
    return {
      purchaseOrderItemId: null,
      rawMaterialId: known?.rawMaterialId ?? null,
      productId: known?.productId ?? null,
      supplierItemCode: concepto.supplierItemCode,
      descripcion: concepto.descripcion,
      claveProdServ: concepto.claveProdServ,
      claveUnidad: concepto.claveUnidad,
      cantidad: concepto.cantidad,
      valorUnitarioCents: concepto.valorUnitarioCents,
      importeCents: concepto.importeCents,
      descuentoCents: concepto.descuentoCents,
      iepsCents: concepto.iepsCents ?? 0,
      purchaseUnit: known?.claveUnidad === concepto.claveUnidad ? (known.purchaseUnit ?? null) : null,
      presentationName: known?.claveUnidad === concepto.claveUnidad ? (known.presentationName ?? null) : null,
    }
  })

  const invoice = await prisma.purchaseOrderInvoice
    .create({
      data: {
        purchaseOrderId: null,
        venueId,
        supplierId: supplier?.id ?? null,
        uuid: expense.uuid ?? '',
        serie: expense.serie ?? null,
        folio: expense.folio ?? null,
        emisorRfc: expense.proveedorRfc,
        emisorNombre: expense.proveedorNombre,
        fechaEmision: new Date(`${expense.fechaEmision}T00:00:00.000Z`),
        subtotalCents: expense.subtotalCents,
        descuentoCents: expense.descuentoCents ?? 0,
        ivaCents: expense.ivaCents ?? 0,
        totalCents: expense.totalCents,
        currency,
        cfdiType,
        iepsCents: expense.iepsCents ?? 0,
        xmlUrl: xmlUrl ?? null,
        matchStatus: 'NO_ORDER',
        matchNotes: {
          unidentifiedLines,
          totalLines: conceptos.length,
          ...(supplier ? {} : { supplierUnknown: true }),
        } as unknown as object,
        uploadedById: uploadedById ?? null,
        lines: { create: lines },
      },
      include: { lines: true },
    })
    .catch(invoiceCreationError)

  logAction({
    staffId: uploadedById ?? undefined,
    venueId,
    action: 'PURCHASE_INVOICE_NO_ORDER',
    entity: 'PurchaseOrderInvoice',
    entityId: invoice.id,
    data: { uuid: invoice.uuid, unidentifiedLines, totalLines: conceptos.length, supplierFound: !!supplier },
  })

  return invoice
}

export interface IdentifyInvoiceLineParams {
  venueId: string
  invoiceId: string
  lineId: string
  rawMaterialId?: string | null
  productId?: string | null
  actorId?: string | null
  purchaseUnit?: Unit | null
  presentationName?: string | null
}

/**
 * Una persona dice qué ES un renglón que los códigos no reconocieron — y el sistema lo
 * APRENDE: la siguiente factura de ese proveedor con ese código se identifica sola.
 * XOR estricto: insumo O producto (mismo patrón de tres capas que PurchaseOrderItem).
 */
export async function identifyInvoiceLine(params: IdentifyInvoiceLineParams) {
  const { venueId, invoiceId, lineId, actorId } = params
  const rawMaterialId = params.rawMaterialId ?? null
  const productId = params.productId ?? null

  if ((rawMaterialId && productId) || (!rawMaterialId && !productId)) {
    throw new BadRequestError('Un renglón es un insumo O un producto: exactamente uno de los dos.')
  }

  const { line, updated, purchaseFields } = await prisma.$transaction(async tx => {
    // Same invoice lock as preparation: an identification cannot slip in after the order is sealed.
    await tx.$queryRaw(Prisma.sql`SELECT id FROM "PurchaseOrderInvoice" WHERE id = ${invoiceId} AND "venueId" = ${venueId} FOR UPDATE`)
    const line = await tx.purchaseOrderInvoiceLine.findFirst({
      where: { id: lineId, invoiceId, invoice: { venueId } },
      select: {
        id: true,
        supplierItemCode: true,
        descripcion: true,
        claveUnidad: true,
        cantidad: true,
        purchaseUnit: true,
        presentationName: true,
        invoice: { select: { id: true, supplierId: true, inventoryPreparedAt: true, inventoryReceivedAt: true } },
      },
    })
    if (!line) throw new NotFoundError('Renglón de factura no encontrado en este negocio')
    if (line.invoice.inventoryPreparedAt || line.invoice.inventoryReceivedAt)
      throw new ConflictError('La factura ya preparó una orden. Revisa su autorización antes de cambiarla.')
    const target = rawMaterialId
      ? await tx.rawMaterial.findFirst({ where: { id: rawMaterialId, venueId }, select: { id: true, unit: true } })
      : await tx.product.findFirst({ where: { id: productId!, venueId }, select: { id: true, unit: true } })
    if (!target) throw new NotFoundError(rawMaterialId ? 'Ese insumo no existe en este negocio' : 'Ese producto no existe en este negocio')
    const presentationName = params.presentationName?.trim() || null
    let purchaseUnit = params.purchaseUnit ?? invoicePurchaseUnit(line.claveUnidad)
    if (presentationName) {
      if (!rawMaterialId) throw new BadRequestError('Las presentaciones de compra sólo aplican a insumos.')
      const presentation = await tx.rawMaterialPresentation.findFirst({ where: { venueId, rawMaterialId, name: presentationName } })
      if (!presentation || new Decimal(presentation.factorToBase).lte(0))
        throw new BadRequestError('La presentación no existe o tiene un factor inválido. Configúrala en el insumo.')
      if (!fitsInventory(line.cantidad, presentation.factorToBase))
        throw new BadRequestError(
          `Con la presentación "${presentationName}", la cantidad de esta factura da más de 3 decimales. Elige otra o ajusta su equivalencia en el insumo.`,
        )
      purchaseUnit = target.unit
    } else if (purchaseUnit && invoicePurchaseUnit(line.claveUnidad) && purchaseUnit !== invoicePurchaseUnit(line.claveUnidad)) {
      throw new BadRequestError('La unidad de compra no coincide con el XML. Usa una presentación explícita para otra equivalencia.')
    } else if (
      purchaseUnit &&
      (!target.unit || !areUnitsCompatible(purchaseUnit, target.unit) || (productId && purchaseUnit !== target.unit))
    ) {
      throw new BadRequestError('La unidad de compra no coincide con la unidad del producto o insumo. Elige una presentación o la unidad correcta.')
    }
    const purchaseFields = { purchaseUnit, presentationName, claveUnidad: line.claveUnidad ?? null }
    const hasPurchaseFields =
      params.purchaseUnit !== undefined ||
      params.presentationName !== undefined ||
      line.purchaseUnit !== undefined ||
      line.presentationName !== undefined
    const updated = await tx.purchaseOrderInvoiceLine.update({
      where: { id: line.id, invoiceId },
      data: { rawMaterialId, productId, ...(hasPurchaseFields ? { purchaseUnit, presentationName } : {}) },
    })
    return { line, updated, purchaseFields }
  })

  // Aprender, si hay con qué: código del proveedor + proveedor conocido.
  if (line.supplierItemCode && line.invoice.supplierId) {
    await prisma.supplierItemCode.upsert({
      where: { venueId_supplierId_code: { venueId, supplierId: line.invoice.supplierId, code: line.supplierItemCode } },
      create: {
        venueId,
        supplierId: line.invoice.supplierId,
        code: line.supplierItemCode,
        rawMaterialId,
        productId,
        lastDescription: line.descripcion,
        ...purchaseFields,
        createdById: actorId ?? null,
      },
      update: { rawMaterialId, productId, lastDescription: line.descripcion, ...purchaseFields },
    })
    logAction({
      staffId: actorId ?? undefined,
      venueId,
      action: 'SUPPLIER_ITEM_CODE_LEARNED',
      entity: 'SupplierItemCode',
      entityId: `${line.invoice.supplierId}:${line.supplierItemCode}`,
      data: { code: line.supplierItemCode, rawMaterialId, productId },
    })
  }

  return updated
}

/** Facturas del negocio (con y sin orden), para la pestaña de facturas del proveedor. */
export async function listSupplierInvoices(venueId: string, filters: { supplierId?: string; onlyNoOrder?: boolean } = {}) {
  return prisma.purchaseOrderInvoice.findMany({
    where: {
      venueId,
      ...(filters.supplierId ? { supplierId: filters.supplierId } : {}),
      ...(filters.onlyNoOrder ? { purchaseOrderId: null } : {}),
    },
    include: {
      lines: true,
      supplier: { select: { id: true, name: true } },
      purchaseOrder: { select: { id: true, orderNumber: true } },
    },
    orderBy: { fechaEmision: 'desc' },
    take: 100,
  })
}
