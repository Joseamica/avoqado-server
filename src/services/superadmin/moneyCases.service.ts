// Casos de dinero (hz:38974bf4:D2): lista los casos con dueño y plazo y los cierra como «Devuelto» o «Explicado».
import { Prisma } from '@prisma/client'
import { BadRequestError, ConflictError, NotFoundError } from '../../errors/AppError'
import prisma from '../../utils/prismaClient'
import { logAction } from '../dashboard/activity-log.service'
import { errorDePaquete } from '../creditPacks/erroresDelPaquete'
import { CREDIT_PACK_UNBACKED } from '../creditPacks/paqueteEnElFolio'
import { CREDIT_PACK_LINE_HELD } from '../shared/creditPacksOnPaidOrder'

/** hz:433063d4:D18: los casos del paquete los cierra el folio (la entrega, «Devolver paquete» o «Retirar el paquete»), nunca la bandeja. */
const CASOS_DEL_FOLIO: string[] = [CREDIT_PACK_UNBACKED, CREDIT_PACK_LINE_HELD]

export type CierreTipo = 'DEVUELTO' | 'EXPLICADO'

export interface CasoDeDinero {
  id: string
  category: string
  venueId: string | null
  venueName: string | null
  reservationId: string | null
  amount: string | null
  owner: string
  detectedAt: string
  dueAt: string | null
  vencido: boolean
  escalatedAt: string | null
  expectedState: unknown
  observedState: unknown
  resolutionKind: string | null
  resolution: string | null
  resolvedAt: string | null
  resolvedBy: string | null
  resolvedByName: string | null
}

const PAGINA_MAX = 50

type Fila = Prisma.MoneyAnomalyGetPayload<{ select: typeof SELECT }>
const SELECT = {
  id: true,
  category: true,
  venueId: true,
  reservationId: true,
  amount: true,
  owner: true,
  detectedAt: true,
  dueAt: true,
  escalatedAt: true,
  expectedState: true,
  observedState: true,
  resolutionKind: true,
  resolution: true,
  resolvedAt: true,
  resolvedBy: true,
} satisfies Prisma.MoneyAnomalySelect

const iso = (d: Date | null) => (d ? d.toISOString() : null)

// ── Cursor: base64 opaco de { k: dueAt|resolvedAt en ISO (o null), id } ─────────────────────────────────────────────────
// Keyset sobre (fecha, id): un caso que se cierra o entra entre dos páginas no mueve a los demás.

interface Cursor {
  k: string | null
  id: string
}
const codificar = (c: Cursor) => Buffer.from(JSON.stringify(c)).toString('base64url')
function decodificar(raw: string): Cursor {
  try {
    const c = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'))
    if (typeof c?.id !== 'string' || !(c.k === null || (typeof c.k === 'string' && !Number.isNaN(Date.parse(c.k)))))
      throw new Error('forma')
    return { k: c.k, id: c.id }
  } catch {
    throw new BadRequestError('El cursor no es válido')
  }
}

const pesos = (d: Prisma.Decimal | null) => (d ? d.toFixed(2) : null)

/** Arma el `CasoDeDinero` de cada fila con UNA consulta de negocios y UNA de quienes cerraron (nunca una por fila). */
async function armar(filas: Fila[], ahora: Date): Promise<CasoDeDinero[]> {
  const venueIds = [...new Set(filas.map(f => f.venueId).filter((v): v is string => !!v))]
  const staffIds = [...new Set(filas.map(f => f.resolvedBy).filter((s): s is string => !!s && s !== 'SYSTEM'))]
  // Una página trae a lo más PAGINA_MAX filas, o sea a lo más PAGINA_MAX negocios y personas distintas.
  const [venues, staff] = await Promise.all([
    venueIds.length
      ? prisma.venue.findMany({ where: { id: { in: venueIds } }, select: { id: true, name: true }, take: PAGINA_MAX })
      : Promise.resolve([]),
    staffIds.length
      ? prisma.staff.findMany({ where: { id: { in: staffIds } }, select: { id: true, firstName: true, lastName: true }, take: PAGINA_MAX })
      : Promise.resolve([]),
  ])
  const nombreVenue = new Map(venues.map(v => [v.id, v.name]))
  const nombreStaff = new Map(staff.map(s => [s.id, `${s.firstName} ${s.lastName}`.trim()]))
  return filas.map(f => ({
    id: f.id,
    category: f.category,
    venueId: f.venueId,
    venueName: f.venueId ? (nombreVenue.get(f.venueId) ?? null) : null,
    reservationId: f.reservationId,
    amount: pesos(f.amount),
    owner: f.owner,
    detectedAt: f.detectedAt.toISOString(),
    dueAt: iso(f.dueAt),
    vencido: f.resolvedAt === null && f.dueAt !== null && f.dueAt < ahora,
    escalatedAt: iso(f.escalatedAt),
    expectedState: f.expectedState,
    observedState: f.observedState,
    resolutionKind: f.resolutionKind,
    resolution: f.resolution,
    resolvedAt: iso(f.resolvedAt),
    resolvedBy: f.resolvedBy,
    resolvedByName: f.resolvedBy === 'SYSTEM' ? 'El sistema' : f.resolvedBy ? (nombreStaff.get(f.resolvedBy) ?? null) : null,
  }))
}

export async function listMoneyCases(params: { estado: 'abiertos' | 'cerrados'; cursor?: string; limit: number }) {
  const ahora = new Date()
  const take = Math.min(Math.max(params.limit, 1), PAGINA_MAX)
  const cursor = params.cursor ? decodificar(params.cursor) : null

  let where: Prisma.MoneyAnomalyWhereInput
  let orderBy: Prisma.MoneyAnomalyOrderByWithRelationInput[]
  if (params.estado === 'abiertos') {
    // dueAt asc con los NULL al final, desempate por id.
    orderBy = [{ dueAt: { sort: 'asc', nulls: 'last' } }, { id: 'asc' }]
    const despues: Prisma.MoneyAnomalyWhereInput | null = !cursor
      ? null
      : cursor.k === null
        ? { dueAt: null, id: { gt: cursor.id } }
        : { OR: [{ dueAt: { gt: new Date(cursor.k) } }, { dueAt: new Date(cursor.k), id: { gt: cursor.id } }, { dueAt: null }] }
    where = { resolvedAt: null, ...(despues ?? {}) }
  } else {
    orderBy = [{ resolvedAt: 'desc' }, { id: 'desc' }]
    // El cursor de cerrados siempre trae fecha: uno sin ella no es nuestro, y reiniciar en silencio repetiría la primera página.
    if (cursor && cursor.k === null) throw new BadRequestError('El cursor no es válido')
    where = cursor?.k
      ? { OR: [{ resolvedAt: { lt: new Date(cursor.k) } }, { resolvedAt: new Date(cursor.k), id: { lt: cursor.id } }] }
      : { resolvedAt: { not: null } }
  }

  const abiertos = params.estado === 'abiertos'
  const [filas, total, vencidos, cerradosTotal] = await Promise.all([
    prisma.moneyAnomaly.findMany({ where, orderBy, take: take + 1, select: SELECT }),
    prisma.moneyAnomaly.count({ where: { resolvedAt: null } }),
    prisma.moneyAnomaly.count({ where: { resolvedAt: null, dueAt: { lt: ahora } } }),
    // Sólo la pestaña de cerrados necesita su propio total (el pie «Mostrando N de M»); en abiertos ya es `total`.
    abiertos ? Promise.resolve(0) : prisma.moneyAnomaly.count({ where: { resolvedAt: { not: null } } }),
  ])
  const hayMas = filas.length > take
  const pagina = hayMas ? filas.slice(0, take) : filas
  const ultima = pagina[pagina.length - 1]
  const campo = params.estado === 'abiertos' ? 'dueAt' : 'resolvedAt'
  return {
    casos: await armar(pagina, ahora),
    total,
    vencidos,
    /** Cuántos casos tiene la pestaña pedida, sin importar la página (`total` y `vencidos` son siempre los de abiertos). */
    totalDelEstado: abiertos ? total : cerradosTotal,
    nextCursor: hayMas && ultima ? codificar({ k: iso(ultima[campo]), id: ultima.id }) : null,
  }
}

const fechaLarga = (d: Date) =>
  d.toLocaleDateString('es-MX', { timeZone: 'America/Mexico_City', day: 'numeric', month: 'long', year: 'numeric' })

const SE_CIERRA_AL_CORREGIR_LA_CAPTURA = 'Este caso se cierra al corregir la captura en el registro de depósitos'

/**
 * Planes libres C2 (r8 #4): los casos que le deben algo a un abono SPEI los cierra su propio flujo (`darDestino`, `registrarSalida`,
 * `explicarSobrante`), nunca el cierre genérico. La lista vive aquí a propósito: este servicio no importa nada de los depósitos.
 *
 * Codex C r3 #2 (Astra, `direccion-astra-codigo-c.md` §3): los de una captura equivocada (otro importe, la salida en otra devolución,
 * la llave en el otro sentido y, desde r4 #1, el depósito usado para dos destinos) tampoco. «Explicado» o «Devuelto» los desaparecían
 * dejando las deudas al revés; los cierra «Corregir captura» (B2), y hasta que exista el registro no se estrena
 * (`CORREGIR_CAPTURAS_SPEI_LISTO`).
 */
const CASOS_DE_FLUJO_PROPIO: Record<string, string> = {
  SPEI_SIN_APLICAR: 'Este caso se cierra cuando el abono se aplica o se devuelve',
  SPEI_DEVOLUCION: 'Este caso se cierra al guardar la evidencia de la devolución',
  SPEI_SOBRANTE: 'Este caso se cierra al guardar la devolución del sobrante o su explicación',
  SPEI_IMPORTE_DISTINTO: SE_CIERRA_AL_CORREGIR_LA_CAPTURA,
  SPEI_SALIDA_EN_OTRA_DEVOLUCION: SE_CIERRA_AL_CORREGIR_LA_CAPTURA,
  SPEI_SENTIDO_EN_CONFLICTO: SE_CIERRA_AL_CORREGIR_LA_CAPTURA,
  // Codex C r4 #1: el mismo depósito usado para dos destinos.
  SPEI_DESTINO_EN_CONFLICTO: SE_CIERRA_AL_CORREGIR_LA_CAPTURA,
}

export async function closeMoneyCase(params: { id: string; tipo: CierreTipo; texto: string; montoVisto: string | null; staffId: string }) {
  const { id, tipo, texto, montoVisto, staffId } = params
  // Un solo UPDATE con candado: gana quien llega primero y sólo si el caso sigue abierto y con el monto que la persona vio.
  // La categoría va en el mismo `where`: un caso del folio o de los que cierra su propio flujo (planes libres C) no se cierra aquí
  // (ni se bloquea su fila sin la cuenta) aunque cambie entretanto.
  const cambio = await prisma.moneyAnomaly.updateMany({
    where: {
      id,
      resolvedAt: null,
      category: { notIn: [...CASOS_DEL_FOLIO, ...Object.keys(CASOS_DE_FLUJO_PROPIO)] },
      amount: montoVisto === null ? null : new Prisma.Decimal(montoVisto),
    },
    data: { resolvedAt: new Date(), resolvedBy: staffId, resolution: texto, resolutionKind: tipo },
  })

  if (cambio.count === 0) {
    const actual = await prisma.moneyAnomaly.findUnique({ where: { id }, select: SELECT })
    if (!actual) throw new NotFoundError('No encontramos ese caso')
    if (CASOS_DEL_FOLIO.includes(actual.category)) throw errorDePaquete('PACK_CASE_IN_FOLIO')
    if (actual.resolvedAt) {
      const [quien] = await armar([actual], new Date())
      throw new ConflictError(`Este caso ya lo cerró ${quien.resolvedByName ?? 'otra persona'} el ${fechaLarga(actual.resolvedAt)}`)
    }
    const flujoPropio = CASOS_DE_FLUJO_PROPIO[actual.category]
    if (flujoPropio) throw new ConflictError(flujoPropio, 'CASO_SE_CIERRA_EN_SU_FLUJO')
    // Sigue abierto: lo que cambió es el monto (el vigilante lo actualiza si el cliente vuelve a pagar).
    throw new ConflictError(
      `El caso cambió: ahora ${actual.amount ? `son $${actual.amount.toFixed(2)}` : 'no tiene monto'}. Revísalo antes de cerrarlo.`,
      'CASE_CHANGED',
    )
  }

  const caso = await prisma.moneyAnomaly.findUniqueOrThrow({ where: { id }, select: SELECT })
  void logAction({
    action: 'MONEY_CASE_CLOSED',
    entity: 'MoneyAnomaly',
    entityId: id,
    staffId,
    // A nivel de plataforma (sin venueId): la bitácora del DUEÑO lista por venueId y no debe enseñar la nota interna ni al operador.
    venueId: null,
    data: { tipo, texto, category: caso.category, casoVenueId: caso.venueId },
  })
  const [dto] = await armar([caso], new Date())
  return dto
}
