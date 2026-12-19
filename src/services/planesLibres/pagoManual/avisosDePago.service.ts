/**
 * Planes libres C5: «Avisos de pago» del founder (SUPERADMIN). Lo que necesita para decidir; confirmar, «No llegó» y devolver son de C6.
 *
 * - `listarAvisos` y `detalleDelAviso`: la cotización que vio la dueña contra la de hoy, el desglose de un CAMBIO, «pagado hasta»
 *   (`finPagado`, fallo #4), los comprobantes del intento y de sus avisos ligados (liga firmada de 15 min), los abonos registrados en
 *   el aviso, la tarjeta viva (Stripe fuera de toda transacción; si no responde, `null`, fallo #2), la compra híbrida en curso y los
 *   pedidos de terminal SPEI del negocio (R25).
 * - `elegirOferta`: un aviso SIN_INSTRUCCION recibe la cotización de C3 que elige el founder (R9), con CAS de `revision`.
 * - `ligarAviso`: el aviso SIN_INSTRUCCION queda LIGADO a su intento (R16, R27), con CAS de las dos revisiones. Un solo nivel (r13 #4):
 *   lo que estaba ligado a él pasa al destino. Ni sus comprobantes ni sus abonos se mueven: se leen por el conjunto del aviso
 *   (`intentosDelAviso`), y cada abono conserva el aviso donde se registró (C2 sigue siendo su único escritor).
 * - `buscarIntento` (por folio, sin límite de fecha) y `buscarPedidosDeTerminal` (toda la plataforma, R33).
 *
 * Todo pide el estreno del registro (fallo #7: `REGISTRO_SIN_ESTRENO`).
 */
import { Prisma, type IntentoDePago, type PrismaClient } from '@prisma/client'
import { fromZonedTime } from 'date-fns-tz'
import logger from '@/config/logger'
import AppError, { BadRequestError, ConflictError, NotFoundError } from '@/errors/AppError'
import { writeLegacyActivityAuditTx } from '@/services/activityAudit.service'
import { ofertaVigente } from '@/services/billing/planOffer'
import { aV2, planDe, type EstadoDelPlan, type PlanDePagoDeLaVersion } from '@/services/billing/planOfferV2'
import { CASO, fechaCorta, llaveDeAbonoSinAplicar, pesos, registroEstrenado, TEXTO } from '@/services/depositos/depositos.service'
import { PRIVATE_PREFIX, signPrivateFileUrl } from '@/services/privateStorage.service'
import prisma from '@/utils/prismaClient'
import { planesLibresAbiertos } from '../pruebaLocal.service'
import { stripeCobraUnPlan } from '../sinPlanQueStripeCobre'
import { estadoDelPlan as estadoComun } from '../planQueManda'
import { PLANES_LIBRES_LISTOS } from '@/services/billing/planesLibresListos'
import { cotizar, finPagado, precio, type Cotizacion, type Opcion } from './cotizacion'
import { MENSAJE_CONFIRMAR_CON_TARJETA } from './intentos.service'

const DIA_MS = 86_400_000
const TOPE = 50
const CONFIRMACIONES_RECIENTES = 5
const MINUTOS_DE_LA_LIGA = 15
const DIAS_PARA_LIGAR = 120
const DIAS_DE_PEDIDOS = 365
const LIGADOS_POR_INTENTO = 50

export const ESTADOS_DEL_INTENTO = ['INSTRUIDO', 'AVISADO', 'CONFIRMADO', 'NO_LLEGO', 'EN_DEVOLUCION', 'DEVUELTO', 'LIGADO'] as const

export const TEXTO_DE_AVISOS = {
  SIN_STRIPE: 'No pudimos revisar Stripe',
  COMPRA_EN_CURSO: 'Espera el resultado del cobro con tarjeta',
  /** El de R1 para una revisión que cambió; C6 usa el mismo. */
  AVISO_CAMBIO: 'Llegó un comprobante nuevo: revísalo',
  NO_ENCONTRADO: 'No encontramos ese aviso de pago.',
  NO_ELEGIBLE: 'Sólo se elige qué aplicar en un aviso sin instrucción que sigue pendiente.',
  /** Ola r12 (E): lo lee el operador del SUPERADMIN, no la dueña (el de ella dice «Escríbenos»). */
  PLAN_NUEVO_APAGADO: 'Los planes nuevos todavía no están prendidos: este aviso sólo puede renovar un plan nuevo que el negocio ya tenga.',
  NO_LIGABLE: 'Sólo se liga un aviso sin instrucción que sigue pendiente.',
  DESTINO_NO_LIGABLE: 'Ese intento ya se resolvió: no se le puede ligar un aviso.',
  DEMASIADOS_LIGADOS: 'Este intento tiene más de 50 avisos ligados. Revísalo con el equipo de Avoqado.',
  OTRO_NEGOCIO: 'Ese intento es de otro negocio: sólo se liga entre intentos del mismo negocio.',
  A_SI_MISMO: 'Un aviso no se liga a sí mismo.',
  FOLIO_NO_ENCONTRADO: 'No encontramos ese folio en este negocio.',
  CURSOR_INVALIDO: 'La página pedida no es válida: vuelve a la primera.',
  ESTADO_INVALIDO: 'Ese estado no existe.',
  FECHA_INVALIDA: 'La fecha debe ser un día real (AAAA-MM-DD).',
} as const

async function exigirEstreno(): Promise<void> {
  if (!(await registroEstrenado())) throw new ConflictError(TEXTO.SIN_ESTRENO, 'REGISTRO_SIN_ESTRENO')
}

const cotizacionDe = (i: { cotizacion: Prisma.JsonValue | null }) => (i.cotizacion ?? null) as unknown as Cotizacion | null
const avisoCambio = () => new ConflictError(TEXTO_DE_AVISOS.AVISO_CAMBIO, 'AVISO_CAMBIO')
const dia = (d: Date) => d.toISOString().slice(0, 10)

/** La liga de un comprobante: una ruta `private/` se firma por 15 min; una URL pública (la de `uploadSpeiProof`) sale tal cual (r6 #11). */
export async function ligaDelComprobante(rutaOUrl: string | null): Promise<string | null> {
  if (!rutaOUrl) return null
  return rutaOUrl.startsWith(`${PRIVATE_PREFIX}/`) ? signPrivateFileUrl(rutaOUrl, MINUTOS_DE_LA_LIGA) : rutaOUrl
}

// ─── El conjunto de un aviso ──────────────────────────────────────────────────────────────────────────────────────────────

/** Lo LIGADO a cualquiera de `ids`. Un solo nivel (r13 #4): la única definición del conjunto de un aviso. */
const ligadosA = (ids: string[]): Prisma.IntentoDePagoWhereInput => ({ ligadoAId: { in: ids }, estado: 'LIGADO' })

/**
 * Los ids del conjunto de un aviso: él primero y luego los avisos LIGADOS a él. Como nadie queda ligado a un LIGADO (r13 #4), es una
 * sola lectura. Al ligar no se mueve nada: los comprobantes y los abonos de un aviso se leen por este conjunto, en el detalle y la
 * lista de C5 y en «No llegó», «Confirmar» y «Devolver» de C6. Cada abono conserva el aviso donde se registró.
 * Con más de 50 ligados truena en vez de devolver un conjunto a medias: C6 mueve dinero con él.
 */
export async function intentosDelAviso(db: Prisma.TransactionClient | PrismaClient, intentoId: string): Promise<string[]> {
  const ligados = await db.intentoDePago.findMany({
    where: ligadosA([intentoId]),
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    take: LIGADOS_POR_INTENTO + 1,
    select: { id: true },
  })
  if (ligados.length > LIGADOS_POR_INTENTO) throw new ConflictError(TEXTO_DE_AVISOS.DEMASIADOS_LIGADOS, 'DEMASIADOS_AVISOS_LIGADOS')
  return [intentoId, ...ligados.map(l => l.id)]
}

// El conteo exacto y sólo el último comprobante de cada intento: Prisma los trae en lotes, sin N+1.
const SUS_COMPROBANTES = {
  _count: { select: { comprobantes: true } },
  comprobantes: {
    orderBy: [{ createdAt: 'desc' as const }, { id: 'desc' as const }],
    take: 1,
    select: { montoCents: true, createdAt: true },
  },
} satisfies Prisma.IntentoDePagoSelect

// ─── La lista ─────────────────────────────────────────────────────────────────────────────────────────────────────────────

export interface AvisoParaElFounder {
  id: string
  folio: string
  venueId: string
  venueName: string
  motivo: string
  estado: string
  planName: string | null
  importeCents: number | null
  revision: number
  comprobantes: number
  ultimoComprobante: { montoCents: number; createdAt: Date } | null
  createdAt: Date
  updatedAt: Date
}

const cursorDe = (f: { updatedAt: Date; id: string }) =>
  Buffer.from(JSON.stringify({ u: f.updatedAt.toISOString(), i: f.id })).toString('base64url')

function leerCursor(cursor: string): { u: Date; i: string } {
  try {
    const { u, i } = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
    const fecha = new Date(u)
    if (typeof u === 'string' && typeof i === 'string' && !Number.isNaN(fecha.getTime())) return { u: fecha, i }
  } catch {
    // cae al 400 de abajo
  }
  throw new BadRequestError(TEXTO_DE_AVISOS.CURSOR_INVALIDO, 'CURSOR_INVALIDO')
}

/** Por default los AVISADO (lo que espera al founder). Tope de 50 por página, `updatedAt desc, id desc`, con su total y su cursor. */
export async function listarAvisos(
  o: { estado?: string; cursor?: string; limite?: number } = {},
): Promise<{ items: AvisoParaElFounder[]; total: number; siguiente: string | null }> {
  await exigirEstreno()
  const estado = o.estado ?? 'AVISADO'
  if (!(ESTADOS_DEL_INTENTO as readonly string[]).includes(estado))
    throw new BadRequestError(TEXTO_DE_AVISOS.ESTADO_INVALIDO, 'ESTADO_INVALIDO')
  const limite = Number.isFinite(o.limite) ? Math.min(Math.max(1, Math.trunc(o.limite!)), TOPE) : TOPE
  const desde = o.cursor ? leerCursor(o.cursor) : null
  const where: Prisma.IntentoDePagoWhereInput = { estado }
  const [filas, total] = await Promise.all([
    prisma.intentoDePago.findMany({
      where: desde ? { ...where, OR: [{ updatedAt: { lt: desde.u } }, { updatedAt: desde.u, id: { lt: desde.i } }] } : where,
      orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
      take: limite + 1,
      select: {
        id: true,
        folio: true,
        venueId: true,
        motivo: true,
        estado: true,
        cotizacion: true,
        importeCents: true,
        revision: true,
        createdAt: true,
        updatedAt: true,
        venue: { select: { name: true } },
        ...SUS_COMPROBANTES,
      },
    }),
    prisma.intentoDePago.count({ where }),
  ])
  const pagina = filas.slice(0, limite)
  // Los comprobantes de cada uno cuentan los de su conjunto, como el detalle (`intentosDelAviso`). Una sola lectura para la página.
  const ligados = pagina.length
    ? await prisma.intentoDePago.findMany({
        where: ligadosA(pagina.map(f => f.id)),
        orderBy: [{ id: 'asc' }],
        take: TOPE * LIGADOS_POR_INTENTO,
        select: { ligadoAId: true, ...SUS_COMPROBANTES },
      })
    : []
  const delConjunto = (f: (typeof pagina)[number]) => [f, ...ligados.filter(l => l.ligadoAId === f.id)]
  return {
    total,
    siguiente: filas.length > limite ? cursorDe(pagina[pagina.length - 1]) : null,
    items: pagina.map(f => ({
      id: f.id,
      folio: f.folio,
      venueId: f.venueId,
      venueName: f.venue.name,
      motivo: f.motivo,
      estado: f.estado,
      planName: cotizacionDe(f)?.planName ?? null,
      importeCents: f.importeCents,
      revision: f.revision,
      comprobantes: delConjunto(f).reduce((n, x) => n + x._count.comprobantes, 0),
      ultimoComprobante:
        delConjunto(f)
          .flatMap(x => x.comprobantes)
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0] ?? null,
      createdAt: f.createdAt,
      updatedAt: f.updatedAt,
    })),
  }
}

// ─── El detalle ───────────────────────────────────────────────────────────────────────────────────────────────────────────

const RESUMEN = {
  id: true,
  folio: true,
  motivo: true,
  estado: true,
  cotizacion: true,
  importeCents: true,
  revision: true,
  createdAt: true,
} satisfies Prisma.IntentoDePagoSelect

type Resumen = Prisma.IntentoDePagoGetPayload<{ select: typeof RESUMEN }>
const resumen = (i: Resumen) => ({
  id: i.id,
  folio: i.folio,
  motivo: i.motivo,
  estado: i.estado,
  planName: cotizacionDe(i)?.planName ?? null,
  importeCents: i.importeCents,
  revision: i.revision,
  createdAt: i.createdAt,
})

const PEDIDO = {
  id: true,
  orderNumber: true,
  venueId: true,
  totalCents: true,
  paymentStatus: true,
  createdAt: true,
  speiApprovedAt: true,
  speiProofUrl: true,
  venue: { select: { name: true, organization: { select: { name: true } } } },
  depositosQueLoPagan: {
    select: { id: true, bancoEmisor: true, fechaOperacion: true, clave: true, montoCents: true },
    orderBy: [{ createdAt: 'asc' as const }, { id: 'asc' as const }],
    take: 5,
  },
} satisfies Prisma.TerminalOrderSelect

async function pedidoParaElFounder(p: Prisma.TerminalOrderGetPayload<{ select: typeof PEDIDO }>) {
  return {
    id: p.id,
    orderNumber: p.orderNumber,
    venueId: p.venueId,
    venueName: p.venue.name,
    organizationName: p.venue.organization.name,
    totalCents: p.totalCents,
    paymentStatus: p.paymentStatus,
    createdAt: p.createdAt,
    pagadoEn: p.speiApprovedAt,
    depositos: p.depositosQueLoPagan.map(d => ({
      id: d.id,
      bancoEmisor: d.bancoEmisor,
      fechaOperacion: dia(d.fechaOperacion),
      clave: d.clave,
      montoCents: d.montoCents,
    })),
    comprobante: await ligaDelComprobante(p.speiProofUrl),
  }
}

/**
 * «precio que vio: $499 · hoy: $549 · plan retirado» (R1). Hoy = lo que C3 cotizaría ahora con lo mismo; si ya no se puede (plan fuera
 * de venta, sin derecho de titular), el precio de lista de la vigente para su opción, si lo trae, y el porqué.
 */
async function comparacionConHoy(venueId: string, c: Cotizacion, ahora: Date) {
  const vigente = await ofertaVigente(prisma)
  const plan = planDe(aV2(vigente.definition), c.planId)
  let hoyCents: number | null = null
  let motivo: string | null = null
  try {
    const hoy = await cotizar(prisma, venueId, { motivo: c.motivo, planId: c.planId, ...(c.opcion ? { opcion: c.opcion } : {}) }, ahora)
    hoyCents = hoy.importeCents
  } catch (e) {
    if (!(e instanceof AppError) || e.statusCode >= 500) throw e
    motivo = e.message
    if (c.opcion && plan?.monthly && plan.annual) hoyCents = precio(plan as PlanDePagoDeLaVersion, c.opcion)
  }
  const estadoDelPlan: EstadoDelPlan | null = plan?.estado ?? null
  const nota = !plan
    ? ' · plan que ya no existe'
    : plan.estado === 'RETIRADO'
      ? ' · plan retirado'
      : plan.estado === 'OCULTO'
        ? ' · plan oculto'
        : ''
  return {
    vioCents: c.importeCents,
    hoyCents,
    estadoDelPlan,
    motivo,
    texto: `precio que vio: ${pesos(c.importeCents)} · hoy: ${hoyCents === null ? 'sin cotización' : pesos(hoyCents)}${nota}`,
  }
}

/**
 * E9: con tarjeta guardada para cuando termine el plan (un apunte pendiente o cobrándose, menor #9), la línea con su fecha, calculada al
 * mostrarla: el día en que E12 la cobra (`loQueVence(...).fin` del estado común; menor #4).
 */
async function tarjetaGuardada(venueId: string, ahora: Date, tz: string | null): Promise<string | null> {
  // Ola r5 (E, coherencia r3 #5): sólo el apunte que el estado común tiene como SU obligación (el mismo de «Tu plan»); uno que la
  // cobertura ya descartó (la termina otro plan pagado) no se anuncia. Sólo se muestra: se lee degradando.
  const { obligacion } = await estadoComun(venueId, ahora, prisma, { degradar: true })
  if (obligacion?.tipo !== 'APUNTE') return null
  if (obligacion.estado === 'COBRANDO') return 'Tiene tarjeta guardada: se está cobrando'
  if (obligacion.estado !== 'AL_DIA') return null
  return obligacion.seCobraEl ? `Tiene tarjeta guardada: se cobrará el ${fechaCorta(obligacion.seCobraEl, tz)}` : 'Tiene tarjeta guardada'
}

export type DetalleDelAviso = Awaited<ReturnType<typeof detalleDelAviso>>

export async function detalleDelAviso(intentoId: string) {
  await exigirEstreno()
  const ahora = new Date()
  const intento = await prisma.intentoDePago.findUnique({
    where: { id: intentoId },
    select: { ...RESUMEN, venueId: true, ligadoAId: true, updatedAt: true, venue: { select: { name: true, timezone: true } } },
  })
  if (!intento) throw new NotFoundError(TEXTO_DE_AVISOS.NO_ENCONTRADO, 'AVISO_NO_ENCONTRADO')
  const { venueId } = intento
  const tz = intento.venue.timezone
  const c = cotizacionDe(intento)
  const sinInstruccionPendiente = intento.motivo === 'SIN_INSTRUCCION' && intento.estado === 'AVISADO'

  const delAviso = await intentosDelAviso(prisma, intento.id)
  const haceUnAnio = new Date(ahora.getTime() - DIAS_DE_PEDIDOS * DIA_MS)
  const deLosPedidos: Prisma.TerminalOrderWhereInput = {
    venueId,
    paymentMethod: 'SPEI',
    paymentStatus: { in: ['PAID', 'REFUNDED'] },
    createdAt: { gte: haceUnAnio },
  }
  const paraLigarWhere: Prisma.IntentoDePagoWhereInput = {
    venueId,
    id: { not: intento.id },
    estado: { in: ['INSTRUIDO', 'AVISADO'] },
    createdAt: { gte: new Date(ahora.getTime() - DIAS_PARA_LIGAR * DIA_MS) },
  }

  const deLosComprobantes: Prisma.ComprobanteDePagoWhereInput = { intentoId: { in: delAviso } }
  const deLosAbonos: Prisma.DepositoRecibidoWhereInput = { registradoEnIntentoId: { in: delAviso } }
  const [
    comprobantes,
    totalDeComprobantes,
    abonos,
    totalDeAbonos,
    confirmaciones,
    fin,
    compra,
    pedidos,
    totalDePedidos,
    pagaConTarjeta,
    comparacion,
    paraLigar,
    tarjeta,
  ] = await Promise.all([
    prisma.comprobanteDePago.findMany({
      where: deLosComprobantes,
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: TOPE,
      select: {
        id: true,
        intentoId: true,
        archivoPath: true,
        mimeType: true,
        montoCents: true,
        banco: true,
        cuentaOrigen: true,
        fechaOperacion: true,
        createdAt: true,
        intento: { select: { folio: true } },
      },
    }),
    prisma.comprobanteDePago.count({ where: deLosComprobantes }),
    prisma.depositoRecibido.findMany({
      where: deLosAbonos,
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: TOPE,
      select: {
        id: true,
        bancoEmisor: true,
        fechaOperacion: true,
        clave: true,
        montoCents: true,
        destino: true,
        aplicadoCents: true,
        devueltoCents: true,
        explicadoCents: true,
        registradoEnIntentoId: true,
        createdAt: true,
      },
    }),
    prisma.depositoRecibido.count({ where: deLosAbonos }),
    prisma.intentoDePago.findMany({
      where: { venueId, estado: 'CONFIRMADO' },
      orderBy: [{ cerradoEn: { sort: 'desc', nulls: 'last' } }, { createdAt: 'desc' }, { id: 'desc' }],
      take: CONFIRMACIONES_RECIENTES,
      select: { id: true, folio: true, motivo: true, cotizacion: true, importeCents: true, cerradoEn: true },
    }),
    finPagado(prisma, venueId),
    // El mismo filtro que `barreraDeCobrosEnCurso` (`autorizarObligacionNueva.ts`): una compra híbrida sin desenlace (R3).
    prisma.hybridPurchase.findFirst({
      where: { venueId, status: { notIn: ['QUOTED', 'COMPLETED', 'EXPIRED', 'CANCELLED'] } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: { id: true },
    }),
    prisma.terminalOrder.findMany({ where: deLosPedidos, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: TOPE, select: PEDIDO }),
    prisma.terminalOrder.count({ where: deLosPedidos }),
    stripeCobraUnPlan(venueId).catch((e: unknown) => {
      logger.warn('planes libres: «Avisos de pago» no pudo leer si paga con tarjeta', {
        venueId,
        intentoId,
        error: e instanceof Error ? e.message : String(e),
      })
      return null
    }),
    c ? comparacionConHoy(venueId, c, ahora) : Promise.resolve(null),
    sinInstruccionPendiente
      ? Promise.all([
          prisma.intentoDePago.findMany({
            where: paraLigarWhere,
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            take: TOPE,
            select: RESUMEN,
          }),
          prisma.intentoDePago.count({ where: paraLigarWhere }),
        ]).then(([items, total]) => ({ items: items.map(resumen), total }))
      : Promise.resolve(null),
    // Codex b1e r1 #5: apagado, el detalle es el de antes (ni la línea ni su lectura).
    PLANES_LIBRES_LISTOS ? tarjetaGuardada(venueId, ahora, tz) : Promise.resolve(null),
  ])

  // El caso de dinero de cada abono sin aplicar: su llave, o la que abrió `corregirAbono` (`<llave>:<instante>`); el abierto primero.
  const sinAplicar = abonos.filter(a => a.destino === 'SIN_APLICAR')
  const casos = sinAplicar.length
    ? await prisma.moneyAnomaly.findMany({
        where: {
          category: CASO.SIN_APLICAR,
          OR: sinAplicar.flatMap(a => [
            { stripeEventId: llaveDeAbonoSinAplicar(a.id) },
            { stripeEventId: { startsWith: `${llaveDeAbonoSinAplicar(a.id)}:` } },
          ]),
        },
        orderBy: [{ detectedAt: 'desc' }, { id: 'desc' }],
        take: TOPE,
        select: { id: true, stripeEventId: true, resolvedAt: true, dueAt: true },
      })
    : []
  const casoDe = (depositoId: string) => {
    const llave = llaveDeAbonoSinAplicar(depositoId)
    const suyos = casos.filter(k => k.stripeEventId === llave || k.stripeEventId?.startsWith(`${llave}:`))
    const elegido = suyos.find(k => !k.resolvedAt) ?? suyos[0]
    return elegido ? { id: elegido.id, abierto: !elegido.resolvedAt, dueAt: elegido.dueAt } : null
  }

  return {
    intento: {
      ...resumen(intento),
      venueId,
      venueName: intento.venue.name,
      ligadoAId: intento.ligadoAId,
      updatedAt: intento.updatedAt,
      cotizacion: c,
    },
    importeARecibirCents: intento.importeCents,
    comparacion,
    // §3.3: los días que quedan y la diferencia que se sugiere (la cotizada; el founder confirma tal cual).
    cambio: c?.cambio
      ? {
          dias: c.cambio.dias,
          destinoCents: c.cambio.destinoCents,
          creditoCents: c.cambio.creditoCents,
          diferenciaCents: c.importeCents,
          texto: `Quedan ${c.cambio.dias} días · ${c.planName} por esos días: ${pesos(c.cambio.destinoCents)} · crédito: ${pesos(c.cambio.creditoCents)} · diferencia: ${pesos(c.importeCents)}`,
        }
      : null,
    pagadoHasta: fin ? fechaCorta(fin, tz) : null,
    confirmacionesRecientes: confirmaciones.map(k => ({
      id: k.id,
      folio: k.folio,
      motivo: k.motivo,
      planName: cotizacionDe(k)?.planName ?? null,
      importeCents: k.importeCents,
      cerradoEn: k.cerradoEn,
    })),
    comprobantes: await Promise.all(
      comprobantes.map(async k => ({
        id: k.id,
        intentoId: k.intentoId,
        folio: k.intento.folio,
        montoCents: k.montoCents,
        banco: k.banco,
        cuentaOrigen: k.cuentaOrigen,
        fechaOperacion: dia(k.fechaOperacion),
        mimeType: k.mimeType,
        createdAt: k.createdAt,
        url: await ligaDelComprobante(k.archivoPath),
      })),
    ),
    totalDeComprobantes,
    totalDeAbonos,
    abonos: abonos.map(a => ({
      id: a.id,
      llave: { bancoEmisor: a.bancoEmisor, fechaOperacion: dia(a.fechaOperacion), clave: a.clave },
      montoCents: a.montoCents,
      destino: a.destino,
      aplicadoCents: a.aplicadoCents,
      pendienteCents: a.montoCents - a.aplicadoCents - a.devueltoCents - a.explicadoCents,
      devueltoCents: a.devueltoCents,
      registradoEnIntentoId: a.registradoEnIntentoId,
      texto: a.destino === 'SIN_APLICAR' ? `Registrado el ${fechaCorta(a.createdAt, tz)}, sin aplicar` : null,
      caso: a.destino === 'SIN_APLICAR' ? casoDe(a.id) : null,
    })),
    pagaConTarjeta,
    textoDeTarjeta: pagaConTarjeta === null ? TEXTO_DE_AVISOS.SIN_STRIPE : pagaConTarjeta ? MENSAJE_CONFIRMAR_CON_TARJETA : null,
    ...(PLANES_LIBRES_LISTOS ? { tarjetaGuardada: tarjeta } : {}),
    compraEnCurso: compra ? { purchaseId: compra.id, texto: TEXTO_DE_AVISOS.COMPRA_EN_CURSO } : null,
    pedidosDeTerminal: { items: await Promise.all(pedidos.map(pedidoParaElFounder)), total: totalDePedidos },
    paraLigar,
  }
}

// ─── Elegir qué aplicar a un aviso sin instrucción ────────────────────────────────────────────────────────────────────────

export async function elegirOferta(
  intentoId: string,
  staffId: string,
  e: { revision: number; motivo: 'NUEVO' | 'RENOVAR'; planId: string; opcion: Opcion },
): Promise<IntentoDePago> {
  await exigirEstreno()
  const intento = await prisma.intentoDePago.findUnique({
    where: { id: intentoId },
    select: { id: true, venueId: true, motivo: true, estado: true },
  })
  if (!intento) throw new NotFoundError(TEXTO_DE_AVISOS.NO_ENCONTRADO, 'AVISO_NO_ENCONTRADO')
  if (intento.motivo !== 'SIN_INSTRUCCION' || intento.estado !== 'AVISADO')
    throw new ConflictError(TEXTO_DE_AVISOS.NO_ELEGIBLE, 'AVISO_NO_ELEGIBLE')
  // Ola r11 (A): un plan NUEVO pide lo mismo que «Pagar por transferencia» (`instruirTransferencia`): apagado no nace un contrato v2.
  // Renovar sigue: lo pide la titular de un contrato v2 que ya existe (`cotizar`, SIN_DERECHO_DE_TITULAR si no).
  if (e.motivo === 'NUEVO' && !planesLibresAbiertos(await ofertaVigente()))
    throw new ConflictError(TEXTO_DE_AVISOS.PLAN_NUEVO_APAGADO, 'PLANES_LIBRES_APAGADO')
  // Fuera de la transacción: sólo lee la base. Lo que cotiza se congela con el CAS de abajo.
  const cotizacion = await cotizar(prisma, intento.venueId, { motivo: e.motivo, planId: e.planId, opcion: e.opcion }, new Date())
  return prisma.$transaction(async tx => {
    const { count } = await tx.intentoDePago.updateMany({
      where: { id: intentoId, revision: e.revision, motivo: 'SIN_INSTRUCCION', estado: 'AVISADO' },
      data: {
        cotizacion: cotizacion as unknown as Prisma.InputJsonValue,
        importeCents: cotizacion.importeCents,
        revision: { increment: 1 },
      },
    })
    if (count === 0) throw avisoCambio()
    await writeLegacyActivityAuditTx(tx, {
      staffId,
      venueId: intento.venueId,
      action: 'PLAN_AVISO_OFERTA_ELEGIDA',
      entity: 'IntentoDePago',
      entityId: intentoId,
      data: {
        planId: cotizacion.planId,
        motivo: cotizacion.motivo,
        opcion: cotizacion.opcion,
        importeCents: cotizacion.importeCents,
        ofertaNumero: cotizacion.ofertaNumero,
      },
    })
    return tx.intentoDePago.findUniqueOrThrow({ where: { id: intentoId } })
  })
}

// ─── Ligar un aviso a su intento ──────────────────────────────────────────────────────────────────────────────────────────

export async function ligarAviso(
  avisoSinInstruccionId: string,
  intentoId: string,
  staffId: string,
  revisiones: { aviso: number; intento: number },
): Promise<IntentoDePago> {
  await exigirEstreno()
  if (avisoSinInstruccionId === intentoId) throw new BadRequestError(TEXTO_DE_AVISOS.A_SI_MISMO, 'LIGAR_A_SI_MISMO')
  return prisma.$transaction(async tx => {
    const select = { id: true, venueId: true, folio: true, motivo: true, estado: true } as const
    const [aviso, destino] = await Promise.all([
      tx.intentoDePago.findUnique({ where: { id: avisoSinInstruccionId }, select }),
      tx.intentoDePago.findUnique({ where: { id: intentoId }, select }),
    ])
    if (!aviso || !destino) throw new NotFoundError(TEXTO_DE_AVISOS.NO_ENCONTRADO, 'AVISO_NO_ENCONTRADO')
    if (aviso.venueId !== destino.venueId) throw new ConflictError(TEXTO_DE_AVISOS.OTRO_NEGOCIO, 'INTENTO_DE_OTRO_NEGOCIO')
    if (aviso.motivo !== 'SIN_INSTRUCCION' || aviso.estado !== 'AVISADO')
      throw new ConflictError(TEXTO_DE_AVISOS.NO_LIGABLE, 'AVISO_NO_LIGABLE')
    if (destino.estado !== 'INSTRUIDO' && destino.estado !== 'AVISADO')
      throw new ConflictError(TEXTO_DE_AVISOS.DESTINO_NO_LIGABLE, 'DESTINO_NO_LIGABLE')

    const ligado = await tx.intentoDePago.updateMany({
      where: { id: aviso.id, revision: revisiones.aviso, motivo: 'SIN_INSTRUCCION', estado: 'AVISADO' },
      data: { estado: 'LIGADO', ligadoAId: destino.id, revision: { increment: 1 }, cerradoPorId: staffId, cerradoEn: new Date() },
    })
    if (ligado.count === 0) throw avisoCambio()
    const avisado = await tx.intentoDePago.updateMany({
      where: { id: destino.id, revision: revisiones.intento, estado: { in: ['INSTRUIDO', 'AVISADO'] } },
      data: { estado: 'AVISADO', revision: { increment: 1 } },
    })
    if (avisado.count === 0) throw avisoCambio()
    // Un solo nivel (r13 #4): lo que estaba ligado al aviso apunta ahora al destino.
    const deAntes = await tx.intentoDePago.updateMany({
      where: { ligadoAId: aviso.id, estado: 'LIGADO' },
      data: { ligadoAId: destino.id, revision: { increment: 1 } },
    })
    // Ni comprobantes ni abonos se mueven: el destino los lee por su conjunto (`intentosDelAviso`). Cada abono conserva el aviso
    // donde se registró (C2 es su único escritor) y su caso de dinero sigue igual (r9 #3).
    await writeLegacyActivityAuditTx(tx, {
      staffId,
      venueId: aviso.venueId,
      action: 'PLAN_AVISO_LIGADO',
      entity: 'IntentoDePago',
      entityId: aviso.id,
      data: {
        ligadoAId: destino.id,
        folio: aviso.folio,
        folioDestino: destino.folio,
        ligadosDeAntes: deAntes.count,
      },
    })
    return tx.intentoDePago.findUniqueOrThrow({ where: { id: destino.id } })
  })
}

// ─── Búsquedas ────────────────────────────────────────────────────────────────────────────────────────────────────────────

/** Cualquier intento del negocio por su folio, sin límite de fecha (R27). */
export async function buscarIntento(venueId: string, folio: string) {
  await exigirEstreno()
  const intento = await prisma.intentoDePago.findFirst({ where: { venueId, folio: folio.trim().toUpperCase() }, select: RESUMEN })
  if (!intento) throw new NotFoundError(TEXTO_DE_AVISOS.FOLIO_NO_ENCONTRADO, 'FOLIO_NO_ENCONTRADO')
  return resumen(intento)
}

/**
 * Pedidos de terminal SPEI de toda la plataforma (r7 #3) del mismo monto, del más cercano a `fecha` al más lejano, sin límite de fecha,
 * tope de 50 y su total (R33, fallo #11). Los 50 más cercanos salen de los 50 más cercanos de cada lado de la fecha.
 */
export async function buscarPedidosDeTerminal(o: { montoCents: number; fecha: string }) {
  await exigirEstreno()
  const ancla = fromZonedTime(`${o.fecha}T12:00:00.000`, 'America/Mexico_City')
  if (Number.isNaN(ancla.getTime()) || dia(fromZonedTime(`${o.fecha}T00:00:00.000`, 'UTC')) !== o.fecha)
    throw new BadRequestError(TEXTO_DE_AVISOS.FECHA_INVALIDA, 'FECHA_INVALIDA')
  // ponytail: sin índice por monto; los pedidos de terminal son pocos y esta búsqueda es extremadamente rara (R33).
  const where: Prisma.TerminalOrderWhereInput = { paymentMethod: 'SPEI', totalCents: o.montoCents }
  const [antes, despues, total] = await Promise.all([
    prisma.terminalOrder.findMany({
      where: { ...where, createdAt: { lte: ancla } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: TOPE,
      select: PEDIDO,
    }),
    prisma.terminalOrder.findMany({
      where: { ...where, createdAt: { gt: ancla } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: TOPE,
      select: PEDIDO,
    }),
    prisma.terminalOrder.count({ where }),
  ])
  const lejania = (p: { createdAt: Date }) => Math.abs(p.createdAt.getTime() - ancla.getTime())
  const cercanos = [...antes, ...despues].sort((a, b) => lejania(a) - lejania(b) || (a.id < b.id ? -1 : 1)).slice(0, TOPE)
  return { items: await Promise.all(cercanos.map(pedidoParaElFounder)), total }
}
