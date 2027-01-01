import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { es } from 'date-fns/locale'
import { formatInTimeZone } from 'date-fns-tz'
import { PaymentType, TransactionStatus } from '@prisma/client'
import prisma from '@/utils/prismaClient'
import { DEFAULT_TIMEZONE } from '@/utils/datetime'
import type { McpScope } from '../scope'
import { createGuard } from '../guard'
import { nombreVisible } from '../contactoOculto'
import { cayoEnOtro } from '../loQueSeVio'
import { text } from '../respond'
import { auditMcpWrite } from '../audit'
import { attachCustomerToOrder } from '@/services/mobile/order.mobile.service'
import { requireHistoricalCustomerAuthority } from '@/services/shared/customerAttributionPolicy'
import { previewSaleStamp, type SaleStampCard, type SaleStampPreview } from '@/services/shared/loyaltyOnLateCustomer'
import { fichaVigente } from '@/services/customer/fichaVigente'
import { enLista } from '@/services/credits/coberturaDelSaldo'
import { esVentaNuevaDeCambio } from '@/services/exchanges/exchangeMarks'
import { formatoPesos } from '@/services/giftCards/giftCardLimits'
import { YA_ES_VENTA } from '@/services/shared/cuentaDeEncargo'
import { esVentaYaCobrada } from '@/services/shared/ligaDeClienteEnVenta'
import { leLlegariaSuTarjeta } from '@/services/wallet/firstStampEmail.service'
import { getStampCardStatus } from '@/services/wallet/stampLedger.service'
import { cuantos } from '@/utils/cuantos'
import { loQueGanaHoy, loQueGano } from './payments'

/** Cuántas ventas candidatas se le muestran al operador cuando el número de orden se repite (se pide una más para saber si hay más). */
const CANDIDATAS_A_MOSTRAR = 5

const NO_ENCONTRE_LA_VENTA = 'No encontré esa venta en este negocio.'
const NO_EXISTE_EL_CLIENTE = 'Ese cliente no existe en este negocio. Búscalo primero con find_customer.'

/**
 * El servicio del POS (`attachCustomerToOrder`) lanza estos dos en inglés. Aquí sólo llegan por una carrera (la venta o el cliente
 * desaparecieron entre la vista previa y el `confirm`): el operador los lee con los mismos textos de la validación de arriba.
 */
const EN_ESPANOL = new Map<string, string>([
  ['Order not found', NO_ENCONTRE_LA_VENTA],
  ['Customer not found', NO_EXISTE_EL_CLIENTE],
])

/**
 * «¿suma sello?» en palabras del operador. Misma regla que el POS (`loyaltyOnLateCustomer.ts`).
 * Sin tarjeta de sellos activa la respuesta es «no» pase lo que pase con la venta: decir «todavía no» o «pasaron 24 h» sugeriría
 * que en otro caso sí sumaría.
 */
function sumaSello(v: SaleStampPreview | null): Respuesta {
  if (v && !v.stampsEnabled) return { respuesta: 'no', porque: 'el negocio no tiene activa la tarjeta de sellos' }
  return segunLaVenta(v)
}
type Respuesta = { respuesta: 'sí' | 'no' | 'todavía no'; porque: string }
function segunLaVenta(v: SaleStampPreview | null): Respuesta {
  if (!v) return { respuesta: 'no', porque: 'no pude leer la venta' }
  switch (v.decision) {
    case 'OPEN':
      return { respuesta: 'todavía no', porque: 'la venta sigue abierta: el sello se decide cuando se cobre completa' }
    case 'NOT_PAID':
      return { respuesta: 'no', porque: 'la venta no está pagada completa, o se reembolsó o canceló' }
    case 'STAMPED':
      return { respuesta: 'no', porque: 'esta venta ya le sumó su sello a este cliente' }
    case 'OTHER_CUSTOMER':
      return { respuesta: 'no', porque: 'esta venta ya tiene otro cliente principal o su sello es de otro' }
    case 'NO_ANCHOR':
      return { respuesta: 'no', porque: 'no se sabe a qué hora se cobró la venta' }
    case 'WINDOW_EXPIRED':
      return { respuesta: 'no', porque: 'pasaron más de 24 h desde el cobro' }
    case 'NOT_APPLICABLE':
      if (v.esVentaNuevaDeCambio) {
        return {
          respuesta: 'no',
          porque: 'es la venta nueva de un cambio: no es una visita nueva, así que no suma sello (lo cobrado de más sí da puntos)',
        }
      }
      if (v.esCargoPorCancelar) return { respuesta: 'no', porque: 'es lo que se cobró por cancelar un encargo, no una compra' }
      return { respuesta: 'no', porque: 'es una venta de tarjetas de regalo: comprarlas no suma sellos (usarlas para pagar sí)' }
    case 'ELIGIBLE':
      // Tarjeta de sellos, fase 1: la misma precedencia que el otorgamiento (no califica → tope del día).
      if (v.qualifies === false) return { respuesta: 'no', porque: 'esa venta no trae nada que dé sello' }
      if (v.dailyLimitReached) return { respuesta: 'no', porque: 'ya recibió su sello de hoy' }
      return { respuesta: 'sí', porque: 'está pagada, dentro de las 24 h y sin otro cliente' }
  }
}

/** Cuándo se acredita lo de una venta que todavía no se cobra, y lo que falta por acreditarse de una ya cobrada. */
const AL_COBRARSE = 'Su visita y lo que gane se acreditan cuando se cobre completa.'

/**
 * hz:39ee10e9:D9: a dónde llega su tarjeta con un sello más: con el último gana su premio. «Al menos»: una promoción puede dar más. Si es el
 * primero, también se le manda por correo (Codex dinero r3 #6: se dice en todo lo que da un sello).
 */
export async function conEseSello(venueId: string, customerId: string): Promise<string> {
  const { stampsEarned, stampsRequired, rewardLabel } = await getStampCardStatus(venueId, customerId)
  const van = stampsEarned + 1
  const llega =
    van >= stampsRequired
      ? `Con ese sello completa su tarjeta y gana «${rewardLabel}».`
      : `Con ese sello su tarjeta llega al menos a ${van} de ${stampsRequired}.`
  return (await leLlegariaSuTarjeta(venueId, customerId))
    ? `${llega} Es su primer sello: se le manda un correo con su tarjeta, y aquí no se confirma que le llegue.`
    : llega
}

/** Sus puntos y su sello con esa venta, con las reglas de hoy. «Como mínimo»: una promoción de lealtad puede dar más, y se decide al acreditar. */
async function puntosYSello(venueId: string, v: SaleStampPreview) {
  const { puntos } = await loQueGanaHoy(venueId, v.premio!)
  return [puntos > 0 && cuantos(puntos, 'punto', 'puntos'), sumaSello(v).respuesta === 'sí' && '1 sello'].filter(x => !!x) as string[]
}

/** hz:39ee10e9:D9: qué gana el cliente si hoy se le pone esa venta: su visita, sus puntos y su sello. */
async function loQueGanaria(venueId: string, customerId: string, v: SaleStampPreview | null, acompanan: number) {
  if (!v?.premio)
    return [v?.decision === 'OPEN' ? AL_COBRARSE : `No le cuenta como visita ni gana puntos ni sellos: ${segunLaVenta(v).porque}.`]
  const { premio } = v
  const { respuesta, porque } = sumaSello(v)
  const sello = respuesta === 'sí'
  const gana = await puntosYSello(venueId, v)
  return [
    premio.sinSello
      ? premio.base > 0 && `Se le suman ${formatoPesos(premio.base)} a sus compras, sin contarle otra visita.`
      : `Le cuenta como visita y como compra de ${formatoPesos(premio.total)}.`,
    gana.length > 0 && `Hoy gana, como mínimo, ${enLista(gana)}; con una promoción activa puede ganar más.`,
    sello && (await conEseSello(venueId, customerId)),
    !sello && v.stampsEnabled && `No gana sello: ${porque}.`,
    acompanan > 0 &&
      !premio.sinSello &&
      `También le cuenta como visita a ${cuantos(acompanan, 'persona más que ya estaba', 'personas más que ya estaban')} en la venta.`,
  ]
}

/**
 * La venta ya es suya: sólo lo que le FALTA por ella, porque eso se completa al confirmar (Codex existencias r2 B5). Lo que ya ganó no se
 * vuelve a calcular con las reglas de hoy: aunque hoy se den más puntos, se queda con los suyos (Codex dinero r3 #5). «Hoy»: al confirmar
 * se vuelve a ver si todavía le toca (Codex dinero r4 B3).
 */
async function loQueSeCompleta(venueId: string, orderId: string, customerId: string, v: SaleStampPreview) {
  const [visita, puntosSuyos, { puntos }] = await Promise.all([
    prisma.customerOrderMetric.findUnique({ where: { customerId_orderId: { customerId, orderId } }, select: { id: true } }),
    prisma.loyaltyTransaction.findFirst({ where: { customerId, orderId, type: 'EARN' }, select: { id: true } }),
    loQueGanaHoy(venueId, v.premio!),
  ])
  const sello = sumaSello(v).respuesta === 'sí'
  const gana = [!puntosSuyos && puntos > 0 && cuantos(puntos, 'punto', 'puntos'), sello && '1 sello'].filter(x => !!x) as string[]
  // Lo cobrado de más en un cambio suma a sus compras sin contarle otra visita.
  const { sinSello, base } = v.premio!
  const compra = sinSello ? base > 0 && `${formatoPesos(base)} en sus compras` : 'su visita'
  const falta = [...(!visita && compra ? [compra] : []), ...gana]
  if (!falta.length) return 'No encontré que le falte nada.'
  return enFrases([
    `Hoy le falta${gana.length ? ', como mínimo,' : ''} ${enLista(falta)}: al confirmar se le acredita lo que todavía le toque, sin repetir lo que ya ganó.`,
    sello && (await conEseSello(venueId, customerId)),
  ])
}

/** Lo que de verdad se le acreditó, leído de lo guardado. */
async function loQueSeAcredito(venueId: string, orderId: string, customerId: string, tarjeta?: SaleStampCard | null) {
  const [venta, visita, deCambio, gano] = await Promise.all([
    prisma.order.findFirstOrThrow({
      where: { id: orderId, venueId },
      select: { paymentStatus: true, loyaltyEligibleAt: true, loyaltyProcessedAt: true },
    }),
    prisma.customerOrderMetric.findUnique({ where: { customerId_orderId: { customerId, orderId } }, select: { id: true } }),
    esVentaNuevaDeCambio(prisma, orderId),
    loQueGano(prisma, venueId, orderId),
  ])
  if (!esVentaYaCobrada(venta)) return [AL_COBRARSE]
  const falta = venta.paymentStatus === 'PAID' && venta.loyaltyEligibleAt && !venta.loyaltyProcessedAt
  return [
    visita && !deCambio && 'Le contó como visita.',
    gano.length > 0 && `Ganó ${enLista(gano)}.`,
    tarjeta &&
      (tarjeta.completed
        ? `Completó su tarjeta: ganó «${tarjeta.rewardLabel}».`
        : `Su tarjeta va en ${tarjeta.stampsEarned} de ${tarjeta.stampsRequired}.`),
    falta
      ? visita || gano.length
        ? 'Lo demás que gane se acredita solo en unos minutos.'
        : `${deCambio ? 'Lo que gane se acredita solo' : 'Su visita y lo que gane se acreditan solos'} en unos minutos.`
      : !visita && !gano.length && 'No le contó como visita ni ganó puntos ni sellos.',
  ]
}

const enFrases = (partes: Array<string | false | null | undefined>) => partes.filter(Boolean).join(' ')

/**
 * Sello tardío por el MCP (spec 2026-10-14 §3.1): «agrégale Dany a la venta ORD-…». Sólo en el catálogo LIBRE (`/mcp`); no está en
 * `src/mcp/directory/catalog.ts`. Liga por el MISMO servicio que «Agregar cliente» del POS (`attachCustomerToOrder`), que reabre la
 * lealtad durable en su transacción y da el sello con el staff conectado como actor.
 */
export function registerLateStampTools(server: McpServer, scope: McpScope) {
  const guard = createGuard(scope)

  for (const historicalOnly of [false, true])
    server.tool(
      historicalOnly ? 'assign_customer_to_paid_sale' : 'attach_customer_to_sale',
      historicalOnly
        ? 'Assign a forgotten customer to an already paid sale with no customer. Manager or higher and orders:attach-customer are required. Identify the sale with exactly one of orderNumber or paymentId, and use customerId from find_customer. Without confirm:true this only previews the customer change and existing loyalty eligibility; confirm explicitly to assign. A customer already on the sale cannot be replaced. A repeated request for the same customer is safe.'
        : 'Link a forgotten customer to the cashier’s own receipt within 15 minutes, or with manager authority for an older sale. Requires payments:create. Identify the sale with exactly one of orderNumber or paymentId and use customerId from find_customer. Without confirm:true this only previews the change and existing stamp eligibility; confirm explicitly to link. Existing customer attribution cannot be replaced. Stamps and points retain the existing 24-hour rule. Ambiguous order numbers return candidates; never guess.',
      {
        venueId: z.string().describe('Venue where the sale was charged (must be in your scope)'),
        orderNumber: z.string().optional().describe('Order number as printed on the receipt, e.g. ORD-1790121567183'),
        paymentId: z.string().optional().describe('The payment id, when you have it instead of the order number'),
        customerId: z.string().describe('The customer to link (from find_customer)'),
        confirm: z.boolean().optional().describe('Must be true to actually link; without it you get a preview'),
      },
      async ({ venueId, orderNumber, paymentId, customerId, confirm }) => {
        guard.venueFilter(venueId) // throws ScopeError if the venue is out of scope
        guard.requirePermission(historicalOnly ? 'orders:attach-customer' : 'payments:create', venueId)
        const actor = guard.customerAttributionActor(venueId)
        if (historicalOnly) requireHistoricalCustomerAuthority(actor)

        const numero = orderNumber?.trim()
        const pago = paymentId?.trim()
        if (Boolean(numero) === Boolean(pago)) {
          return text({
            ok: false,
            needsInput: true,
            field: 'orderNumber',
            question: '¿Cuál es el número de orden del ticket (o el id del pago)? Indica sólo uno.',
          })
        }

        let venta: { id: string; orderNumber: string } | null = null
        if (pago) {
          const p = await prisma.payment.findFirst({
            where: { id: pago, venueId },
            select: { order: { select: { id: true, orderNumber: true, workOrderId: true, paymentStatus: true } } },
          })
          // El abono de un encargo a medias todavía no es de ninguna venta (YA_ES_VENTA, como abajo).
          venta = p?.order && (!p.order.workOrderId || p.order.paymentStatus === 'PAID') ? p.order : null
        } else {
          const ventas = await prisma.order.findMany({
            where: { venueId, orderNumber: { equals: numero!, mode: 'insensitive' }, AND: [YA_ES_VENTA] },
            select: {
              id: true,
              orderNumber: true,
              total: true,
              createdAt: true,
              paymentStatus: true,
              // El id del último COBRO completado: es lo que el operador le pasa de vuelta a esta tool (`paymentId`) para elegir una de
              // las ventas con el mismo número. 🔴 `type` es opcional: `not REFUND` solo dejaría fuera los NULL (mismo filtro que el
              // ancla del sello tardío en `loyaltyOnLateCustomer.ts`).
              payments: {
                where: { status: TransactionStatus.COMPLETED, OR: [{ type: null }, { type: { not: PaymentType.REFUND } }] },
                select: { id: true },
                orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
                take: 1,
              },
            },
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            take: CANDIDATAS_A_MOSTRAR + 1,
          })
          if (ventas.length > 1) {
            const hayMasCoincidencias = ventas.length > CANDIDATAS_A_MOSTRAR
            const venue = await prisma.venue.findUnique({ where: { id: venueId }, select: { timezone: true } })
            const timezone = venue?.timezone || DEFAULT_TIMEZONE
            return text({
              ok: false,
              ambiguous: true,
              error: `El número ${numero} coincide con varias ventas de este negocio: dime cuál y pásame el paymentId de la que sea.${
                hayMasCoincidencias ? ` Te muestro las ${CANDIDATAS_A_MOSTRAR} más recientes; hay más.` : ''
              }`,
              timezone,
              matches: ventas.slice(0, CANDIDATAS_A_MOSTRAR).map(v => ({
                orderNumber: v.orderNumber,
                // null = la cuenta no tiene ningún cobro completado (sigue abierta): no hay pago con qué elegirla.
                paymentId: v.payments[0]?.id ?? null,
                total: Number(v.total),
                createdAt: v.createdAt.toISOString(),
                createdAtLocal: formatInTimeZone(v.createdAt, timezone, 'yyyy-MM-dd HH:mm'),
                paymentStatus: v.paymentStatus,
              })),
              hayMasCoincidencias,
            })
          }
          venta = ventas[0] ?? null
        }
        if (!venta) return text({ ok: false, error: NO_ENCONTRE_LA_VENTA })

        // hz:95925cb6:D13: el id de una ficha que se juntó con otra lleva a la que quedó, en la vista previa y al confirmar
        // (ligar la vuelve a resolver bajo el candado de la venta).
        const vigente = await fichaVigente(venueId, customerId)
        const cliente = vigente
          ? await prisma.customer.findFirst({
              where: { id: vigente, venueId, active: true },
              select: { id: true, firstName: true, lastName: true, phone: true, email: true },
            })
          : null
        if (!cliente) return text({ ok: false, error: NO_EXISTE_EL_CLIENTE })
        const nombre = nombreVisible(
          guard,
          venueId,
          `${cliente.firstName ?? ''} ${cliente.lastName ?? ''}`.trim() || cliente.phone || '(sin nombre)',
        )
        const otro = cayoEnOtro([venta.id, cliente.id])
        if (otro) return otro

        if (!confirm) {
          const current = await prisma.order.findFirst({
            where: { id: venta.id, venueId },
            select: {
              ...{ customerId: true, customerName: true, customerPhone: true, customerEmail: true },
              ...{ total: true, createdAt: true, venue: { select: { timezone: true } } },
              orderCustomers: { where: { isPrimary: true }, select: { customerId: true }, take: 1 },
              _count: { select: { orderCustomers: { where: { isPrimary: false, customerId: { not: cliente.id } } } } },
            },
          })
          if (!current) return text({ ok: false, error: NO_ENCONTRE_LA_VENTA })
          const owners = [current.customerId, current.orderCustomers[0]?.customerId].filter(Boolean)
          if (owners.some(id => id !== cliente.id))
            return text({ ok: false, error: 'Esta venta ya tiene un cliente asignado y no se puede reemplazar.' })
          // Ya es suya: pedirlo otra vez termina lo que no se le acreditó (Codex existencias r1 H10).
          const yaEsSuya = owners.length > 0
          // 🔴 Vista previa obligatoria: liga un cliente a una venta cobrada y puede darle puntos y un sello (producto gratis).
          const vista = await previewSaleStamp({ venueId, orderId: venta.id, customerId: cliente.id })
          const { respuesta, porque } = sumaSello(vista)
          const entrada = { venueId, orderNumber, paymentId, customerId }
          const traia = nombreVisible(guard, venueId, current.customerName?.trim())
          const otrosDatos = [
            [current.customerPhone, cliente.phone],
            [current.customerEmail, cliente.email],
          ].some(([antes, ahora]) => antes && antes !== ahora)
          return text({
            ok: false,
            requiresConfirmation: true,
            preview: {
              venta: venta.orderNumber,
              cliente: nombre,
              cambioCliente: `${yaEsSuya ? nombre : 'Sin cliente'} → ${nombre}`,
              sumaSello: respuesta,
              motivo: porque,
              minutosDesdeElCobro: vista?.minutosDesdeElCobro ?? null,
            },
            message: enFrases([
              `La venta ${venta.orderNumber} de ${formatoPesos(current.total)}, del ${formatInTimeZone(current.createdAt, current.venue.timezone || DEFAULT_TIMEZONE, "d 'de' MMMM 'de' yyyy 'a las' HH:mm", { locale: es })}, ${yaEsSuya ? 'ya está' : 'queda'} a nombre de ${nombre}.`,
              traia && traia !== nombre && `Hoy dice «${traia}»: se cambia por su nombre, su teléfono y su correo.`,
              (!traia || traia === nombre) && otrosDatos && 'El teléfono y el correo que hoy trae se cambian por los suyos.',
              ...(yaEsSuya
                ? [
                    ...(await loQueSeAcredito(venueId, venta.id, cliente.id)),
                    vista?.premio
                      ? await loQueSeCompleta(venueId, venta.id, cliente.id, vista)
                      : vista?.decision !== 'OPEN' && `Ya no gana nada más con ella: ${segunLaVenta(vista).porque}.`,
                  ]
                : await loQueGanaria(venueId, cliente.id, vista, current._count.orderCustomers)),
            ]),
            confirmationArgs: { ...Object.fromEntries(Object.entries(entrada).filter(([, v]) => v !== undefined)), confirm: true },
          })
        }

        try {
          const resultado = await attachCustomerToOrder(venueId, venta.id, cliente.id, scope.staffId, {
            actor,
            historicalOnly,
            // Se autorizó viendo la venta sin cliente: a quien llegó entretanto no se le quita.
            sinReemplazar: true,
            ...(pago ? { paymentId: pago } : {}),
          })
          await auditMcpWrite(scope, {
            action: 'CUSTOMER_ATTACHED_TO_SALE',
            entity: 'Order',
            entityId: venta.id,
            venueId,
            data: {
              customerId: cliente.id,
              orderNumber: venta.orderNumber,
              stamped: resultado.loyalty?.stamped ?? false,
              reason: resultado.loyalty?.reason ?? null,
            },
          })
          // Ya quedó: si no se puede leer cuánto ganó, eso no lo vuelve un error.
          const acreditado = await loQueSeAcredito(
            venueId,
            venta.id,
            resultado.customerId ?? cliente.id,
            resultado.loyalty?.saleCard,
          ).catch(() => ['No se pudo comprobar qué ganó con ella: revísalo en su ficha.'])
          return text({
            ...{ ok: true, venta: venta.orderNumber, cliente: nombre, loyalty: resultado.loyalty },
            message: enFrases([`Listo: la venta ${venta.orderNumber} quedó a nombre de ${nombre}.`, ...acreditado]),
          })
        } catch (err) {
          const mensaje = (err as Error).message
          return text({ ok: false, error: EN_ESPANOL.get(mensaje) ?? mensaje })
        }
      },
    )
}
