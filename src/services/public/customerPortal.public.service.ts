/**
 * Customer Portal Public Service
 *
 * Handles:
 * - Customer login (email + password, sólo cuentas que ya la tienen; las nuevas entran con código)
 * - Portal data (credits + reservations)
 *
 * Uses existing Customer.password field — no new tables.
 */

import bcrypt from 'bcryptjs'
import { formatInTimeZone } from 'date-fns-tz'
import { CreditPurchaseStatus, OnlineOrderPaymentMode, OnlineOrderStatus, Prisma, type PaymentStatus } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import logger from '@/config/logger'
import { withDeadlockRetry, type TxConReintento } from '@/utils/serializableRetry'
import { DEFAULT_TIMEZONE } from '@/utils/datetime'
import { utcTs } from '@/utils/sqlDates'
import { venueHasFeatureAccess } from '@/services/access/basePlan.service'
import { getStampCardStatus } from '@/services/wallet/stampLedger.service'
import { premioEsComboSql } from '@/services/wallet/ventaConCombo'
import AppError, { BadRequestError, ConflictError, UnauthorizedError } from '@/errors/AppError'
import { decryptGiftCardCode, formatGiftCardCode } from '@/services/giftCards/giftCardCode'
import { esSobreDeSaldoAFavorSql } from '@/services/giftCards/giftCardLedger'
import { revalidarSesionEnTx } from '@/services/giftCards/giftCardClaim.service'
import { guardadoVivoWhere } from '@/services/online-ordering/alLlegar/vivo'
import { OPEN_ONLINE_STATUSES } from '@/services/online-ordering/constants'
import { fromActiveCursor, toActiveCursor } from '@/services/online-ordering/inbox.service'
import { premiosParaLaTienda } from '@/services/loyalty/loGanado.service'
import { paraElla } from '@/services/online-ordering/salida/enEspera'
import { resolveServicesMany, type ServiceResolvable } from '@/services/reservation/reservation-services.resolver'
import { estadoDeHoy, plazosDeSalida, salidaALaVista, type SalidaALaVista } from '@/services/online-ordering/salida/proyeccion'
import { esperasDeSalida } from '@/services/online-ordering/salida/tocaPreparar'
import {
  DEVOLUCIONES_PUBLICAS,
  PUBLIC_CARD_STATUS,
  devolucionPublica,
  estadoPublicoDeAlLlegar,
  sigueEnEspera,
  type AlLlegarPublico,
  type DevolucionPublica,
  type PublicCardStatus,
} from '@/services/online-ordering/card/estadoPublico'
import { FOLIO_CERRADO } from '@/services/shared/cuentaCancelada'
import { esVentaCerrada } from '@/services/shared/orderBalance'
import { ACTOR_DE_LA_CORTESIA } from '@/services/shared/llaveDelDescuentoDeMesa'
import { usosSeparadosDeLaClienta } from '@/services/shared/aplicacionDelDescuento'
import { generateCustomerSession, type ContactoProbado } from '@/jwt.service'
import { normalizarTelefonoMx, phonesMatch } from '@/utils/phone'
import { CLASE_CON_BANDERAS, comoSeOfrece, OTRAS_CLASES, saldosQueCubren } from '@/services/credits/coberturaDelSaldo'
import { errorIlimitado } from '@/services/credits/ilimitado'
import { olvidarLigasEnviadas } from '@/services/reservation/contactoDeLaReserva'
import { aceptaPaquetes } from '@/services/credits/paqueteVendible'
import type { CustomerAuthContext } from '@/middlewares/customerAuth.middleware'
import { mismoCorreo } from '@/utils/mismoNombre'
import { apartarReto, consumirReto, requestOtp } from '@/services/public/otpAuth.public.service'
import { fichaConContacto, repetirSiChoca, tapar, type SesionEmitida } from '@/services/public/sesionDeCliente.service'

/**
 * 🔴 Toda cuenta nueva se crea con código (auditoría de seguridad 2026-09-30/10-01, decisión del founder del 1-oct): `verifyOtp`
 * prueba que el correo o el teléfono son de quien entra. El registro con contraseña le entregaba a cualquiera la cuenta de un
 * cliente que existía sin contraseña (y por teléfono le cambiaba el correo) y dejaba «apartar» el correo de alguien antes de
 * que reservara. Responde SIEMPRE lo mismo y no consulta nada: tampoco dice si el contacto ya existe o está desactivado. La
 * ruta sigue viva para que una página vieja en caché le muestre al cliente qué hacer.
 */
export function registerCustomer(): never {
  throw new BadRequestError(
    'Para crear tu cuenta, entra con un código: te lo mandamos a tu WhatsApp o a tu correo.',
    'CUSTOMER_REGISTER_USE_CODE',
  )
}

/**
 * Login with email + password
 */
export async function loginCustomer(venueId: string, email: string, password: string) {
  const customer = await prisma.customer.findUnique({
    where: { venueId_email: { venueId, email } },
    omit: { password: false }, // el omit global la esconde (hz:60d1595d:D1)
  })

  if (!customer || !customer.password) {
    throw new UnauthorizedError('Correo o contraseña incorrectos')
  }

  const valid = await bcrypt.compare(password, customer.password)
  if (!valid) {
    throw new UnauthorizedError('Correo o contraseña incorrectos')
  }

  // Fase 0.B: una cuenta desactivada por el venue no recibe token por ninguna puerta.
  // Se comprueba DESPUÉS del password para no revelar el estado a quien no lo sabe.
  if (customer.active === false) {
    throw new UnauthorizedError('Esta cuenta está desactivada', 'CUSTOMER_INACTIVE')
  }

  // S7 (P2-1, codex-plan2-r1 #2): la sesión única, SIN contactos probados. La contraseña prueba la ficha, no su correo: el panel
  // cambia el correo sin probarlo (`customer.dashboard.service.ts` `updateCustomer`) y la contraseña sigue igual.
  const token = generateCustomerSession({ sub: customer.id, venueId, v: customer.versionDeSesion, contactos: [] })

  return {
    token,
    customer: {
      id: customer.id,
      firstName: customer.firstName,
      lastName: customer.lastName,
      email: customer.email,
      phone: customer.phone,
    },
  }
}

/**
 * Update customer profile (authenticated)
 */
export async function updateProfile(venueId: string, customerId: string, data: { firstName?: string; lastName?: string; phone?: string }) {
  // 🔴 El teléfono ya no se cambia desde aquí (auditoría 2026-10-01): sin probar que era suyo, alguien ponía el de otra persona y
  // el portal le mostraba sus reservas de invitado con su `cancelSecret`. Lo cambia el negocio desde su dashboard (`updateCustomer`):
  // entrar con código desde otro número abre OTRA cuenta, no mueve ésta. Una página vieja que manda el MISMO teléfono (en cualquier
  // formato) sigue guardando los nombres.
  if (data.phone) {
    const actual = await prisma.customer.findFirst({ where: { id: customerId, venueId }, select: { phone: true } })
    if (data.phone !== actual?.phone && !phonesMatch(data.phone, actual?.phone)) {
      throw new BadRequestError(
        'El teléfono no se cambia desde aquí. Para actualizarlo sin perder tu historial, pide ayuda al negocio.',
        'CUSTOMER_PHONE_CHANGE_NOT_ALLOWED',
      )
    }
  }

  const customer = await withDeadlockRetry(
    async tx => {
      // D679 (C7): mientras tenga un Ilimitado vigente, su nombre (el que ven recepción y el kiosco) lo corrige el estudio, no
      // ella: el pase es personal. Reenviar el mismo nombre no es cambiarlo. Codex código r1 #5: la revisión y la escritura van en
      // la misma transacción, con la ficha bajo candado (la entrega de un paquete también la toca), así no se cruzan.
      if (data.firstName !== undefined || data.lastName !== undefined) {
        await tx.$queryRaw`SELECT id FROM "Customer" WHERE id = ${customerId} AND "venueId" = ${venueId} FOR UPDATE`
        const actual = await tx.customer.findFirst({ where: { id: customerId, venueId }, select: { firstName: true, lastName: true } })
        const cambia =
          (data.firstName !== undefined && (data.firstName.trim() || null) !== (actual?.firstName?.trim() || null)) ||
          (data.lastName !== undefined && (data.lastName.trim() || null) !== (actual?.lastName?.trim() || null))
        if (cambia) {
          const pase = await tx.creditItemBalance.findFirst({
            where: {
              unlimited: true,
              creditPackPurchase: {
                venueId,
                customerId,
                status: CreditPurchaseStatus.ACTIVE,
                OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
              },
            },
            select: { id: true },
          })
          if (pase) throw errorIlimitado('CREDIT_UNLIMITED_NAME_LOCKED')
        }
      }
      return tx.customer.update({
        where: { id: customerId },
        data: {
          ...(data.firstName !== undefined ? { firstName: data.firstName } : {}),
          ...(data.lastName !== undefined ? { lastName: data.lastName } : {}),
        },
        select: {
          id: true,
          firstName: true,
          lastName: true,
          email: true,
          phone: true,
        },
      })
    },
    { etiqueta: 'updateProfile' },
  )

  return { customer }
}

/**
 * Get all customer portal data (requires authenticated customer)
 *
 * S7 (P2-1): las reservas de INVITADA (con su `cancelSecret`) se buscan sólo con los contactos que ESTA sesión probó; antes, con el
 * teléfono y el correo de la ficha, que el panel puede cambiar sin probar. Sin contactos (token de reservas de hoy, contraseña) sólo
 * se ven las de la ficha y `invitadaRequiereEntrar` le pide a la tienda «Entra otra vez para ver tus reservas como invitada».
 */
export async function getCustomerPortal(venueId: string, customerId: string, auth?: SesionDelPortal) {
  const customer = await prisma.customer.findFirst({
    where: { id: customerId, venueId },
    select: {
      id: true,
      firstName: true,
      lastName: true,
      email: true,
      phone: true,
      loyaltyPoints: true,
      totalVisits: true,
    },
  })

  const contactos = auth?.contactos ?? []
  const invitadaRequiereEntrar = contactos.length === 0
  if (!customer) {
    return { customer: null, credits: { purchases: [] }, reservations: { upcoming: [], past: [] }, invitadaRequiereEntrar }
  }

  const now = new Date()
  const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000)

  // Sus reservas, y las de invitada con un contacto probado (en su forma probada y, si es el mismo, en la que guarda la ficha).
  const contactFilter = [{ customerId: customer.id }, ...reservasPorContactoProbado(customer, contactos)]

  const [purchases, upcomingReservations, pastReservations] = await Promise.all([
    prisma.creditPackPurchase.findMany({
      where: {
        venueId,
        customerId: customer.id,
        status: CreditPurchaseStatus.ACTIVE,
        OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
      },
      include: {
        creditPack: { select: { name: true } },
        itemBalances: {
          where: { remainingQuantity: { gt: 0 }, ...saldosQueCubren() },
          orderBy: { id: 'asc' },
          include: { product: { select: { ...CLASE_CON_BANDERAS, imageUrl: true } }, ...OTRAS_CLASES },
        },
      },
      orderBy: { expiresAt: 'asc' },
    }),

    prisma.reservation.findMany({
      where: {
        venueId,
        startsAt: { gte: now },
        status: { in: ['PENDING', 'CONFIRMED'] },
        OR: contactFilter,
      },
      select: {
        confirmationCode: true,
        cancelSecret: true,
        status: true,
        startsAt: true,
        endsAt: true,
        duration: true,
        partySize: true,
        guestName: true,
        spotIds: true,
        productId: true,
        productIds: true,
        product: { select: { id: true, name: true, price: true } },
      },
      orderBy: { startsAt: 'asc' },
      take: 20,
    }),

    prisma.reservation.findMany({
      where: {
        venueId,
        startsAt: { lt: now, gte: thirtyDaysAgo },
        OR: contactFilter,
      },
      select: {
        confirmationCode: true,
        status: true,
        startsAt: true,
        endsAt: true,
        duration: true,
        partySize: true,
        guestName: true,
        productId: true,
        productIds: true,
        product: { select: { id: true, name: true, price: true } },
      },
      orderBy: { startsAt: 'desc' },
      take: 20,
    }),
  ])

  // S13: UNA lectura de la configuración de lealtad para la cartilla, los puntos y el premio.
  const config = await seccion('lealtad', venueId, () =>
    prisma.loyaltyConfig.findUnique({
      where: { venueId },
      select: { active: true, stampsEnabled: true, earnedRewardsOff: true, redemptionRate: true },
    }),
  )

  // 🔴 De esto depende que el boton "Guardar mi tarjeta" aparezca en el widget. Se
  // consulta la configuracion ANTES del avance: si el negocio no usa sellos, leer una
  // cartilla que no existe es una consulta por cada apertura del portal, en TODOS los
  // venues — y la mayoria no usa sellos.
  const stampCard = await (async () => {
    const apagada = { enabled: false as const, stampsEarned: 0, stampsRequired: 0, rewardLabel: '' }
    try {
      if (!config?.stampsEnabled) return apagada
      const estado = await getStampCardStatus(venueId, customer.id)
      return {
        enabled: true as const,
        stampsEarned: estado.stampsEarned,
        stampsRequired: estado.stampsRequired,
        rewardLabel: estado.rewardLabel,
        // Sin lealtad en el plan, la ruta del pase contesta 403: el widget esconde sólo la liga, y lo que ella ya juntó se sigue
        // viendo. Si no se pudo leer, `true`: esa ruta también deja pasar en ese caso (hz:39ee10e9:D1).
        canSave: await venueHasFeatureAccess(venueId, 'LOYALTY_PROGRAM').catch(() => true),
      }
    } catch {
      // El portal es donde el cliente ve sus reservaciones y sus creditos. Que no se
      // pueda leer una cartilla no puede dejarlo sin nada: se degrada a "sin tarjeta".
      return apagada
    }
  })()

  // S13 (P2-6): «Mi cuenta». Cada sección es opcional: lo apagado sale `null`, y una sección que no se pudo leer también (con su `warn`)
  // sin dejar a la clienta sin el resto. Un 401 (la sesión cambió bajo el candado, R1) nunca se esconde. Secuenciales a propósito:
  // cada sección ocupa a lo más dos conexiones del pool a la vez (su página y su total).
  const ahora = new Date()
  const puntos = config?.active
    ? {
        saldo: customer.loyaltyPoints,
        valor: new Prisma.Decimal(customer.loyaltyPoints).mul(config.redemptionRate).toDecimalPlaces(2).toNumber(),
      }
    : null
  // hz:be99f328:D42: el premio de sellos sólo depende de la tarjeta de sellos, no del interruptor de PUNTOS.
  // Codex r1 #4 (hz:ca384958:D3): como el carrito de la tienda (S4), un combo no se anuncia ni tapa a uno de una parte.
  const premio = config
    ? await seccion('premio', venueId, async () => {
        if (!(await premiosParaLaTienda(venueId, config))) return null
        const filas = await prisma.$queryRaw<Array<{ id: string; rewardLabel: string }>>`
          SELECT sr.id, sr."rewardLabel" FROM "StampReward" sr
          WHERE sr."venueId" = ${venueId} AND sr."customerId" = ${customer.id} AND sr.status = 'PENDING'
            AND (sr."expiresAt" IS NULL OR sr."expiresAt" > ${utcTs(ahora)})
            AND NOT (${premioEsComboSql('sr')})
          ORDER BY sr."createdAt" ASC, sr.id ASC
          LIMIT 1`
        return filas[0] ?? null
      })
    : null
  const descuentos = await seccion('descuentos', venueId, () => listarMisDescuentos(venueId, customer.id, {}))
  const zona = (await seccion('zona del negocio', venueId, () => zonaDelNegocio(venueId))) ?? DEFAULT_TIMEZONE
  const saldoAFavor = await seccion('saldo a favor', venueId, () => miSaldoAFavor(venueId, customer.id, zona, ahora))
  const tarjetas = await seccion('tarjetas', venueId, () => listarMisTarjetas(venueId, customer.id, auth ?? { contactos: [] }, {}, zona))
  // Shake al salir (hz:a5bfc2b4:D1): lo apuntado se lee ANTES que los pedidos. Si la caja toca «Ya llegó» entre las dos lecturas, sale en las
  // dos (nunca en ninguna) y se queda en los pedidos: su cuenta acaba de nacer, así que va al principio de esta primera página.
  const leidos = await seccion('apuntados', venueId, () => misApuntados(venueId, customer.id, ahora))
  const pedidos = await seccion('pedidos', venueId, () => listarMisPedidos(venueId, customer.id, {}))
  const apuntados = leidos?.filter(g => !pedidos?.items.some(p => p.trackingToken === g.trackingToken)) ?? []

  return {
    customer,
    credits: { purchases: purchases.map(p => ({ ...p, itemBalances: p.itemBalances.map(b => comoSeOfrece(b, aceptaPaquetes)) })) },
    reservations: {
      upcoming: await conSusServicios(upcomingReservations),
      past: await conSusServicios(pastReservations),
    },
    stampCard,
    invitadaRequiereEntrar,
    puntos,
    premioDisponible: premio ? { id: premio.id, etiqueta: premio.rewardLabel } : null,
    descuentos,
    saldoAFavor,
    tarjetas,
    pedidos,
    // Sin nada apuntado, la respuesta de siempre.
    ...(apuntados.length > 0 ? { apuntados } : {}),
    // R7': el aviso firmado que S7 puso en la sesión al entrar; los tokens anteriores no lo traen.
    otraFicha: auth?.otraFicha ?? null,
  }
}

/** hz:3b3000c9:D5: los nombres de TODOS los servicios de cada cita, en su orden; `product` sigue siendo sólo el primero (páginas viejas). */
async function conSusServicios<T extends ServiceResolvable>(reservas: T[]) {
  return (await resolveServicesMany(reservas)).map(({ productId: _uno, productIds: _todos, services, ...reserva }) => ({
    ...reserva,
    services: services.map(({ id, name }) => ({ id, name })),
  }))
}

/**
 * Las reservas que se encuentran con los contactos que ESTA sesión probó (S7): el teléfono en su forma probada y, si es el mismo
 * número, en la que guarda la ficha; el correo sin importar mayúsculas. Lo comparten el portal y `filtroDeReservasDeLaClienta`.
 */
function reservasPorContactoProbado(customer: { phone: string | null }, contactos: ContactoProbado[]): Prisma.ReservationWhereInput[] {
  return contactos.map(c =>
    c.tipo === 'PHONE'
      ? {
          guestPhone: {
            in: [
              c.valor,
              ...(customer.phone && customer.phone !== c.valor && phonesMatch(c.valor, customer.phone) ? [customer.phone] : []),
            ],
          },
        }
      : { guestEmail: mismoCorreo(c.valor) },
  )
}

/**
 * Las reservas de la clienta: las de su ficha, y las de INVITADA (sin ficha) hechas con un contacto que esta sesión probó. A
 * diferencia del portal, una reserva de OTRA ficha que trae su correo o su teléfono NO sale (ni su `cancelSecret`): el contacto
 * sólo prueba las reservas que nadie más reclamó. Sin contactos probados, sólo las de su ficha.
 */
export function filtroDeReservasDeLaClienta(
  customer: { id: string; phone: string | null },
  contactos: ContactoProbado[],
): Prisma.ReservationWhereInput {
  const porContacto = reservasPorContactoProbado(customer, contactos)
  return { OR: [{ customerId: customer.id }, ...(porContacto.length > 0 ? [{ customerId: null, OR: porContacto }] : [])] }
}

// ---- S13 (P2-6): «Mi cuenta», sus listas y su paginación ----

/** Lo que el portal necesita de la sesión. Los tokens de hoy (reservas, pedidos) también llegan aquí. */
export type SesionDelPortal = Pick<CustomerAuthContext, 'contactos'> &
  Partial<Pick<CustomerAuthContext, 'tipo' | 'v' | 'verifiedPhone' | 'otraFicha'>>

/** Una sección de «Mi cuenta» que falla sale `null` (con su `warn`); un 401 sube: la sesión ya no vale. */
async function seccion<T>(nombre: string, venueId: string, leer: () => Promise<T>): Promise<T | null> {
  try {
    return await leer()
  } catch (error) {
    if (error instanceof AppError && error.statusCode === 401) throw error
    logger.warn(`[MiCuenta] no se pudo leer la sección «${nombre}»`, {
      venueId,
      error: error instanceof Error ? error.message : String(error),
    })
    return null
  }
}

/** ¿La sesión probó un contacto? (sesión con contactos, o el token de pedidos de hoy con su teléfono; nunca el de reservas de hoy). */
function proboContacto(auth: SesionDelPortal): boolean {
  if (auth.tipo === 'RESERVAS_DE_HOY') return false
  return auth.contactos.length > 0 || (auth.tipo === 'PEDIDOS_DE_HOY' && !!auth.verifiedPhone)
}

async function zonaDelNegocio(venueId: string): Promise<string> {
  const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { timezone: true } })
  return venue?.timezone || DEFAULT_TIMEZONE
}

export interface PaginaDeMiCuenta<T> {
  items: T[]
  total: number
  nextCursor: string | null
}
export interface PedirPagina {
  cursor?: string
  limit?: number
}
type Despues = { createdAt: Date; id: string } | null

const PAGINA_POR_OMISION = 20
const PAGINA_TOPE = 50

/** El SERVIDOR impone el tamaño: 1 a 50, 20 por omisión. Un límite hostil se recorta, nunca falla. */
export function tamanoDePagina(limit?: number): number {
  const n = Math.trunc(Number(limit))
  if (limit === undefined || !Number.isFinite(n)) return PAGINA_POR_OMISION
  return Math.min(Math.max(n, 1), PAGINA_TOPE)
}

/** El cursor es el de la etapa 1 («<createdAt ISO>_<id>», `ACTIVE_CURSOR_PATTERN`); mal formado ⇒ 400 en español. */
const leerCursor = (cursor?: string): Despues => (cursor ? fromActiveCursor(cursor) : null)

/** Orden `(createdAt DESC, id DESC)`: la página sigue DESPUÉS de la última fila de la anterior. */
const despuesDe = (d: Despues): Prisma.Sql => (d ? Prisma.sql`AND (t."createdAt", t.id) < (${utcTs(d.createdAt)}, ${d.id})` : Prisma.empty)

function cortar<F extends { createdAt: Date; id: string }>(filas: F[], tamano: number): { pagina: F[]; nextCursor: string | null } {
  const pagina = filas.slice(0, tamano)
  return { pagina, nextCursor: filas.length > tamano ? toActiveCursor(pagina[pagina.length - 1]) : null }
}

const pesos = (d: Prisma.Decimal | number | string) => new Prisma.Decimal(d).toDecimalPlaces(2).toNumber()

// pedidos

/** Shake al salir (hz:a5bfc2b4:D1): lo que pidió para la salida de una clase y todavía no es cuenta. */
export interface MiApuntado {
  trackingToken: string
  folio: string
  total: number
  salida: SalidaALaVista
}

/**
 * Los suyos que siguen en pie con la clase de HOY (`estadoDeHoy`), los que salen primero arriba, a lo más 20: dos lecturas en total. La
 * hora no está en la fila, así que se ordenan aquí.
 * ponytail: lee a lo más 50 vivos de UNA clienta; se pide uno por reserva y para clases a menos de 48 h, así que no los junta.
 */
async function misApuntados(venueId: string, customerId: string, ahora: Date): Promise<MiApuntado[]> {
  const filas = await prisma.onlineOrderGuardado.findMany({
    where: { ...guardadoVivoWhere(venueId, ahora), customerId, salidaDeReservaId: { not: null } },
    select: {
      id: true,
      venueId: true,
      status: true,
      valeHasta: true,
      salidaDeReservaId: true,
      trackingToken: true,
      folio: true,
      total: true,
    },
    orderBy: [{ valeHasta: 'asc' }, { id: 'asc' }],
    take: PAGINA_TOPE,
  })
  const plazos = await plazosDeSalida(prisma, filas)
  return filas
    .flatMap(g => {
      const hoy = plazos.get(g.id)
      return hoy && estadoDeHoy(g, hoy, ahora) === 'GUARDADO' ? [{ g, hoy }] : []
    })
    .sort((x, y) => x.hoy.salida.getTime() - y.hoy.salida.getTime())
    .slice(0, PAGINA_POR_OMISION)
    .map(({ g, hoy }) => ({ trackingToken: g.trackingToken, folio: g.folio, total: pesos(g.total), salida: salidaALaVista(hoy) }))
}

/**
 * Sus cuentas: las de su ficha y, shake al salir (hz:a5bfc2b4:D1), las de lo que ELLA apuntó para una salida y nacieron sin ficha al llegar
 * (`FICHA_INACTIVA`), mientras no sean de otra persona. La dueña es la primaria y, sin ella, `Order.customerId` (`beneficiarioDeLaVenta`): la
 * TPV, al ligar, sólo escribe la primaria. `IS NULL` evita repetir las de su ficha. El `LATERAL … LIMIT 1` obliga a partir de sus guardados
 * y buscar cada cuenta por su id, nunca a recorrer las que no tienen ficha. Sus guardados salen del índice parcial
 * `OnlineOrderGuardado_customerId_salida_idx`: el `"salidaDeReservaId" IS NOT NULL` va literal para que Postgres lo pueda usar.
 */
const susCuentas = (venueId: string, customerId: string) => Prisma.sql`
      SELECT o.id, o."orderNumber", o.total, o."paymentStatus"::text AS "paymentStatus"
      FROM "Order" o
      WHERE o."customerId" = ${customerId} AND o."venueId" = ${venueId}
      UNION ALL
      SELECT x.id, x."orderNumber", x.total, x."paymentStatus"
      FROM "OnlineOrderGuardado" g
      CROSS JOIN LATERAL (
        SELECT o.id, o."orderNumber", o.total, o."paymentStatus"::text AS "paymentStatus"
        FROM "Order" o
        WHERE o.id = g."orderId" AND o."venueId" = ${venueId} AND o."customerId" IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM "OrderCustomer" oc WHERE oc."orderId" = o.id AND oc."isPrimary" AND oc."customerId" <> ${customerId}
          )
        LIMIT 1
      ) x
      WHERE g."venueId" = ${venueId} AND g.status = 'LLEGO' AND g."customerId" = ${customerId} AND g."salidaDeReservaId" IS NOT NULL`

/**
 * Sus pedidos en línea. El cursor lo aporta `OnlineOrder` (`createdAt`, `id`). Manda la `Order` de la clienta: el `MATERIALIZED` y el
 * `LATERAL … LIMIT 1` obligan a partir de `Order(customerId)` y a buscar su `OnlineOrder` por `orderId` (único), así nunca se recorren
 * filas de otras clientas (R5', medido en `miCuenta.integration.test.ts`).
 * ponytail: recorre el historial de UNA clienta en cada página (10,000 pedidos medidos); si alguien pasa de ahí, índice
 * `Order(venueId, customerId, createdAt)` con CONCURRENTLY.
 */
export function sqlDePedidos(venueId: string, customerId: string, d: Despues, tamano: number): Prisma.Sql {
  return Prisma.sql`
    WITH suyas AS MATERIALIZED (${susCuentas(venueId, customerId)}
    )
    SELECT t.id, t."createdAt", t.status, t."trackingToken", s."orderNumber", s.total, s."paymentStatus"
    FROM suyas s
    CROSS JOIN LATERAL (
      SELECT oo.id, oo."createdAt", oo.status::text AS status, oo."trackingToken"
      FROM "OnlineOrder" oo
      WHERE oo."orderId" = s.id AND oo."venueId" = ${venueId}
      LIMIT 1
    ) t
    WHERE TRUE ${despuesDe(d)}
    ORDER BY t."createdAt" DESC, t.id DESC
    LIMIT ${tamano + 1}`
}

export function sqlDeTotalDePedidos(venueId: string, customerId: string): Prisma.Sql {
  return Prisma.sql`
    SELECT count(*)::int AS total
    FROM (${susCuentas(venueId, customerId)}
    ) s
    CROSS JOIN LATERAL (
      SELECT 1 FROM "OnlineOrder" oo WHERE oo."orderId" = s.id AND oo."venueId" = ${venueId} LIMIT 1
    ) t`
}

/** D661 (Ruling 55): la tarjeta de un pedido pagado en línea, como la ve la clienta (de `PUBLIC_CARD_STATUS`, el mismo del seguimiento). */
export type TarjetaDeMiPedido = 'APARTADA' | 'COBRADA' | 'LIBERANDO' | 'LIBERADA'
const TARJETA_DE_MI_PEDIDO = {
  AUTHORIZED: 'APARTADA',
  CONFIRMING: 'APARTADA', // cobrando al abrir: todavía no se cobró
  CAPTURED: 'COBRADA',
  RELEASING: 'LIBERANDO',
  RELEASED: 'LIBERADA',
} as const satisfies Record<PublicCardStatus, TarjetaDeMiPedido>

export interface MiPedido {
  folio: string
  estado: string
  pagado: boolean
  total: number
  trackingToken: string
  creadoEl: string
  /**
   * D661 (Ruling 55), campos nuevos y opcionales (un widget viejo los ignora): si se pagó con tarjeta en línea («Mi equipo» o «Nadie»),
   * el estado de esa tarjeta, las horas de «No lo recogió», de la devolución pedida y de «Devuelto» (ISO o `null`), y la devolución con
   * el MISMO mapeo del seguimiento (`devolucionPublica`).
   */
  pagoEnLinea?: boolean
  tarjeta?: TarjetaDeMiPedido | null
  notPickedUpAt?: string | null
  refundRequestedAt?: string | null
  refundedAt?: string | null
  refund?: DevolucionPublica | null
  /** Shake al salir (hz:a5bfc2b4:D1): como en el seguimiento, mientras el pedido no termina y sólo si la reserva es de esta ficha. */
  salida?: SalidaALaVista
  /** Ya está pagado y todavía no se prepara, como en el seguimiento: también si la reserva es de otra ficha. */
  enEspera?: true
  /** hz:be9ff982:D1: se pagó con tarjeta al pedirlo y se prepara cuando ella llegue, como en el seguimiento. Sólo mientras espera. */
  alLlegar?: AlLlegarPublico
}

/**
 * D661 (Ruling 55): lo del pago en línea de los pedidos de UNA página y, si son para la salida de una clase, su reserva, en una sola lectura
 * (sin N+1; la página ya está acotada).
 */
async function tarjetasDeLaPagina(venueId: string, ids: string[]) {
  if (ids.length === 0) return new Map<string, never>()
  const filas = await prisma.onlineOrder.findMany({
    where: { id: { in: ids }, venueId },
    take: ids.length,
    select: {
      id: true,
      orderId: true,
      salidaDeReservaId: true,
      pickupDeadlineAt: true,
      arrivedAt: true,
      paymentMode: true,
      notPickedUpAt: true,
      refundRequestedAt: true,
      refundedAt: true,
      charge: { select: { status: true, cardRefunds: DEVOLUCIONES_PUBLICAS } },
    },
  })
  return new Map(filas.map(f => [f.id, f]))
}

/** GET /venues/:venueSlug/customer/orders?cursor=&limit= — y la primera página del portal. */
export async function listarMisPedidos(venueId: string, customerId: string, pedir: PedirPagina): Promise<PaginaDeMiCuenta<MiPedido>> {
  const tamano = tamanoDePagina(pedir.limit)
  const d = leerCursor(pedir.cursor)
  const [filas, [cuenta]] = await Promise.all([
    prisma.$queryRaw<
      Array<{
        id: string
        createdAt: Date
        status: OnlineOrderStatus
        trackingToken: string
        orderNumber: string
        total: Prisma.Decimal
        paymentStatus: PaymentStatus
      }>
    >(sqlDePedidos(venueId, customerId, d, tamano)),
    prisma.$queryRaw<Array<{ total: number }>>(sqlDeTotalDePedidos(venueId, customerId)),
  ])
  const { pagina, nextCursor } = cortar(filas, tamano)
  const enLinea = await tarjetasDeLaPagina(
    venueId,
    pagina.map(f => f.id),
  )
  // Sin ninguno de salida (los cerrados sin entregarse no cuentan), no se lee nada más.
  const esperas = await esperasDeSalida(
    prisma,
    pagina.flatMap(f => {
      const o = enLinea.get(f.id)
      return o && !FOLIO_CERRADO.includes(f.status) ? [{ ...o, venueId }] : []
    }),
  )
  const ahora = new Date()
  return {
    items: pagina.map(f => {
      const o = enLinea.get(f.id)
      const estado = o?.charge ? PUBLIC_CARD_STATUS[o.charge.status] : undefined
      const espera = esperas.get(f.id)
      const suyo = paraElla({ ...f, arrivedAt: o?.arrivedAt ?? null, refundedAt: o?.refundedAt ?? null }, espera, ahora)
      const publico = estadoPublicoDeAlLlegar(
        {
          status: suyo.estado,
          salidaDeReservaId: o?.salidaDeReservaId ?? null,
          pickupDeadlineAt: o?.pickupDeadlineAt ?? null,
          charge: o?.charge ?? null,
        },
        ahora,
      )
      return {
        folio: f.orderNumber,
        estado: publico.status,
        pagado: esVentaCerrada(f.paymentStatus),
        total: pesos(f.total),
        trackingToken: f.trackingToken,
        creadoEl: f.createdAt.toISOString(),
        pagoEnLinea: o?.paymentMode === OnlineOrderPaymentMode.CARD_ONLINE,
        tarjeta: estado ? TARJETA_DE_MI_PEDIDO[estado] : null,
        notPickedUpAt: o?.notPickedUpAt?.toISOString() ?? null,
        refundRequestedAt: o?.refundRequestedAt?.toISOString() ?? null,
        refundedAt: suyo.refundedAt?.toISOString() ?? null,
        refund: devolucionPublica(o?.charge?.cardRefunds ?? []) ?? null,
        ...(suyo.salida && OPEN_ONLINE_STATUSES.includes(suyo.estado) && espera?.hoy?.customerId === customerId
          ? { salida: suyo.salida }
          : {}),
        ...(suyo.enEspera && sigueEnEspera(publico.alLlegar, o) ? { enEspera: true } : {}),
        ...(publico.alLlegar ? { alLlegar: publico.alLlegar } : {}),
      }
    }),
    total: cuenta?.total ?? 0,
    nextCursor,
  }
}

// tarjetas y saldo a favor

export type EstadoDeTarjeta = 'ACTIVA' | 'BLOQUEADA' | 'DESACTIVADA' | 'VENCIDA'

/** R6: el estado que ve la clienta; sólo ACTIVA está disponible (el saldo de las demás se muestra, pero no como utilizable). */
function estadoDe(t: { status: string; expiresAt: Date | null }, ahora: Date): EstadoDeTarjeta {
  if (t.status !== 'ACTIVE' && t.status !== 'BLOCKED') return 'DESACTIVADA'
  if (t.expiresAt && t.expiresAt.getTime() <= ahora.getTime()) return 'VENCIDA'
  return t.status === 'BLOCKED' ? 'BLOQUEADA' : 'ACTIVA'
}

/**
 * Las tarjetas que ELLA guardó: con su `customerId` y que NO son saldo a favor (EL predicado, `esSobreDeSaldoAFavorSql`). El predicado
 * va dentro de un `(SELECT …)` escalar a propósito: así Postgres lo evalúa por cada tarjeta suya con el índice `[giftCardId, createdAt]`
 * de la libreta, en vez de convertirlo en un anti-join que recorra la libreta de todo el negocio (R5').
 */
const susTarjetas = (venueId: string, customerId: string) =>
  Prisma.sql`g."venueId" = ${venueId} AND g."customerId" = ${customerId} AND NOT (SELECT ${esSobreDeSaldoAFavorSql('g')})`

/**
 * El cursor lo aporta `GiftCard` (`createdAt`, `id`), desde el índice `(venueId, customerId)`.
 * ponytail: ordena las tarjetas de UNA clienta (500 medidas); si alguien junta miles, índice `(venueId, customerId, createdAt)`.
 */
export function sqlDeTarjetas(venueId: string, customerId: string, d: Despues, tamano: number): Prisma.Sql {
  return Prisma.sql`
    SELECT t.id, t."createdAt", t."codeLast4", t."codeEnc", t.balance, t.status, t."expiresAt"
    FROM (
      SELECT g.id, g."createdAt", g."codeLast4", g."codeEnc", g.balance, g.status::text AS status, g."expiresAt"
      FROM "GiftCard" g
      WHERE ${susTarjetas(venueId, customerId)}
    ) t
    WHERE TRUE ${despuesDe(d)}
    ORDER BY t."createdAt" DESC, t.id DESC
    LIMIT ${tamano + 1}`
}

export function sqlDeTotalDeTarjetas(venueId: string, customerId: string): Prisma.Sql {
  return Prisma.sql`SELECT count(*)::int AS total FROM "GiftCard" g WHERE ${susTarjetas(venueId, customerId)}`
}

export interface MiTarjeta {
  id: string
  last4: string
  saldo: number
  venceEl: string | null
  /** Sólo con una sesión que probó un contacto, revalidada bajo el candado de la ficha (R1), y sólo de una tarjeta ACTIVA. */
  codigo: string | null
  estado: EstadoDeTarjeta
  disponible: boolean
}

type FilaDeTarjeta = {
  id: string
  createdAt: Date
  codeLast4: string
  codeEnc: string
  balance: Prisma.Decimal
  status: string
  expiresAt: Date | null
}

/**
 * GET /venues/:venueSlug/customer/gift-cards?cursor=&limit= — y la primera página del portal. Con contacto probado, la página se lee
 * DENTRO de una transacción corta que toma la ficha `FOR SHARE` y revalida la sesión (R1/R1'); el código se descifra después del commit.
 */
export async function listarMisTarjetas(
  venueId: string,
  customerId: string,
  auth: SesionDelPortal,
  pedir: PedirPagina,
  zona?: string,
): Promise<PaginaDeMiCuenta<MiTarjeta>> {
  const tamano = tamanoDePagina(pedir.limit)
  const d = leerCursor(pedir.cursor)
  const revela = proboContacto(auth)
  const zonaDeVencer = zona ?? (await zonaDelNegocio(venueId))
  const leidas = revela
    ? await withDeadlockRetry(
        async tx => {
          await revalidarSesionEnTx(tx, venueId, { ...auth, customerId })
          const filas = await tx.$queryRaw<FilaDeTarjeta[]>(sqlDeTarjetas(venueId, customerId, d, tamano))
          const [cuenta] = await tx.$queryRaw<Array<{ total: number }>>(sqlDeTotalDeTarjetas(venueId, customerId))
          return { filas, total: cuenta?.total ?? 0 }
        },
        { etiqueta: 'listarMisTarjetas' },
      )
    : await Promise.all([
        prisma.$queryRaw<FilaDeTarjeta[]>(sqlDeTarjetas(venueId, customerId, d, tamano)),
        prisma.$queryRaw<Array<{ total: number }>>(sqlDeTotalDeTarjetas(venueId, customerId)),
      ]).then(([filas, [cuenta]]) => ({ filas, total: cuenta?.total ?? 0 }))
  const ahora = new Date()
  const { pagina, nextCursor } = cortar(leidas.filas, tamano)
  return {
    items: pagina.map(f => {
      const estado = estadoDe(f, ahora)
      return {
        id: f.id,
        last4: f.codeLast4,
        saldo: pesos(f.balance),
        venceEl: f.expiresAt ? formatInTimeZone(f.expiresAt, zonaDeVencer, 'yyyy-MM-dd') : null,
        codigo: revela && estado === 'ACTIVA' ? formatGiftCardCode(decryptGiftCardCode(f.codeEnc)) : null,
        estado,
        disponible: estado === 'ACTIVA',
      }
    }),
    total: leidas.total,
    nextCursor,
  }
}

export interface MiSaldoAFavor {
  last4: string
  saldo: number
  /** Siempre `null`: el saldo a favor se gasta con el teléfono de la clienta y su código nunca se enseña (S8a, `giftCardCuenta.service.ts`). */
  codigo: null
  venceEl: string | null
  estado: EstadoDeTarjeta
  disponible: boolean
}

/** Su sobre vivo, UNO, el que elige `prepararSobreDeSaldoAFavorEnTx` (`giftCardLedger.ts`): ACTIVE o BLOCKED, el más viejo. */
async function miSaldoAFavor(venueId: string, customerId: string, zona: string, ahora: Date): Promise<MiSaldoAFavor | null> {
  const [s] = await prisma.$queryRaw<Array<{ codeLast4: string; balance: Prisma.Decimal; status: string; expiresAt: Date | null }>>`
    SELECT g."codeLast4", g.balance, g.status::text AS status, g."expiresAt"
    FROM "GiftCard" g
    WHERE g."venueId" = ${venueId} AND g."customerId" = ${customerId} AND g.status IN ('ACTIVE', 'BLOCKED')
      AND ${esSobreDeSaldoAFavorSql('g')}
    ORDER BY g."createdAt" ASC, g.id ASC
    LIMIT 1`
  if (!s) return null
  const estado = estadoDe(s, ahora)
  return {
    last4: s.codeLast4,
    saldo: pesos(s.balance),
    codigo: null,
    venceEl: s.expiresAt ? formatInTimeZone(s.expiresAt, zona, 'yyyy-MM-dd') : null,
    estado,
    disponible: estado === 'ACTIVA',
  }
}

// descuentos

const vigenteAhora = (alias: 'cd' | 'd', ahora: Date) =>
  Prisma.sql`(${Prisma.raw(alias)}."validFrom" IS NULL OR ${Prisma.raw(alias)}."validFrom" <= ${utcTs(ahora)})
    AND (${Prisma.raw(alias)}."validUntil" IS NULL OR ${Prisma.raw(alias)}."validUntil" >= ${utcTs(ahora)})`

/** Cuántas veces usó ELLA el descuento `d` (de la tabla `usos` de su historial; 0 si nunca). */
const susUsos = Prisma.sql`COALESCE((SELECT u.n FROM usos u WHERE u."discountId" = d.id), 0)`

/**
 * R3/R4: los descuentos que le tocan, en UNA consulta: los asignados (`CustomerDiscount`) y los de su grupo, vigentes HOY por la
 * INTERSECCIÓN de las fechas de la asignación y del catálogo (`vigenteHasta` = la menor; `LEAST` ignora los nulos), activos y no
 * agotados. Un descuento que llega por los dos caminos sale una vez, con la vigencia más larga. No mira el horario del día (un happy
 * hour asignado es suyo aunque hoy no sea su hora). El cursor lo aporta `Discount` (`createdAt`, `id`).
 *  - Agotado por clienta (codex-s13-r2 #2): la asignación con `maxUses` usa su propio contador (es el override del esquema); sin él,
 *    hereda `Discount.maxUsesPerCustomer`, igual que el de su grupo.
 *  - Tarjeta na24531d (fase 1): las filas que nacen al cobrar vales V7 (`reparto.deValeV7`) son sólo reporte y no cuentan como uso.
 *  - hz:b0c28cec:D17 v2: sus cuentas anuladas o borradas tampoco (anular sin cobrar no gasta), como el motor y el descuento asignado.
 *    Y cuenta CUENTAS, no filas (Codex r5 #3: etiqueta + cupón del mismo descuento en una cuenta = 1 uso).
 *  - D13-B (Codex de publicación r8 #3): la cortesía sin tope de Mesas no deja fila; su constancia (`llaveDelDescuentoDeMesa`) cuenta
 *    como una cuenta con ese descuento, como en el motor, sin mirar su tipo de hoy (Codex r10 #5). Se busca desde las constancias del
 *    negocio (índice único por negocio y actor; pocas), no una por cuenta × descuento (CI, R5': 10,000 × 100 pasaba de 150 ms). Una
 *    cuenta fusionada cuenta sólo por su constancia (Codex r11 #1).
 *  - Sus usos (`usos`) se cuentan UNA vez y desde SUS órdenes (`Order(customerId)` → `OrderDiscount(orderId)`; el `OFFSET 0` impide
 *    que Postgres lo cambie por un recorrido de las aplicaciones del descuento, que son de todas las clientas). Es `MATERIALIZED` y
 *    sólo se lee dentro del `CASE`: si ningún candidato tiene límite por clienta, no se calcula (R5', medido en
 *    `miCuenta.integration.test.ts`).
 *    ponytail: recorre el historial de UNA clienta (10,000 órdenes medidas); si alguien pasa de ahí, índice
 *    `Order(venueId, customerId)` o un contador por (clienta, descuento). ponytail: las constancias se recorren todas las del negocio
 *    (una por cortesía sin tope dada en Mesas); si un negocio junta cientos de miles, el mismo contador lo resuelve.
 */
function cteDeDescuentos(venueId: string, customerId: string, ahora: Date): Prisma.Sql {
  // Una aplicación, importes por producto (founder, 21-dic-2026, «T-S»): docs/superpowers/specs/2026-12-20-separar-cuenta-un-solo-camino-design.md
  // Una aplicación separada es UN uso de su beneficiaria, en la cuenta donde nació, como el motor y el descuento asignado.
  return Prisma.sql`
    WITH usos AS MATERIALIZED (
      SELECT o."discountId", count(DISTINCT o.id)::int AS n FROM (
        SELECT o.id, x."discountId"
        FROM "Order" o
        CROSS JOIN LATERAL (
          SELECT od."discountId" FROM "OrderDiscount" od WHERE od."orderId" = o.id AND od."aplicacionId" IS NULL
            AND od."discountId" IS NOT NULL AND (od."reparto"->>'deValeV7') IS DISTINCT FROM 'true' OFFSET 0
        ) x
        WHERE o."customerId" = ${customerId} AND o."venueId" = ${venueId} AND o.status::text NOT IN ('CANCELLED', 'DELETED')
        UNION ALL
        ${usosSeparadosDeLaClienta(venueId, customerId, Prisma.sql`od."discountId" IS NOT NULL`)}
        UNION ALL
        SELECT o.id, split_part(ir.endpoint, '/', 4)
        FROM "IdempotencyRequest" ir
        JOIN "Order" o ON o.id = ir."idempotencyKey"
        WHERE ir."organizationId" = ${venueId} AND ir."actorStaffId" = ${ACTOR_DE_LA_CORTESIA}
          AND ir.endpoint LIKE 'POST /mobile/discounts/%/cortesia-de-mesa'
          AND o."customerId" = ${customerId} AND o."venueId" = ${venueId}
          AND (o.status::text NOT IN ('CANCELLED', 'DELETED') OR o."mergedIntoOrderId" IS NOT NULL)
      ) o
      GROUP BY o."discountId"
    ),
    candidatos AS (
      SELECT d.id, d.name, d.type::text AS type, d.value, d."createdAt", LEAST(cd."validUntil", d."validUntil") AS hasta
      FROM "CustomerDiscount" cd
      JOIN "Discount" d ON d.id = cd."discountId"
      WHERE cd."customerId" = ${customerId} AND cd.active AND d."venueId" = ${venueId} AND d.active
        AND ${vigenteAhora('cd', ahora)} AND ${vigenteAhora('d', ahora)}
        AND (d."maxTotalUses" IS NULL OR d."currentUses" < d."maxTotalUses")
        AND CASE
          WHEN cd."maxUses" IS NOT NULL THEN cd."usageCount" < cd."maxUses"
          WHEN d."maxUsesPerCustomer" IS NOT NULL THEN ${susUsos} < d."maxUsesPerCustomer"
          ELSE TRUE
        END
      UNION ALL
      SELECT d.id, d.name, d.type::text AS type, d.value, d."createdAt", d."validUntil" AS hasta
      FROM "Customer" c
      JOIN "Discount" d ON d."customerGroupId" = c."customerGroupId" AND d."venueId" = c."venueId"
      WHERE c.id = ${customerId} AND c."venueId" = ${venueId} AND d.active
        AND ${vigenteAhora('d', ahora)}
        AND (d."maxTotalUses" IS NULL OR d."currentUses" < d."maxTotalUses")
        AND CASE WHEN d."maxUsesPerCustomer" IS NOT NULL THEN ${susUsos} < d."maxUsesPerCustomer" ELSE TRUE END
    ),
    uno AS (
      SELECT DISTINCT ON (id) id, name, type, value, "createdAt", hasta
      FROM candidatos
      ORDER BY id, hasta DESC NULLS FIRST
    )`
}

export function sqlDeDescuentos(venueId: string, customerId: string, ahora: Date, d: Despues, tamano: number): Prisma.Sql {
  return Prisma.sql`${cteDeDescuentos(venueId, customerId, ahora)}
    SELECT t.id, t.name, t.type, t.value, t."createdAt", t.hasta
    FROM uno t
    WHERE TRUE ${despuesDe(d)}
    ORDER BY t."createdAt" DESC, t.id DESC
    LIMIT ${tamano + 1}`
}

export function sqlDeTotalDeDescuentos(venueId: string, customerId: string, ahora: Date): Prisma.Sql {
  return Prisma.sql`${cteDeDescuentos(venueId, customerId, ahora)} SELECT count(*)::int AS total FROM uno`
}

export interface MiDescuento {
  nombre: string
  tipo: string
  valor: number
  vigenteHasta: string | null
}

/** GET /venues/:venueSlug/customer/discounts?cursor=&limit= — y la primera página del portal (R4). */
export async function listarMisDescuentos(venueId: string, customerId: string, pedir: PedirPagina): Promise<PaginaDeMiCuenta<MiDescuento>> {
  const tamano = tamanoDePagina(pedir.limit)
  const d = leerCursor(pedir.cursor)
  const ahora = new Date()
  const [filas, [cuenta]] = await Promise.all([
    prisma.$queryRaw<Array<{ id: string; name: string; type: string; value: Prisma.Decimal; createdAt: Date; hasta: Date | null }>>(
      sqlDeDescuentos(venueId, customerId, ahora, d, tamano),
    ),
    prisma.$queryRaw<Array<{ total: number }>>(sqlDeTotalDeDescuentos(venueId, customerId, ahora)),
  ])
  const { pagina, nextCursor } = cortar(filas, tamano)
  return {
    items: pagina.map(f => ({
      nombre: f.name,
      tipo: f.type,
      valor: new Prisma.Decimal(f.value).toNumber(),
      vigenteHasta: f.hasta ? f.hasta.toISOString() : null,
    })),
    total: cuenta?.total ?? 0,
    nextCursor,
  }
}

// ---- S8 (P2-1): cambiar de número ----

const RETO_DE_CAMBIO = 'CUSTOMER_PHONE_CHANGE' as const

/**
 * Cambiar de número pide una sesión que ya probó un contacto, o el token de pedidos de hoy (firma el teléfono). El token de reservas de
 * hoy ya lo frena S6; una sesión sin contactos (contraseña) se frena aquí (R1): la contraseña prueba la ficha, no un contacto.
 */
function exigirContactoProbado(auth: CustomerAuthContext): void {
  if (!proboContacto(auth)) {
    throw new UnauthorizedError('Entra otra vez para cambiar tu número', 'CUSTOMER_REAUTH_REQUIRED')
  }
}

function telefonoNuevo(phone: string): string {
  const nuevo = normalizarTelefonoMx(phone)
  if (!nuevo) throw new BadRequestError('Teléfono inválido')
  return nuevo
}

const mismoNumero = () => new BadRequestError('Ese ya es tu número.', 'CUSTOMER_PHONE_SAME')

/** POST /venues/:venueSlug/customer/phone/request — el código va por WhatsApp al número NUEVO (reto propio, mismas reglas). */
export async function pedirCambioDeTelefono(venueId: string, auth: CustomerAuthContext, phone: string, ip?: string | null) {
  exigirContactoProbado(auth)
  const nuevo = telefonoNuevo(phone)
  const actual = await prisma.customer.findFirst({ where: { id: auth.customerId, venueId }, select: { phone: true } })
  if (phonesMatch(nuevo, actual?.phone)) throw mismoNumero()
  // D17: si WhatsApp no lo aceptó, 503 `OTP_SEND_FAILED` (nunca «te lo enviamos»).
  return requestOtp({ venueId, channel: 'whatsapp', destination: nuevo, ip }, RETO_DE_CAMBIO)
}

/**
 * Dentro de la Tx de `confirmarCambioDeTelefono`: con la ficha bajo candado, el número nuevo REEMPLAZA al viejo en `Customer.phone` y en
 * su `Consumer` (si tenía el viejo), sube `versionDeSesion` (S6 deja fuera toda sesión anterior, también las del mismo segundo) y deja
 * bitácora. Si el número es de otra ficha, 409 y no se mueve nada: el rollback devuelve el reto sin consumir.
 */
async function cambiarTelefonoEnTx(tx: TxConReintento, venueId: string, auth: CustomerAuthContext, nuevo: string, retoId: string) {
  await consumirReto(tx, retoId)
  await tx.$queryRaw`SELECT "id" FROM "Customer" WHERE "id" = ${auth.customerId} AND "venueId" = ${venueId} FOR NO KEY UPDATE`
  const ficha = await tx.customer.findUniqueOrThrow({ where: { id: auth.customerId } })
  // R3: lo que probó la sesión sigue en la ficha (el panel pudo cambiarlo entre el middleware y el candado).
  const sigue =
    (!auth.verifiedPhone || phonesMatch(auth.verifiedPhone, ficha.phone)) &&
    auth.contactos.every(c =>
      c.tipo === 'PHONE' ? phonesMatch(c.valor, ficha.phone) : c.valor.trim().toLowerCase() === ficha.email?.trim().toLowerCase(),
    )
  // codex-s8-r1 #1: otra petición con una sesión de la MISMA versión ya cambió el número (y la dejó fuera) mientras ésta esperaba el
  // candado; o el panel desactivó la ficha. Los dos tokens de hoy cuentan como versión 0 (S6).
  if (!sigue || (auth.v ?? 0) < ficha.versionDeSesion) throw new UnauthorizedError('Token inválido o expirado', 'CUSTOMER_TOKEN_INVALID')
  if (ficha.active === false) throw new UnauthorizedError('Esta cuenta está desactivada', 'CUSTOMER_INACTIVE')
  if (phonesMatch(nuevo, ficha.phone)) throw mismoNumero()

  // «Otra ficha» se busca ANTES de escribir (lo ya guardado, en cualquier formato, da el 409 con su aviso; codex-s8-r2 #2) y otra vez
  // DESPUÉS (codex-s8-r1 #4: lo que otro guardó en otro formato mientras tanto; el mismo formato choca en el índice único,
  // `repetirSiChoca` repite y la primera búsqueda ya lo ve). Queda abierto sólo lo que el panel escriba en otro formato y aún sin commit
  // (deuda anotada: el panel compara por texto exacto).
  const contacto: ContactoProbado = { tipo: 'PHONE', valor: nuevo, metodo: 'WHATSAPP', probadoEn: 0 }
  const deOtraFicha = () =>
    new ConflictError('Ese número ya está en otra ficha de este negocio.', 'TELEFONO_DE_OTRA_FICHA', { otraFicha: tapar(contacto) })
  if (await fichaConContacto(tx, venueId, contacto, ficha.id)) throw deOtraFicha()
  await olvidarLigasEnviadas(tx, { venueId, customerId: ficha.id })
  const cambiada = await tx.customer.update({
    where: { id: ficha.id },
    data: { phone: nuevo, versionDeSesion: { increment: 1 } },
  })
  if (await fichaConContacto(tx, venueId, contacto, ficha.id)) throw deOtraFicha()
  const consumer = ficha.consumerId ? await tx.consumer.findUnique({ where: { id: ficha.consumerId } }) : null
  if (consumer?.phone && ficha.phone && phonesMatch(consumer.phone, ficha.phone)) {
    // codex-s8-r1 #3: CAS sobre el teléfono leído: otra ficha (de otro negocio) que comparta el Consumer y lo cambie a la vez no se pisa.
    await tx.consumer.updateMany({ where: { id: consumer.id, phone: consumer.phone }, data: { phone: nuevo } })
  }
  await tx.activityLog.create({
    data: {
      action: 'CUSTOMER_PHONE_CHANGED_BY_CUSTOMER',
      entity: 'Customer',
      entityId: ficha.id,
      venueId,
      data: { de: ficha.phone, a: nuevo },
    },
  })
  return cambiada
}

/** POST /venues/:venueSlug/customer/phone/verify — confirma el código y responde la sesión nueva (versión nueva, sólo el número nuevo). */
export async function confirmarCambioDeTelefono(
  venueId: string,
  auth: CustomerAuthContext,
  phone: string,
  code: string,
): Promise<SesionEmitida> {
  exigirContactoProbado(auth)
  const nuevo = telefonoNuevo(phone)
  const reto = await apartarReto({ venueId, channel: 'whatsapp', destination: nuevo, code }, RETO_DE_CAMBIO)
  const ficha = await repetirSiChoca(() =>
    withDeadlockRetry(tx => cambiarTelefonoEnTx(tx, venueId, auth, nuevo, reto.id), { etiqueta: 'confirmarCambioDeTelefono' }),
  )
  // R5: los contactos de antes menos todo teléfono, más el nuevo, recién probado.
  const contactos: ContactoProbado[] = [
    ...auth.contactos.filter(c => c.tipo !== 'PHONE'),
    { tipo: 'PHONE', valor: nuevo, metodo: 'WHATSAPP', probadoEn: Math.floor(Date.now() / 1000) },
  ]
  return {
    token: generateCustomerSession({ sub: ficha.id, venueId, v: ficha.versionDeSesion, contactos }),
    customer: { id: ficha.id, firstName: ficha.firstName, lastName: ficha.lastName, email: ficha.email, phone: ficha.phone },
    contactos,
    otraFicha: null,
  }
}
