/**
 * Credit Pack Mobile Service (iOS/Android POS — staff-facing)
 *
 * The public/consumer flow (creditPack.public.service.ts) sells packs online via
 * Stripe Checkout. In the POS the staff sells a pack IN PERSON — the customer pays
 * through the normal POS (cash/terminal) and this grants the credits directly, with
 * no Stripe session. Listing, balance and redemption reuse the existing services;
 * only the in-person grant is new here.
 */

import { Prisma, CreditPurchaseStatus } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { esConflictoPersistente, withSerializableRetry, type TxConReintento } from '@/utils/serializableRetry'
import logger from '@/config/logger'
import { BadRequestError, ConflictError, NotFoundError } from '@/errors/AppError'
import type { CreditPackSnapshot } from '@/services/shared/creditPacksOnPaidOrder'
import { conNombreJunto, OTRAS_IDS, OTRAS_NOMBRES, otrasClases } from '@/services/credits/coberturaDelSaldo'
import { vigenciaAlEntregar } from '@/services/credits/ilimitado'
import { tiposDe } from '@/services/credits/palabrasDelPaquete'
import { crearSaldos, renglonesDeLaFoto, type RenglonVendido } from '@/services/credits/saldosDeLaCompra'
import { assertVenueSalesEnabled } from '@/services/venueSalesGuard'
import { writeLegacyActivityAuditTx } from '@/services/activityAudit.service'
import { fichaVigenteEnTx, idVigente } from '@/services/customer/fichaVigente'

type PackWithItems = {
  id: string
  venueId: string
  price: Prisma.Decimal | number
  active: boolean
  validityDays: number | null
  /** hz:79185340:D6: «Contar los días desde la primera clase reservada» (del catálogo o de la foto). */
  validityStartsOnFirstClass?: boolean
  maxPerCustomer: number | null
  items: RenglonVendido[]
}

/**
 * Concede el paquete DENTRO de una transacción ya abierta.
 *
 * El tope por cliente se cuenta aquí —no antes— a propósito: contarlo fuera es la
 * carrera que deja pasar dos compras simultaneas, porque las dos leen el mismo
 * conteo antes de que ninguna escriba. Con el conteo adentro y aislamiento
 * Serializable, la segunda ve a la primera o la transacción se reintenta.
 *
 * `orderItemId` ata la compra al renglón que la vendió (su unicidad es la llave de la entrega desde la foto, 0.d).
 * `countSpend: false` no suma a `totalSpent`: lo usa esa entrega porque el cobro de la orden ya lo cuenta.
 * `deliveryKey` es la llave de la entrega del POS: su unicidad por negocio deja a lo más una compra (D4).
 */
export async function grantPackInTx(
  tx: TxConReintento,
  args: {
    pack: PackWithItems
    venueId: string
    customerId: string
    staffId?: string | null
    amountPaid: Prisma.Decimal
    orderItemId?: string | null
    deliveryKey?: string | null
    note?: string
    countSpend?: boolean
    /** hz:e681e423:D2: ya se cobró (venta del carrito con llave). Pasar el máximo no rechaza: queda escrito en el movimiento. */
    topeSoloAviso?: boolean
    /** hz:c222f6db:D1: se compró en otro sistema. Trae su fecha, su vencimiento y lo que le queda (`null` = Ilimitado, completo). */
    traido?: { purchasedAt: Date; expiresAt: Date | null; daysFromFirstClass: number | null; remaining: number | null }
  },
) {
  const { pack, venueId, staffId, amountPaid, orderItemId, deliveryKey, countSpend = true, topeSoloAviso, traido } = args
  let { note } = args
  // hz:95925cb6:D13 (dirección 1; Codex r5 #3): el máximo por clienta se cuenta con las compras de la ficha que quedó.
  const customerId = (await fichaVigenteEnTx(tx, venueId, args.customerId)).id
  let sobreElTope: number | undefined

  if (pack.maxPerCustomer != null) {
    const priorCount = await tx.creditPackPurchase.count({
      where: {
        venueId,
        customerId,
        creditPackId: pack.id,
        status: { not: CreditPurchaseStatus.REFUNDED },
      },
    })
    if (priorCount >= pack.maxPerCustomer) {
      if (!topeSoloAviso) throw new BadRequestError(`El cliente alcanzó el máximo de ${pack.maxPerCustomer} compra(s) de este paquete`)
      sobreElTope = pack.maxPerCustomer
      note = [note, `Ya cobrado: entregado sobre el máximo de ${sobreElTope} por clienta`].filter(Boolean).join(' · ')
    }
  }

  // D679 (Codex código r1 #3): con un renglón Ilimitado sin vigencia, la vigente se relee en esta transacción.
  // hz:79185340:D6: con «desde la primera clase» la compra nace sin estrenar (sin fecha, con sus días).
  const { expiresAt, daysFromFirstClass } = traido ?? (await vigenciaAlEntregar(tx, pack))

  const newPurchase = await tx.creditPackPurchase.create({
    data: {
      venueId,
      customerId,
      creditPackId: pack.id,
      amountPaid,
      ...(traido ? { purchasedAt: traido.purchasedAt } : {}),
      expiresAt,
      ...(daysFromFirstClass ? { daysFromFirstClass } : {}),
      status: CreditPurchaseStatus.ACTIVE,
      ...(orderItemId ? { orderItemId } : {}),
      ...(deliveryKey ? { deliveryKey } : {}),
    },
  })

  await crearSaldos(
    tx,
    { id: newPurchase.id, venueId, customerId },
    // Lo traído nace con lo que le queda, en UN movimiento: sin un ajuste aparte, el primer canje a mano no pregunta «¿Es otro?».
    traido ? pack.items.map(i => ({ ...i, quedan: traido.remaining ?? undefined })) : pack.items,
    { reason: note, createdById: staffId ?? undefined },
  )

  if (countSpend) {
    // En la ficha donde quedó el paquete: si se juntó con otra, la base lo guardó en la que quedó (hz:95925cb6:D13).
    await tx.customer.update({
      where: { id: newPurchase.customerId },
      data: { totalSpent: { increment: amountPaid } },
    })
  }

  return sobreElTope ? Object.assign(newPurchase, { sobreElTope }) : newPurchase
}

/**
 * hz:1f4cd856:D1 — QUIÉN VENDIÓ. La caja guarda a la persona al cobrar y la entrega puede subir con la sesión de otra (sin red, cambio
 * por PIN, sesión vencida). Misma regla que abrir y cerrar caja (`abrirTurnoDeCaja`, `resolverQuienCerro`): se le cree al aparato si esa
 * persona es del equipo ACTIVO de este negocio; si no, queda quien entrega. El permiso ya se revisó sobre la sesión, y nunca rechaza:
 * el paquete ya se cobró. `nota` es lo que queda en la bitácora, o `null` si no se declaró a nadie o es la misma persona.
 */
async function quienVendio(tx: TxConReintento, venueId: string, asignacionDeLaSesion: string, declarado?: string) {
  if (!declarado) return { asignacion: asignacionDeLaSesion, entrega: null, nota: null }
  const sesion = await tx.staffVenue.findFirst({ where: { id: asignacionDeLaSesion, venueId }, select: { staffId: true } })
  if (sesion?.staffId === declarado) return { asignacion: asignacionDeLaSesion, entrega: null, nota: null }
  const suya = await tx.staffVenue.findUnique({
    where: { staffId_venueId: { staffId: declarado, venueId } },
    select: { id: true, active: true, staff: { select: { active: true, firstName: true, lastName: true } } },
  })
  const activa = !!suya?.active && suya.staff.active
  return {
    asignacion: activa ? suya.id : asignacionDeLaSesion,
    entrega: sesion?.staffId ?? null,
    nota: {
      ...(suya ? { vendio: `${suya.staff.firstName} ${suya.staff.lastName}`.trim() } : {}),
      vendioId: declarado,
      quedoASuNombre: activa,
    },
  }
}

const PURCHASE_INCLUDE = {
  creditPack: { select: { name: true } },
  itemBalances: {
    orderBy: { id: 'asc' },
    include: { product: { select: { id: true, name: true, imageUrl: true } }, ...OTRAS_NOMBRES },
  },
} as const

/** La compra como la contestan la venta y su reintento. */
async function leerCompra(where: Prisma.CreditPackPurchaseWhereUniqueInput) {
  const compra = await prisma.creditPackPurchase.findUnique({ where, include: PURCHASE_INCLUDE })
  return compra && { ...compra, itemBalances: compra.itemBalances.map(b => conNombreJunto(b)) }
}

/**
 * La compra que ya hizo esta llave, si la hay. Es de otro paquete o de otro cliente sólo si alguien reusó la llave: nunca se
 * contesta una compra ajena como si fuera la suya.
 */
async function compraDeLaLlave(venueId: string, deliveryKey: string, packId: string, customerId: string) {
  const compra = await leerCompra({ venueId_deliveryKey: { venueId, deliveryKey } })
  // hz:95925cb6:D13 (dirección 1): si la clienta se juntó con otra, la compra ya es de la que quedó; el reintento con el id viejo
  // es la MISMA entrega. Se resuelve después de leer la compra: si la compra ya ve la junta, esta lectura también (Codex r4 #5).
  const deOtraClienta = compra && compra.customerId !== customerId && compra.customerId !== (await idVigente(venueId, customerId))
  if (compra && (compra.creditPackId !== packId || deOtraClienta)) {
    throw new ConflictError('Esa llave de entrega ya se usó en otra venta')
  }
  return compra
}

/**
 * Grant a credit pack to a customer after an in-person sale. Mirrors
 * fulfillPurchase's creation (purchase + per-item balances + PURCHASE ledger
 * entries + customer.totalSpent) but records the POS payment instead of a Stripe
 * session. `amountPaid` defaults to the pack's list price.
 *
 * 🔴 D4 (5-nov): con `deliveryKey` la entrega es idempotente. La llave se mira ANTES que el paquete y el cliente: si se perdió
 * la respuesta y la dueña apagó el paquete mientras, el reintento contesta la misma compra, no un rechazo.
 * Sin llave (apps viejas, iOS, MCP) cada llamada crea una compra, como siempre.
 *
 * Con `cobradoEnOrden` (D17, 5-nov) el paquete se cobró en una orden del carrito, cuyo cobro ya sumó al «Total gastado» del
 * cliente: la entrega no lo vuelve a sumar. Sin él (ficha del cliente, que cobra a mano sin orden; apps viejas; MCP) suma como siempre.
 * A propósito (founder, 6-nov, «A»): el gasto del paquete es de quien figura en la venta, como cualquier producto. Si a media
 * venta dividida cambian de cliente, el receptor del paquete no suma gasto: comprobarlo aquí reabría el doble (Codex r3).
 *
 * Con `foto` (la que firmó este servidor, ver `leerFotoDelPaquete`) se entrega lo VENDIDO aunque el paquete ya cambió o se apagó:
 * el dinero ya entró. El tope por cliente sí se revisa, con el valor vigente: es una regla del negocio, no parte de lo vendido.
 *
 * hz:e681e423:D2: lo que YA se cobró en una venta del carrito (`cobradoEnOrden` con llave) se entrega aunque pase el máximo o el
 * paquete esté apagado, y queda escrito en el movimiento y en la bitácora: el dinero ya entró (el mercado: bloquear ANTES de
 * cobrar, entregar UNA vez lo cobrado). Sin llave (apps viejas, iOS, MCP) o desde la ficha la regla sigue: ahí la ficha pinta el
 * paquete en gris antes de cobrar (`packsAtLimit`), y sin llave el máximo es lo único que frena un reintento.
 */
export async function sellPackInPerson(
  venueId: string,
  packId: string,
  customerId: string,
  staffId: string,
  opts?: {
    note?: string
    deliveryKey?: string
    foto?: CreditPackSnapshot | null
    cobradoEnOrden?: boolean
    /** `Staff.id` de quien vendió según el aparato; `staffId` es la asignación de la sesión que ENTREGA. Ver `quienVendio`. */
    soldByStaffId?: string
  },
) {
  const deliveryKey = opts?.deliveryKey
  if (deliveryKey) {
    const previa = await compraDeLaLlave(venueId, deliveryKey, packId, customerId)
    if (previa) {
      logger.info('⏭️ [CREDIT PACK] Llave ya entregada: se contesta la misma compra', { purchaseId: previa.id, venueId, deliveryKey })
      return previa
    }
  }
  // hz:ddfcd1d0:D5: un almacén (o una sucursal con las ventas apagadas) no vende paquetes. Va después de la llave: el reintento de
  // una venta YA registrada contesta la misma compra en vez de un 403. Sin excepción para `cobradoEnOrden` (Codex r12 #1): el POS no
  // manda la orden que la respalda, así que el SERVIDOR no puede comprobar el cobro. La entrega en cola de un paquete ya cobrado no
  // llega aquí con las ventas apagadas: sólo se apaga una sucursal sin estrenar (`exigirSucursalSinEstrenar`).
  await assertVenueSalesEnabled(venueId)

  // hz:cf6cbc51:D5: en UNA foto de la base, como la lista (`getCreditPacks`). El renglón y sus otras clases salen de tablas distintas: una
  // edición de la dueña a la mitad los mezclaría.
  const pack = await prisma.$transaction(
    tx => tx.creditPack.findUnique({ where: { id: packId }, include: { items: { include: OTRAS_IDS } } }),
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  )
  if (!pack || pack.venueId !== venueId) throw new NotFoundError('Paquete no encontrado')
  const foto = opts?.foto?.creditPackId === packId ? opts.foto : null
  const yaCobrado = !!(opts?.cobradoEnOrden && deliveryKey)
  // Con foto se entrega aunque esté apagado (lo vendido manda, D4); sin foto, sólo si ya se cobró en el carrito. Las dos dejan rastro.
  const apagado = !pack.active
  if (!foto) {
    if (apagado && !yaCobrado) throw new BadRequestError('El paquete no está activo')
    if (pack.items.length === 0) throw new BadRequestError('El paquete no incluye productos')
  }

  const customer = await prisma.customer.findFirst({
    where: { id: customerId, venueId },
    select: { id: true },
  })
  if (!customer) throw new NotFoundError('Cliente no encontrado')

  let items: RenglonVendido[] = pack.items.map(i => ({ ...i, alsoProductIds: otrasClases(i) }))
  if (foto) {
    // SIN filtrar active/deletedAt: un producto archivado se entrega igual; sólo falta si se borró de verdad o es de otro negocio.
    const ids = foto.items.flatMap(i => [i.productId, ...(i.alsoProductIds ?? [])])
    const productos = await prisma.product.findMany({ where: { id: { in: ids }, venueId }, select: { id: true }, take: ids.length })
    const vendidos = renglonesDeLaFoto(foto.items, id => productos.some(x => x.id === id))
    if (!vendidos) throw new BadRequestError('Un producto del paquete vendido ya no existe en este negocio')
    items = vendidos
  }

  // 🔴 El monto lo pone el SERVIDOR, nunca quien llama. Antes venía en el body
  // (`opts.amountPaid`), así que un cliente podía acreditarse un paquete de $1,500
  // declarando que pagó $1 — y `Customer.totalSpent` y los reportes se lo creían.
  // Para una venta con descuento real existe el otro carril: el paquete va como renglón de la
  // cuenta y se entrega al cobrarla (`creditPacksOnPaidOrder`), con el importe de ese renglón.
  // La foto también es del servidor: sólo llega aquí si él la firmó.
  const amountPaid = new Prisma.Decimal(foto?.price ?? pack.price)
  const vendido: PackWithItems = foto
    ? {
        id: pack.id,
        venueId,
        price: amountPaid,
        active: true,
        validityDays: foto.validityDays,
        validityStartsOnFirstClass: foto.validityStartsOnFirstClass === true,
        maxPerCustomer: pack.maxPerCustomer,
        items,
      }
    : { ...pack, items }

  let purchase
  try {
    // Se repite también el choque de serialización (hz:nube0000:na7ffe52): Postgres rechaza a la perdedora mientras la ganadora TERMINA de
    // guardar, y en ese instante (medido: 1 a 101 ms) su compra todavía no se ve. La espera entre intentos le da tiempo de aparecer.
    purchase = await withSerializableRetry(
      async tx => {
        const vendedor = await quienVendio(tx, venueId, staffId, opts?.soldByStaffId)
        const entregada = await grantPackInTx(tx, {
          pack: vendido,
          venueId,
          customerId,
          staffId: vendedor.asignacion,
          amountPaid,
          deliveryKey,
          note: apagado ? [opts?.note, 'Ya cobrado: entregado con el paquete apagado'].filter(Boolean).join(' · ') : opts?.note,
          // 🔴 D17: vendido desde el carrito, el cobro de la orden ya sumó al «Total gastado»; aquí no se repite.
          countSpend: !opts?.cobradoEnOrden,
          topeSoloAviso: yaCobrado,
        })
        if (vendedor.nota) {
          await writeLegacyActivityAuditTx(tx, {
            action: 'CREDIT_PACK_SALE_DELIVERED_BY_OTHER',
            entity: 'CreditPackPurchase',
            entityId: entregada.id,
            staffId: vendedor.entrega,
            venueId,
            data: vendedor.nota,
          })
        }
        const sobreElTope = 'sobreElTope' in entregada ? entregada.sobreElTope : undefined
        if (sobreElTope || apagado) {
          // En la MISMA transacción (Codex r2 #5): un reintento sale por la llave antes de llegar aquí, así que una bitácora
          // escrita después del commit se podía perder para siempre. `staffId` es la asignación; la bitácora guarda a la persona.
          const persona = await tx.staffVenue.findFirst({ where: { id: staffId, venueId }, select: { staffId: true } })
          await writeLegacyActivityAuditTx(tx, {
            action: 'CREDIT_PACK_PAID_DELIVERED_OVER_RULE',
            entity: 'CreditPackPurchase',
            entityId: entregada.id,
            staffId: persona?.staffId ?? null,
            venueId,
            data: {
              packId,
              customerId,
              deliveryKey,
              ...(sobreElTope ? { maximo: sobreElTope } : {}),
              ...(apagado ? { apagado: true } : {}),
            },
          })
        }
        return entregada
      },
      { timeoutMs: 5_000, reintentarInterbloqueo: true, etiqueta: 'sellPackInPerson' },
    )
  } catch (err) {
    // Dos a la vez con la misma llave: pasa una sola. La perdedora tropieza con el índice único (P2002), con la serialización
    // (P2034, ya repetida) o con el tope que ya cuenta a la ganadora; sea cual sea, si la llave ya tiene compra, ésa es la respuesta.
    const ganadora = deliveryKey ? await compraDeLaLlave(venueId, deliveryKey, packId, customerId) : null
    if (ganadora) return ganadora
    // Agotados los intentos sale el error de la base (5xx), no el 409 del reintento: la tablet reintenta sola un 5xx, pero un 4xx deja
    // el paquete YA COBRADO en «rechazado», esperando a una persona (`clasificarEntrega`).
    throw esConflictoPersistente(err) ? (err as { cause?: unknown }).cause : err
  }

  logger.info('✅ [CREDIT PACK] In-person sale', { purchaseId: purchase.id, venueId, packId, customerId, staffId })

  return (await leerCompra({ id: purchase.id })) ?? purchase
}

/**
 * A customer's ACTIVE, non-expired credit balances, by customerId (the POS already
 * knows the customer). Shape mirrors the public lookupCustomerCredits so the client
 * can reuse the same decoding.
 */
export async function getCustomerCreditsById(venueId: string, customerId: string) {
  const customer = await prisma.customer.findFirst({
    where: { id: customerId, venueId },
    select: { id: true, firstName: true, lastName: true, email: true, phone: true },
  })
  if (!customer) throw new NotFoundError('Cliente no encontrado')

  const purchases = await prisma.creditPackPurchase.findMany({
    where: {
      venueId,
      customerId,
      status: CreditPurchaseStatus.ACTIVE,
      OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
    },
    include: {
      creditPack: { select: { name: true } },
      itemBalances: {
        where: { remainingQuantity: { gt: 0 } },
        orderBy: { id: 'asc' },
        include: { product: { select: { id: true, name: true, type: true, imageUrl: true } }, ...OTRAS_NOMBRES },
      },
    },
    orderBy: { expiresAt: 'asc' },
  })

  // Si no se puede calcular, el saldo llega igual y dice que el máximo quedó sin revisar (Codex r4 #5): la ficha no deja vender
  // un paquete con máximo sin saberlo, porque la cajera cobra antes de tocar «Ya cobré». Un servidor viejo no manda ninguno de
  // los dos campos y la app vende como antes.
  const packsAtLimit = await paquetesEnSuMaximo(venueId, customerId).catch(err => {
    logger.warn('[CREDIT PACK] No se pudo calcular packsAtLimit', { venueId, customerId, error: (err as Error).message })
    return null
  })
  const maximo: { packsAtLimit?: string[]; packsAtLimitUnknown?: true } = packsAtLimit ? { packsAtLimit } : { packsAtLimitUnknown: true }
  const conSaldo = purchases.filter(p => p.itemBalances.length > 0)
  // hz:05efe1a4:D3: sin estrenar, la app dice con qué empieza a contar («primera clase», «primera cita»). `conNombreJunto` quita los demás.
  const tipos = (p: (typeof conSaldo)[number]) =>
    p.daysFromFirstClass != null && !p.expiresAt ? { productTypes: tiposDe(p.itemBalances) } : {}
  return {
    customer,
    purchases: conSaldo.map(p => ({ ...p, ...tipos(p), itemBalances: p.itemBalances.map(b => conNombreJunto(b)) })),
    ...maximo,
  }
}

// ponytail: un negocio con más paquetes con máximo que esto no los revisa: contesta «sin revisar» y la ficha no los vende
// (el carrito sí). Subir el tope o contar por paquete si algún negocio llega.
const PAQUETES_CON_MAXIMO_TOPE = 200

/**
 * hz:e681e423:D2: los paquetes con máximo por clienta que ésta ya alcanzó (sin contar los devueltos, igual que `grantPackInTx`).
 * La ficha los pinta en gris ANTES de que la cajera cobre. Campo nuevo: las apps viejas lo ignoran. Primero los paquetes CON
 * máximo del negocio (pocos: ofertas de bienvenida) y sólo de ésos se cuentan sus compras (Codex r2 #7).
 */
async function paquetesEnSuMaximo(venueId: string, customerId: string): Promise<string[] | null> {
  // También los apagados (Codex r4 #4): una caja con la lista vieja todavía puede ofrecerlos.
  const conMaximo = await prisma.creditPack.findMany({
    where: { venueId, maxPerCustomer: { not: null } },
    select: { id: true, maxPerCustomer: true },
    orderBy: { id: 'asc' },
    take: PAQUETES_CON_MAXIMO_TOPE + 1,
  })
  if (conMaximo.length > PAQUETES_CON_MAXIMO_TOPE) return null
  if (conMaximo.length === 0) return []
  const compras = await prisma.creditPackPurchase.groupBy({
    by: ['creditPackId'],
    where: { venueId, customerId, creditPackId: { in: conMaximo.map(p => p.id) }, status: { not: CreditPurchaseStatus.REFUNDED } },
    _count: { _all: true },
  })
  const cuantas = new Map(compras.map(c => [c.creditPackId, c._count._all]))
  return conMaximo.filter(p => (cuantas.get(p.id) ?? 0) >= (p.maxPerCustomer ?? Infinity)).map(p => p.id)
}
