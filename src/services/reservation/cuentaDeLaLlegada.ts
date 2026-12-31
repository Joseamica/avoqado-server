/**
 * Lo que cobra la cuenta que abre la llegada de una reserva: sus renglones y su total. Lo usan quien abre la cuenta
 * (`createOrderFromReservation`) y el anticipo que pide el personal, que nunca puede pasar de lo que se le va a descontar (hz:0e9fdf20:D1).
 */
import { Prisma } from '@prisma/client'
import { zonaDelNegocio } from '@/services/exports/horaDelNegocio'
import { grupoDelCliente } from '@/services/shared/decidirAutomatico'
import { esMonto, rebajaDe, rebajaDelAutomaticoCents } from '@/services/shared/descuentoSoloEnLaCaja'
import { elegirRegla, reglasDeCaja, type ReglaConAlcance } from '@/services/shared/reglasDeCaja'
import { aCentavos, porcentajeEnCentavos, repartirConTopes } from '@/services/shared/repartoDescuento'
import { creditosDeLaReserva, NOTA_PAGADA_CON_PAQUETE, productIdsDeLaReserva, tramosPorCreditos } from './loYaPagadoDeLaReserva'
import { reservaTraeAnticipoPorAplicar } from './reservationPrepaymentPredicates'

/** Impuesto SEPARADO de la cuenta. Cero por definición: el IVA va dentro del precio. */
export const SIN_IMPUESTO_SEPARADO = new Prisma.Decimal(0)

type LineDraft = {
  productId: string
  categoryId: string | null
  productName: string
  productSku: string
  categoryName: string | null
  unitPrice: Prisma.Decimal
  taxAmount: Prisma.Decimal
  total: Prisma.Decimal
  modifiers: Array<{ name: string; quantity: number; price: Prisma.Decimal; modifierId: string | null }>
  quantity: number
  notes: string | null
  /** El del catálogo de hoy, si este renglón se cobra a otro (hz:0e9fdf20:D8). */
  precioDeHoy: Prisma.Decimal | null
}
/** hz:2eb4740a:D15 · el descuento que se le pone solo a un renglón: `total` sigue completo y la rebaja va aparte, como en la caja. */
type ConSuAutomatico = LineDraft & { automatico: { regla: ReglaConAlcance; pesos: number } | null }

interface ReservaParaSuCuenta {
  startsAt: Date
  customerId: string | null
  productId: string | null
  productIds: string[]
  partySize: number | null
  modifiers: Array<{ productId: string; modifierId: string | null; name: string | null; quantity: number; price: Prisma.Decimal }>
  depositStatus: string | null
  depositAmount: Prisma.Decimal | null
  refundStatus: string | null
  depositSettledAt: Date | null
}

/**
 * hz:0e9fdf20:D8 · El precio que tenía cada servicio cuando la clienta reservó, del historial que escriben los disparadores de `Product`.
 * «Cuando reservó» es la hora en que aceptó (la cita que se paga en línea nace después, al entrar el pago) y, si se cambió de clase, la de la
 * primera reserva. Si el negocio le cambió el servicio, es la hora de ese cambio. Un servicio sin historial de esa fecha no sale: rige el de hoy.
 * `soloConPaquete`: si entonces pedía paquete. Lo dice la primera edición posterior que mandó ese campo (`updateProduct` lo apunta en la
 * bitácora); sin ediciones, o si es de antes de hz:2790c379:D3 y no dice qué pedía, lo de hoy.
 */
async function preciosAlReservar(
  tx: Prisma.TransactionClient,
  { venueId, reservationIds, productIds }: { venueId: string; reservationIds: string[]; productIds: string[] },
): Promise<{ reservationId: string; productId: string; price: Prisma.Decimal; soloConPaquete: boolean }[]> {
  return tx.$queryRaw`
    WITH RECURSIVE cadena AS (
      SELECT r."id" AS "de", r."id", r."createdAt", r."servicesChangedAt" FROM "Reservation" r
      WHERE r."id" IN (${Prisma.join(reservationIds)}) AND r."venueId" = ${venueId}
      UNION
      SELECT c."de", previa."id", previa."createdAt", previa."servicesChangedAt" FROM "Reservation" previa JOIN cadena c ON previa."changedToReservationId" = c."id"
    ), acepto AS (
      SELECT c."de", COALESCE(
        max(c."servicesChangedAt"),
        (SELECT k."createdAt" FROM "ReservationCheckout" k WHERE k."reservationId" = c."de"),
        min(c."createdAt")
      ) AS "el"
      FROM cadena c GROUP BY c."de"
    )
    SELECT a."de" AS "reservationId", h."productId", h."price", COALESCE(
      (SELECT (l."data"->'requireCreditForBooking'->>'from')::boolean FROM "ActivityLog" l
        CROSS JOIN LATERAL (SELECT COALESCE((l."data"->'requireCreditForBooking'->>'at')::timestamp, l."createdAt") AS "el") cambio
        WHERE l."entity" = 'Product' AND l."entityId" = p."id" AND l."action" = 'PRODUCT_UPDATED'
          AND l."data"->'changes' @> '["requireCreditForBooking"]' AND cambio."el" > a."el"
        ORDER BY cambio."el" LIMIT 1),
      p."requireCreditForBooking"
    ) AS "soloConPaquete"
    FROM "ProductPriceHistory" h JOIN "Product" p ON p."id" = h."productId" CROSS JOIN acepto a
    WHERE h."venueId" = ${venueId} AND h."productId" IN (${Prisma.join(productIds)})
      AND h."validFrom" <= a."el" AND (h."validTo" IS NULL OR h."validTo" > a."el")`
}

/**
 * hz:2790c379:D3 · De estas reservas de una clase, las que la apartaron cuando era gratis: costaba $0 y no pedía paquete (una «sólo con
 * paquete» en $0 se paga con el paquete: Codex D3 r1 #5 y r3). No deben nada aunque hoy cueste o lo pida: su llegada les cobra el precio más
 * bajo. Una clase que hoy es gratis no pregunta: lo es para todas.
 */
export async function laApartaronGratis(
  tx: Prisma.TransactionClient,
  venueId: string,
  clase: { id: string; price: unknown; requireCreditForBooking: boolean },
  reservationIds: string[],
): Promise<Set<string>> {
  if (reservationIds.length === 0 || (Number(clase.price) <= 0 && !clase.requireCreditForBooking)) return new Set()
  const precios = await preciosAlReservar(tx, { venueId, reservationIds, productIds: [clase.id] })
  return new Set(precios.filter(p => p.price.lte(0) && !p.soloConPaquete).map(p => p.reservationId))
}

/** `null`: la llegada no abre cuenta (sin servicio, o sus servicios ya no existen). */
export async function cuentaDeLaLlegada(
  tx: Prisma.TransactionClient,
  { venueId, reservationId, reservation }: { venueId: string; reservationId: string; reservation: ReservaParaSuCuenta },
) {
  // partySize drives line quantity so a family of 3 paying 1 charge sees the
  // correct total automatically. Defaults to 1 for legacy bookings — math is
  // unchanged for any reservation that didn't opt into multi-seat pricing.
  const seatCount = reservation.partySize ?? 1

  // Resolve productId list: multi-service array if present, else single id.
  const productIds = productIdsDeLaReserva(reservation)
  if (productIds.length === 0) return null // class-only or product-less booking

  const products = await tx.product.findMany({
    where: { id: { in: productIds }, venueId },
    select: {
      id: true,
      name: true,
      sku: true,
      price: true,
      taxRate: true,
      categoryId: true,
      category: { select: { name: true } },
    },
  })
  if (products.length === 0) return null
  const productById = new Map(products.map(p => [p.id, p]))

  // 3. Group modifiers by their tagged productId for line-level attachment.
  const modifiersByProduct = new Map<string, typeof reservation.modifiers>()
  for (const m of reservation.modifiers) {
    if (!modifiersByProduct.has(m.productId)) modifiersByProduct.set(m.productId, [])
    modifiersByProduct.get(m.productId)!.push(m)
  }

  // 4. Compute monetary totals.
  //
  // 🔴 DINERO: el precio del catálogo es FINAL — el IVA va DENTRO, no encima.
  //
  // Hasta el 2026-09-03 esto hacía `lineTax = lineSubtotal × product.taxRate` y lo
  // SUMABA al total. Con `Product.taxRate` en `@default(0.16)` y ningún formulario
  // que exponga el campo, eso inflaba 16% cada cita (medido en un negocio real: la
  // dueña confirmó que el precio es el de lista, sin sumarle nada).
  // En México el precio en pantalla ya trae el IVA salvo que
  // diga "+ IVA" (misma convención que Fudo: "el precio indicado es el precio final
  // de venta, incluyendo los impuestos"; el impuesto se desglosa en el comprobante,
  // no se suma a la cuenta).
  //
  // 🔑 `taxAmount = 0` NO es cosmético: es el discriminador que el CFDI lee para
  // decidir que el precio trae el IVA adentro y desglosarlo hacia atrás
  // (`pricesIncludeIva` en `fiscal/cfdi.service.ts` → `splitIvaIncluded`). Dejarlo
  // en 0 alinea este camino con los otros ocho caminos de venta nativos, que ya lo
  // escriben así.
  //
  // ⚠️ Cuando exista un discriminador explícito de intención del negocio (hoy no se
  // puede distinguir "el dueño eligió 16%" de "el schema lo rellenó"), ESTE es el
  // único sitio de esta función que hay que tocar para volver a sumar el impuesto.

  // D20 0a: los lugares de cada servicio ya pagados con créditos de esta reserva (sin créditos, un solo tramo: igual que antes).
  const tramosDe = tramosPorCreditos(productIds, seatCount, await creditosDeLaReserva(tx, { venueId, reservationId }))

  type Servicio = (typeof products)[number]
  const cuentaCon = (precioDe: (p: Servicio) => Prisma.Decimal) => {
    let subtotal = new Prisma.Decimal(0)
    const lines: LineDraft[] = []
    let lugaresPagados = 0

    for (const [indice, pid] of productIds.entries()) {
      const product = productById.get(pid)
      if (!product) continue
      for (const tramo of tramosDe[indice]) {
        if (tramo.pagado) lugaresPagados += tramo.quantity
        const lugares = tramo.quantity
        const unitPrice = tramo.pagado ? new Prisma.Decimal(0) : precioDe(product)
        // Line subtotal scales with the seats of this line (all seats when nothing is prepaid): a partySize=3 walk-in charges
        // 3× the class price in one transaction. seatCount=1 (the historical default) leaves the math identical.
        const lineSubtotal = unitPrice.mul(lugares)
        subtotal = subtotal.add(lineSubtotal)

        const modRows = modifiersByProduct.get(pid) ?? []
        const modLines: LineDraft['modifiers'] = []
        for (const m of modRows) {
          // Modifiers are per-seat add-ons: 1 "Esmalte de color" picked at
          // booking time times a family of 3 means 3 esmaltes on the bill.
          const lineTotalMod = new Prisma.Decimal(m.price).mul(m.quantity).mul(lugares)
          subtotal = subtotal.add(lineTotalMod)
          modLines.push({
            name: m.name ?? '',
            // `quantity` se queda PER-UNIT porque hay dos lectores que lo exigen: el analytics
            // de inventario multiplica el mismo por la cantidad del renglon
            // (`modifierInventoryAnalytics.service.ts`: `orderItemQty * modifierQty`), y el KDS
            // imprime "Nx <nombre>" — en 3 manicures con un esmalte cada una, "3x Esmalte" le
            // mentiria a quien prepara.
            quantity: m.quantity,
            // 🔴 …y por eso los lugares viajan en el PRECIO. El reporte de ingresos
            // (`lineRevenue.ts`) suma `unitPrice x quantity + Sum(price x quantity)` y NO
            // multiplica los modificadores por la cantidad del renglon. Sin los lugares aqui,
            // 3 manicures con esmalte se COBRAN en $450 y se REPORTAN en $350: el duenio ve un
            // numero y el banco otro. Es el mismo contrato que ya cumple el otro escritor de
            // esta tabla, los canales de delivery (`core/types.ts`: «`price` ya viene
            // multiplicado por la cantidad del padre»). D20 0a: con dos tramos, cada uno con SUS lugares.
            price: new Prisma.Decimal(m.price).mul(lugares),
            modifierId: m.modifierId,
          })
        }

        lines.push({
          productId: product.id,
          categoryId: product.categoryId,
          productName: product.name,
          productSku: product.sku,
          categoryName: product.category?.name ?? null,
          unitPrice,
          taxAmount: SIN_IMPUESTO_SEPARADO,
          // 🔴 DINERO (hz:e0a0a18d:D2): el total del renglón lleva SIEMPRE sus extras, como en la TPV y el POS. Todo recálculo de la cuenta
          // (agregar, quitar, anular, descontar, regalar) la rehace sumando estos totales: con sólo el servicio, los extras dejaban de
          // cobrarse. Vale igual para el renglón de $0 (pagado con paquete o gratis), que sin ellos la factura omitiría (D20 0a).
          // `m.price` ya viene por todos los lugares del renglón. El IVA está contenido en el precio.
          total: modLines.reduce((t, m) => t.add(m.price.mul(m.quantity)), lineSubtotal),
          modifiers: modLines,
          quantity: lugares,
          notes: tramo.pagado ? NOTA_PAGADA_CON_PAQUETE : null,
          precioDeHoy: tramo.pagado || unitPrice.equals(product.price) ? null : product.price,
        })
      }
    }

    // El subtotal de la cuenta ES la suma de precios de lista: el IVA ya está contenido.
    const precios = new Map(products.map(p => [p.id, precioDe(p)]))
    return { lines, subtotal, lugaresPagados, seatCount, precios }
  }

  // hz:0e9fdf20:D8 · Se cobra el más bajo entre el precio de cuando reservó y el de hoy (founder, 17-oct: docs/proyectos/
  // precio-que-vio-el-cliente.md del workspace). Si ya pagó en línea justo la cuenta a los precios de cuando reservó, sale a ésos:
  // con uno que bajó después, la diferencia que pagó no quedaría en ninguna cuenta.
  const alReservar = new Map(
    (await preciosAlReservar(tx, { venueId, reservationIds: [reservationId], productIds })).map(p => [p.productId, p.price]),
  )
  const aceptado = (p: Servicio) => alReservar.get(p.id) ?? p.price
  const aceptada = cuentaCon(aceptado)
  const anticipo = reservaTraeAnticipoPorAplicar(reservation) ? reservation.depositAmount : null
  const cuenta = anticipo?.equals(aceptada.subtotal) ? aceptada : cuentaCon(p => Prisma.Decimal.min(aceptado(p), p.price))
  const { rebajados, descuento, descuentoQueNoCupo } = await ponerAutomaticos(tx, venueId, reservation, cuenta, anticipo)
  return { ...cuenta, lines: rebajados, descuento, descuentoQueNoCupo, total: cuenta.subtotal.sub(descuento) }
}

/**
 * hz:2eb4740a:D15 · Los descuentos que el dueño marcó para que la caja los ponga sola, según la hora de la CITA (llegar antes o tarde no lo
 * cambia) y el grupo de hoy de la clienta (D14). La rebaja nunca deja la cuenta por debajo del anticipo que se le va a descontar: lo que la
 * clienta ya pagó de más no quedaría en ninguna cuenta (la misma razón de D8, arriba). Tampoco en $0 (un 99.99 % de $10 redondea a los $10):
 * sin total no nace cuenta.
 */
async function ponerAutomaticos(
  tx: Prisma.TransactionClient,
  venueId: string,
  { startsAt: horaDeLaCita, customerId }: Pick<ReservaParaSuCuenta, 'startsAt' | 'customerId'>,
  { lines, subtotal }: { lines: LineDraft[]; subtotal: Prisma.Decimal },
  anticipo: Prisma.Decimal | null,
) {
  const reglas = await reglasDeCaja(tx, venueId, horaDeLaCita)
  const zona = reglas.length > 0 ? await zonaDelNegocio(venueId, tx) : ''
  const grupoId = reglas.length > 0 ? await grupoDelCliente(tx, venueId, customerId) : null
  const candidatos = lines.map(l => {
    const producto = { id: l.productId, categoryId: l.categoryId, precioCents: aCentavos(l.unitPrice) }
    const regla = elegirRegla(reglas, producto, horaDeLaCita, zona, grupoId)
    if (!regla) return { regla, centavos: 0 }
    const base = aCentavos(l.total)
    const rebaja = rebajaDe(regla)
    return {
      regla,
      centavos: esMonto(rebaja) ? rebajaDelAutomaticoCents(rebaja, base, { piezas: l.quantity }) : porcentajeEnCentavos(base, rebaja.value),
    }
  })
  const cabe = aCentavos(subtotal) - Math.max(1, aCentavos(anticipo))
  const puestos = repartirConTopes(
    cabe,
    candidatos.map(c => ({ peso: c.centavos, tope: c.centavos })),
  )
  const rebajados = lines.map((l, i): ConSuAutomatico => {
    const { regla } = candidatos[i]
    return { ...l, automatico: regla && puestos[i] > 0 ? { regla, pesos: puestos[i] / 100 } : null }
  })
  const suma = (centavos: number[]) => new Prisma.Decimal(centavos.reduce((s, c) => s + c, 0)).div(100)
  const descuento = suma(puestos)
  return { rebajados, descuento, descuentoQueNoCupo: suma(candidatos.map(c => c.centavos)).sub(descuento) }
}

/** La cuenta que abriría la llegada de esta reserva. `null`: no abriría (sin servicio, o es de un pase: la visita la paga su app). */
export async function cuentaPrevista(tx: Prisma.TransactionClient, { venueId, reservationId }: { venueId: string; reservationId: string }) {
  const reservation = await tx.reservation.findFirst({
    where: { id: reservationId, venueId },
    select: {
      startsAt: true,
      customerId: true,
      productId: true,
      productIds: true,
      partySize: true,
      modifiers: { select: { productId: true, modifierId: true, name: true, quantity: true, price: true } },
      depositStatus: true,
      depositAmount: true,
      refundStatus: true,
      depositSettledAt: true,
      aggregatorBooking: { select: { id: true } },
    },
  })
  if (!reservation || reservation.aggregatorBooking) return null
  return cuentaDeLaLlegada(tx, { venueId, reservationId, reservation })
}

/**
 * Hasta cuánto puede ser el anticipo de esta reserva: su precio, sin el descuento que se pone solo. Ése se decide al llegar y cede ante lo ya
 * pagado; medirlo aquí dejaría muerta la liga que la clienta ya tiene si mueven su cita a un día con descuento (hz:2eb4740a:D15).
 */
export const topeDelAnticipo = async (
  tx: Prisma.TransactionClient,
  cita: { venueId: string; reservationId: string },
): Promise<Prisma.Decimal | null> => (await cuentaPrevista(tx, cita))?.subtotal ?? null

/** Lo que cobraría la llegada de esta reserva. `null`: no abriría cuenta. */
export const totalDeLaLlegada = async (
  tx: Prisma.TransactionClient,
  cita: { venueId: string; reservationId: string },
): Promise<Prisma.Decimal | null> => (await cuentaPrevista(tx, cita))?.total ?? null
