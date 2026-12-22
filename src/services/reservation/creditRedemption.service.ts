/**
 * El canje de créditos de una RESERVA, en un solo lugar (D679, Task 1).
 *
 * Lo usan los tres caminos que reservan con créditos, siempre en la MISMA transacción del alta: la clase del widget
 * (`createClassReservation`), la cita del widget (`enLaMismaTransaccion` de `createReservation`, hz:cf6cbc51:D2) y la clase de
 * la app de clientes (`createClassReservationForConsumer`). Antes eran tres
 * copias. El canje a mano del DASHBOARD y «Sí llegó» son correcciones de una persona y van aparte (guardia:
 * `tests/unit/architecture/canjeUnicoDeReservas.test.ts`).
 */
import { CreditPurchaseStatus, Prisma } from '@prisma/client'
import logger from '@/config/logger'
import { BadRequestError, UnauthorizedError } from '@/errors/AppError'
import { cubreElProducto, OTRAS_IDS } from '@/services/credits/coberturaDelSaldo'
import {
  type Audiencia,
  LUGAR_DEL_PASE,
  errorIlimitado,
  errorPaqueteVenceAntes,
  errorVenceAntes,
  exigirPeriodo,
} from '@/services/credits/ilimitado'
import { recalcularVigencia, usosVivos, vencimientoDesde } from '@/services/credits/vigenciaDesdePrimeraClase'

type Lector = Pick<Prisma.TransactionClient, 'creditItemBalance' | 'customer'>

/**
 * D679 (C1–C3) · el Ilimitado es personal: si algún saldo con el que se va a pagar es Ilimitado, la reserva toma el nombre, el
 * teléfono y el correo de la FICHA de la clienta de la sesión, nunca los del formulario. Lo que le falte a su ficha queda vacío
 * (`null`): un teléfono escrito por otra persona le abriría el kiosco. `null` si ninguno es Ilimitado (o no hay sesión: el canje
 * contesta 401). La marca de un saldo no cambia nunca, así que se lee sin candado y ANTES de crear la reserva: la confirmación por
 * correo y WhatsApp ya sale a la titular.
 */
export async function titularDelPase(
  db: Lector,
  args: { venueId: string; sessionCustomerId: string | null | undefined; balanceIds: string[] },
): Promise<{ guestName: string | null; guestPhone: string | null; guestEmail: string | null } | null> {
  if (!args.sessionCustomerId || args.balanceIds.length === 0) return null
  const ilimitado = await db.creditItemBalance.findFirst({
    where: { id: { in: args.balanceIds }, unlimited: true, creditPackPurchase: { venueId: args.venueId } },
    select: { id: true },
  })
  if (!ilimitado) return null
  return fichaDeLaTitular(db, args.venueId, args.sessionCustomerId)
}

/** Nombre (`firstName lastName`), teléfono y correo de la ficha; lo que falte, `null`. */
async function fichaDeLaTitular(
  db: Pick<Prisma.TransactionClient, 'customer'>,
  venueId: string,
  customerId: string,
): Promise<{ guestName: string | null; guestPhone: string | null; guestEmail: string | null } | null> {
  const ficha = await db.customer.findFirst({
    where: { id: customerId, venueId },
    select: { firstName: true, lastName: true, phone: true, email: true },
  })
  if (!ficha) return null
  const nombre = [ficha.firstName, ficha.lastName]
    .map(parte => parte?.trim())
    .filter(Boolean)
    .join(' ')
  return { guestName: nombre || null, guestPhone: ficha.phone || null, guestEmail: ficha.email || null }
}

/**
 * D679 · las reglas del pase, en orden: (a) 1 persona; (b) la clase o cita empieza antes de que venza; (c) en una clase, la titular
 * no tiene otra reserva viva (o en «No asistió») pagada con un Ilimitado suyo. Lo usan el canje y los cambios de horario.
 * hz:79185340:D6: con `purchaseId` (los cambios de horario) y una compra que cuenta desde la primera clase, (b) no se mide contra una fecha
 * que salió de la misma reserva que se mueve si ésta no ha empezado (sino contra la que darían las demás), y al final (d) `exigirPeriodo`.
 */
export async function revisarPase(
  tx: Prisma.TransactionClient,
  args: {
    venueId: string
    customerId: string
    expiresAt: Date | null
    timezone: string
    startsAt: Date
    classSessionId: string | null
    personas: number
    excludeReservationId: string
    /** D687: a quién le habla el texto del error. Default: a quien compró el pase. */
    audiencia?: Audiencia
    /** hz:79185340:D6: la compra del pase, en un cambio de horario de `excludeReservationId`. */
    purchaseId?: string
  },
): Promise<void> {
  if (args.personas > 1) throw errorIlimitado('CREDIT_UNLIMITED_ONE_SEAT', args.audiencia)
  let expiresAt = args.expiresAt
  if (args.purchaseId) {
    const compra = await tx.creditPackPurchase.findUnique({
      where: { id: args.purchaseId },
      select: { daysFromFirstClass: true, expiresAt: true },
    })
    if (compra?.daysFromFirstClass) {
      expiresAt = compra.expiresAt
      const usos = (await usosVivos(tx, [args.purchaseId])).get(args.purchaseId) ?? []
      const movida = usos.find(u => u.reservationId === args.excludeReservationId)
      if (movida && movida.hora.getTime() > Date.now()) {
        const primera = usos.find(u => u.reservationId !== args.excludeReservationId)
        expiresAt = primera ? vencimientoDesde(primera.hora, compra.daysFromFirstClass, args.timezone) : null
      }
    }
  }
  if (expiresAt && args.startsAt >= expiresAt) throw errorVenceAntes(expiresAt, args.timezone, args.audiencia)
  if (args.classSessionId) {
    const otroLugar = await tx.creditTransaction.findFirst({
      where: {
        venueId: args.venueId,
        type: 'REDEEM',
        customerId: args.customerId,
        creditItemBalance: { unlimited: true },
        reservation: { classSessionId: args.classSessionId, status: { in: LUGAR_DEL_PASE }, id: { not: args.excludeReservationId } },
      },
      select: { id: true },
    })
    if (otroLugar) throw errorIlimitado('CREDIT_UNLIMITED_SAME_CLASS', args.audiencia)
  }
  if (args.purchaseId) {
    await exigirPeriodo(tx, {
      purchaseId: args.purchaseId,
      startsAt: args.startsAt,
      sinReserva: args.excludeReservationId,
      timezone: args.timezone,
      audiencia: args.audiencia,
    })
  }
}

/** Los pases Ilimitados con los que se pagó una reserva: uno por compra, con su titular, su vencimiento y la compra. */
export async function pasesDeLaReserva(
  tx: Prisma.TransactionClient,
  venueId: string,
  reservationId: string,
): Promise<{ customerId: string; expiresAt: Date | null; purchaseId: string }[]> {
  // Una reserva tiene pocos canjes (uno por servicio); el tope sólo cuida la consulta.
  const canjes = await tx.creditTransaction.findMany({
    where: { venueId, reservationId, type: 'REDEEM', creditItemBalance: { unlimited: true } },
    select: { customerId: true, creditPackPurchaseId: true, creditPackPurchase: { select: { expiresAt: true } } },
    take: 50,
  })
  const porCompra = new Map(
    canjes.map(c => [
      c.creditPackPurchaseId,
      { customerId: c.customerId, expiresAt: c.creditPackPurchase.expiresAt, purchaseId: c.creditPackPurchaseId },
    ]),
  )
  return [...porCompra.values()]
}

/** La zona del negocio, para escribir la fecha de vencimiento como la ve la clienta. */
export async function zonaDelNegocio(tx: Prisma.TransactionClient, venueId: string): Promise<string> {
  const venue = await tx.venue.findUnique({ where: { id: venueId }, select: { timezone: true } })
  return venue?.timezone || 'America/Mexico_City'
}

/**
 * Fase 0.B — quién puede gastar créditos al reservar: SÓLO el customer de la sesión.
 *
 * Antes, sin sesión, el dueño se resolvía por `guestEmail/guestPhone` del body; como el
 * balance también era público por contacto, conocer el email de alguien bastaba para
 * obtener un balanceId y gastar sus créditos (auditoría 2, P1).
 *
 * - sin sesión → 401 CUSTOMER_AUTH_REQUIRED (antes de tocar la DB)
 * - sesión cuyo customer ya no existe en el venue → 400
 */
export async function requireSessionCustomerForCredits(
  tx: Prisma.TransactionClient,
  input: { sessionCustomerId: string | null | undefined; venueId: string },
): Promise<{ id: string }> {
  if (!input.sessionCustomerId) {
    throw new UnauthorizedError('Inicia sesión para pagar con tus créditos', 'CUSTOMER_AUTH_REQUIRED')
  }
  const customer = await tx.customer.findFirst({ where: { id: input.sessionCustomerId, venueId: input.venueId }, select: { id: true } })
  if (!customer) {
    throw new BadRequestError('No se encontro el cliente para canjear creditos')
  }
  return customer
}

/** El saldo de un paquete tal como queda DESPUÉS de un canje (lo lee la respuesta de la reserva de clase). */
export interface SaldoDespuesDelCanje {
  balanceId: string
  packName: string
  remaining: number
  original: number
  unlimited: boolean
  expiresAt: string | null
}

/** Qué textos ve la clienta: la clase (widget y app de clientes) y la cita hablaban distinto, y se conservan. */
export type ContextoDeCanje = 'CLASE' | 'CITA'

const TEXTOS: Record<
  ContextoDeCanje,
  {
    sinSaldo: (balanceId: string) => string
    otroProducto: string
    noAlcanza: (disponibles: number, necesarios: number) => string
    reason: (n: number) => string
  }
> = {
  CLASE: {
    sinSaldo: () => 'Balance de credito no encontrado',
    otroProducto: 'El credito no corresponde al producto de esta clase',
    noAlcanza: (d, n) => `No tienes suficientes creditos. Disponibles: ${d}, necesarios: ${n}. Compra mas creditos para continuar.`,
    reason: n => `Reserva de ${n} lugares`,
  },
  CITA: {
    sinSaldo: id => `Balance de credito no encontrado: ${id}`,
    otroProducto: 'El credito no corresponde a los servicios reservados',
    noAlcanza: (d, n) => `No tienes suficientes creditos. Disponibles: ${d}, necesarios: ${n}.`,
    reason: n => `Reserva de ${n} creditos`,
  },
}

/**
 * Canjea créditos de uno o más saldos contra una reserva ya creada. Cada saldo:
 *   1. se bloquea (`FOR UPDATE`);
 *   2. se valida: producto esperado, saldo suficiente, compra de la clienta de la sesión, ACTIVE y sin vencer;
 *   3. baja `creditsPerBalance` y deja un REDEEM;
 *   4. si la compra se quedó sin saldo, pasa a EXHAUSTED.
 *
 * Quien llama pasa la transacción: la clase canjea en la MISMA que crea la reserva (todo o nada); la cita, en la suya, con
 * compensación si falla.
 */
/**
 * hz:58b8415a:D2: «Requiere crédito para reservar» en una CITA en línea de un solo servicio: necesita, entre los saldos que se van
 * a canjear, uno que CUBRA su producto (en clases ya se exige al dar de alta). Va antes de crear la cita o abrir su liga de anticipo:
 * así ninguna cita de un servicio «sólo con créditos» nace sin canje. Recepción, panel y POS no pasan por aquí.
 */
export async function exigirCreditoDeLosServicios(
  db: Pick<Prisma.TransactionClient, 'product' | 'creditItemBalance'>,
  venueId: string,
  productIds: string[],
  balanceIds: string[],
): Promise<void> {
  // Sólo una cita de UN servicio (founder, 9-dic: «que después no sea un backfire»). La de varios servicios se queda como antes hasta
  // que hz:58b8415a:D1 resuelva un saldo por servicio, el adelanto del otro y comprar el que falta (Codex D2 r2 #2, #4).
  if (productIds.length !== 1) return
  const exigen = (
    await db.product.findMany({
      where: { id: { in: productIds }, venueId, requireCreditForBooking: true },
      select: { id: true, requireCreditForBooking: true },
      take: productIds.length,
    })
  ).filter(p => p.requireCreditForBooking === true)
  if (exigen.length === 0) return
  const saldos =
    balanceIds.length > 0
      ? await db.creditItemBalance.findMany({
          where: { id: { in: balanceIds }, creditPackPurchase: { venueId } },
          select: { productId: true, ...OTRAS_IDS },
          take: balanceIds.length,
        })
      : []
  const sinSaldo = exigen.filter(p => !saldos.some(s => cubreElProducto(s, p.id)))
  if (sinSaldo.length > 0) {
    throw new BadRequestError(
      'Este servicio se paga con créditos: entra a tu cuenta en la página de reservas del negocio y usa o compra un paquete.',
      'CREDIT_REQUIRED_FOR_BOOKING',
    )
  }
}

/**
 * hz:433063d4:D18: los candados de toda operación que toca varios saldos, ANTES de escribir nada y de recorrerlos en su propio orden: todos
 * los saldos en un lote por id y luego todas sus compras en otro. Así no se cruza con otro canje, otra cancelación ni el retiro de un
 * paquete. 🔴 Las compras no se dejan para después: guardar un `CreditTransaction` toma la suya (`FOR KEY SHARE`, por la llave foránea), y
 * tomarlas una por una en otro orden es un interbloqueo. Devuelve el estado de cada compra ya bajo su candado.
 */
export async function bloquearSaldosYComprasPorId(
  tx: Prisma.TransactionClient,
  balanceIds: string[],
): Promise<{ id: string; status: CreditPurchaseStatus }[]> {
  if (balanceIds.length === 0) return []
  const ids = Prisma.join(balanceIds)
  await tx.$queryRaw`SELECT id FROM "CreditItemBalance" WHERE id IN (${ids}) ORDER BY id FOR UPDATE`
  return tx.$queryRaw<{ id: string; status: CreditPurchaseStatus }[]>`
    SELECT id, status FROM "CreditPackPurchase"
    WHERE id IN (SELECT "creditPackPurchaseId" FROM "CreditItemBalance" WHERE id IN (${ids}))
    ORDER BY id FOR UPDATE`
}

export async function redeemCreditsForReservation(
  tx: Prisma.TransactionClient,
  args: {
    venueId: string
    reservationId: string
    confirmationCode: string
    /** Un saldo por canje (largo 1 = un solo producto). */
    balanceIds: string[]
    creditsPerBalance: number
    /** Identidad de SESIÓN — obligatoria (ver `requireSessionCustomerForCredits`). */
    customerId?: string | null
    /** Sólo informativos; NO identifican al dueño de los créditos. */
    customerEmail?: string
    customerPhone?: string
    /** Cada saldo debe cubrir alguno de estos productos, también con sus clases adicionales (nunca un balanceId de otro servicio). */
    expectedProductIds?: string[]
    /** Sólo elige los textos. Default `CITA`. */
    contexto?: ContextoDeCanje
    /**
     * hz:ea4f509b:D11: el recanje de un CAMBIO de clase que todavía no empieza (lo que ya se canjeó cuando el paquete era vigente).
     * Un paquete normal vencido después de reservar no lo frena: la clase ya estaba pagada. Un Ilimitado sigue con sus reglas (su vigencia es un
     * periodo) y una compra reembolsada o de otra clienta se rechaza igual.
     */
    recanjeDeUnCambio?: boolean
    /**
     * hz:cc60a312:D1: el cambio de clase (D11) pasa lo que ya estaba pagado a otra clase que todavía no empieza: no se frena porque la
     * clase nueva empiece después de que vence el paquete. Más amplio que `recanjeDeUnCambio`, que además exige la misma ficha porque
     * deja usar un paquete YA vencido (Codex código r1 #5).
     */
    esTraspaso?: boolean
  },
): Promise<{ creditsUsed: number; redeemed: boolean; balances: SaldoDespuesDelCanje[] }> {
  if (args.balanceIds.length === 0) {
    return { creditsUsed: 0, redeemed: false, balances: [] }
  }
  const textos = TEXTOS[args.contexto ?? 'CITA']

  const customer = await requireSessionCustomerForCredits(tx, { sessionCustomerId: args.customerId, venueId: args.venueId })

  // D679 (regla 5): la reserva bajo candado ANTES que los saldos (el mismo orden que cancelar). Así un cambio de horario y el canje
  // de un pase no se cruzan. Un paquete normal cobra EXACTAMENTE como antes (Codex código r1 #6): la reserva sólo se exige viva
  // —no cancelada— para un Ilimitado.
  const [reserva] = await tx.$queryRaw<
    { status: string; startsAt: Date; partySize: number; classSessionId: string | null }[]
  >`SELECT status, "startsAt", "partySize", "classSessionId" FROM "Reservation" WHERE id = ${args.reservationId} AND "venueId" = ${args.venueId} FOR UPDATE`
  // Tarjeta de sellos (hz:ca384958:D4, r4 #5): un canje que termina DESPUÉS de la llegada (la cita en línea canjea en su propia
  // transacción) reabre la marca, y el barrido vuelve a decidir con el canje ya visible. Bajo el candado de arriba y en la misma
  // transacción: si el canje falla, no se reabre nada; sin llegada marcada, no casa y no escribe.
  await tx.reservation.updateMany({
    where: { id: args.reservationId, venueId: args.venueId, stampEligibleAt: { not: null } },
    data: { stampProcessedAt: null },
  })
  let pagoConIlimitado = false

  if (args.balanceIds.length > 1) await bloquearSaldosYComprasPorId(tx, args.balanceIds)

  let totalCreditsUsed = 0
  const saldos: SaldoDespuesDelCanje[] = []
  const compraDelSaldo = new Map<string, string>()
  for (const balanceId of args.balanceIds) {
    const balances = await tx.$queryRaw<
      { id: string; remainingQuantity: number; creditPackPurchaseId: string; productId: string; unlimited: boolean }[]
    >`
      SELECT id, "remainingQuantity", "creditPackPurchaseId", "productId", "unlimited"
      FROM "CreditItemBalance"
      WHERE id = ${balanceId}
      FOR UPDATE
    `
    if (balances.length === 0) {
      throw new BadRequestError(textos.sinSaldo(balanceId))
    }
    const balance = balances[0]

    // hz:cf6cbc51:D5: si no es la primera clase del saldo, basta con que sea una de las adicionales.
    if (
      args.expectedProductIds &&
      !args.expectedProductIds.includes(balance.productId) &&
      !(await tx.creditItemBalanceProduct.findFirst({
        where: { creditItemBalanceId: balanceId, productId: { in: args.expectedProductIds } },
        select: { productId: true },
      }))
    ) {
      throw new BadRequestError(textos.otroProducto)
    }

    const purchase = await tx.creditPackPurchase.findUnique({
      where: { id: balance.creditPackPurchaseId },
      select: { status: true, expiresAt: true, customerId: true, daysFromFirstClass: true },
    })
    const validarCompra = () => {
      if (!purchase || purchase.customerId !== customer.id) {
        throw new BadRequestError('Credito no valido para este cliente')
      }
      if (purchase.status !== CreditPurchaseStatus.ACTIVE) {
        throw new BadRequestError('Los creditos ya no estan activos')
      }
      if (purchase.expiresAt && purchase.expiresAt < new Date() && !(args.recanjeDeUnCambio && !balance.unlimited)) {
        throw new BadRequestError('Los creditos han expirado')
      }
    }

    if (balance.unlimited) {
      // D679: el pase se revisa ANTES de «no alcanza» (su 99,999 nunca se enseña), y después de que la compra es suya y vigente.
      if (!reserva || reserva.status === 'CANCELLED') throw errorIlimitado('CREDIT_RESERVATION_NOT_ALIVE')
      validarCompra()
      const clase = reserva.classSessionId
        ? await tx.classSession.findUnique({ where: { id: reserva.classSessionId }, select: { startsAt: true } })
        : null
      await revisarPase(tx, {
        venueId: args.venueId,
        customerId: customer.id,
        expiresAt: purchase!.expiresAt,
        timezone: await zonaDelNegocio(tx, args.venueId),
        startsAt: clase?.startsAt ?? reserva.startsAt,
        classSessionId: reserva.classSessionId,
        personas: Math.max(reserva.partySize, args.creditsPerBalance),
        excludeReservationId: args.reservationId,
      })
      pagoConIlimitado = true
    }

    // hz:433063d4:D18: un paquete devuelto quedó en 0; lo que hay que decir es que ya no está activo, no «Disponibles: 0».
    if (purchase?.status === CreditPurchaseStatus.REFUNDED) validarCompra()
    if (balance.remainingQuantity < args.creditsPerBalance) {
      throw new BadRequestError(textos.noAlcanza(balance.remainingQuantity, args.creditsPerBalance))
    }
    validarCompra()
    // hz:cc60a312:D1 (founder, «2»): un paquete normal no paga una clase o cita que empieza cuando ya venció. Cuenta la hora vigente
    // de la clase (el estudio pudo moverla); el cambio de clase de D11 no se frena (esTraspaso).
    if (!balance.unlimited && !args.esTraspaso && purchase!.expiresAt && reserva) {
      const clase = reserva.classSessionId
        ? await tx.classSession.findUnique({ where: { id: reserva.classSessionId }, select: { startsAt: true } })
        : null
      if ((clase?.startsAt ?? reserva.startsAt) >= purchase!.expiresAt)
        throw errorPaqueteVenceAntes(purchase!.expiresAt, await zonaDelNegocio(tx, args.venueId))
    }
    // hz:79185340:D6: un Ilimitado desde la primera clase no se reserva al revés, con cualquier saldo de su compra. El cambio de clase
    // (`esTraspaso`) ya lo revisó antes de mover nada: aquí la fecha ya es una intermedia.
    if (purchase?.daysFromFirstClass != null && !args.esTraspaso && reserva) {
      const clase = reserva.classSessionId
        ? await tx.classSession.findUnique({ where: { id: reserva.classSessionId }, select: { startsAt: true } })
        : null
      await exigirPeriodo(tx, {
        purchaseId: balance.creditPackPurchaseId,
        startsAt: clase?.startsAt ?? reserva.startsAt,
        sinReserva: args.reservationId,
        timezone: await zonaDelNegocio(tx, args.venueId),
      })
    }

    await tx.creditItemBalance.update({
      where: { id: balanceId },
      data: { remainingQuantity: { decrement: args.creditsPerBalance } },
    })

    await tx.creditTransaction.create({
      data: {
        venueId: args.venueId,
        customerId: customer.id,
        creditPackPurchaseId: balance.creditPackPurchaseId,
        creditItemBalanceId: balanceId,
        type: 'REDEEM',
        quantity: -args.creditsPerBalance,
        reservationId: args.reservationId,
        reason: args.creditsPerBalance > 1 ? textos.reason(args.creditsPerBalance) : null,
      },
    })

    totalCreditsUsed += args.creditsPerBalance
    compraDelSaldo.set(balanceId, balance.creditPackPurchaseId)

    const remaining = await tx.creditItemBalance.findFirst({
      where: { creditPackPurchaseId: balance.creditPackPurchaseId, remainingQuantity: { gt: 0 } },
      select: { id: true },
    })
    if (!remaining) {
      await tx.creditPackPurchase.update({
        where: { id: balance.creditPackPurchaseId },
        data: { status: CreditPurchaseStatus.EXHAUSTED },
      })
    }

    // El saldo que queda, leído en esta misma transacción (también 0 con la compra ya EXHAUSTED).
    const despues = await tx.creditItemBalance.findUnique({
      where: { id: balanceId },
      select: {
        remainingQuantity: true,
        originalQuantity: true,
        unlimited: true,
        creditPackPurchase: { select: { expiresAt: true, creditPack: { select: { name: true } } } },
      },
    })
    if (despues) {
      saldos.push({
        balanceId,
        packName: despues.creditPackPurchase.creditPack.name,
        remaining: despues.remainingQuantity,
        original: despues.originalQuantity,
        unlimited: despues.unlimited,
        expiresAt: despues.creditPackPurchase.expiresAt ? despues.creditPackPurchase.expiresAt.toISOString() : null,
      })
    }
  }

  // hz:79185340:D6: la vigencia desde la primera clase sigue a sus usos. Con los canjes ya escritos, una sola vez por compra, y la
  // respuesta lleva la fecha que quedó (una compra normal no sale en el mapa y conserva la que se leyó).
  const vigencias = await recalcularVigencia(tx, [...new Set(compraDelSaldo.values())])
  for (const saldo of saldos) {
    const compra = compraDelSaldo.get(saldo.balanceId)!
    if (vigencias.has(compra)) saldo.expiresAt = vigencias.get(compra)?.toISOString() ?? null
  }

  if (pagoConIlimitado) {
    // D679: con la reserva bajo candado, queda a nombre y contacto de la titular (Codex código r1 #2: recepción pudo cambiarlo
    // entre el alta de la cita y este canje). Y se TOCA: un cambio de horario en SERIALIZABLE que la tomó con una foto de antes
    // de este canje choca aquí (40001) y se reintenta viendo el pase; sin esto, su foto no ve el REDEEM.
    const titular = await fichaDeLaTitular(tx, args.venueId, customer.id)
    await tx.reservation.update({ where: { id: args.reservationId }, data: { updatedAt: new Date(), ...(titular ?? {}) } })
  }

  logger.info(
    `[CREDIT REDEEM] ${totalCreditsUsed} credit(s) redeemed across ${args.balanceIds.length} balance(s) for reservation ${args.confirmationCode}`,
  )

  return { creditsUsed: totalCreditsUsed, redeemed: true, balances: saldos }
}
