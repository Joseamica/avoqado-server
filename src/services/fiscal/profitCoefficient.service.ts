// src/services/fiscal/profitCoefficient.service.ts
//
// hz:7dc9092c:D18 (D18b) · Coeficiente de utilidad de una SOCIEDAD (LISR art. 14; Reglamento art. 10: «hasta el diezmilésimo»), Capa B.
// Captura MANUAL por contribuyente (org, rfc) «desde» un mes del ejercicio, junto con la PTU pagada en el ejercicio. El pago
// provisional de la sociedad usa, para cada mes, la última fila del MISMO ejercicio hasta ese mes (`isr.service.ts`). El sistema no
// calcula la anual: el contador captura el coeficiente que aplica (el que el SAT le precarga), y 0 en los meses sin pago provisional.

import prisma from '../../utils/prismaClient'
import { BadRequestError, ConflictError } from '../../errors/AppError'
import { operationHash } from '../../utils/operationHash'
import { resolveScopeOrNull } from './chartOfAccounts.service'

const PERIOD_RE = /^\d{4}-(0[1-9]|1[0-2])$/
/** Tope de la columna `ptuPaidCents` (INTEGER de Postgres). */
const MAX_CENTAVOS = 2_147_483_647

/**
 * Valida la captura antes de cualquier vista previa o escritura (Codex código r1 #6). Hasta 4 decimales de verdad: se lee el número
 * como lo escribiría JS (`0.10000000001` no pasa, ni `1e-7`), sin tolerancias que dejan pasar y redondean en silencio.
 */
export function validarCoeficiente(coeficiente: unknown, ptuPagadaCents?: unknown): void {
  const c = coeficiente
  if (c !== undefined && (typeof c !== 'number' || !Number.isFinite(c) || c < 0 || c >= 10_000 || !/^\d+(\.\d{1,4})?$/.test(String(c))))
    throw new BadRequestError('El coeficiente de utilidad va de 0 a 9999.9999, con hasta 4 decimales (Reglamento de la LISR, art. 10).')
  const p = ptuPagadaCents
  if (p !== undefined && (typeof p !== 'number' || !Number.isInteger(p) || p < 0 || p > MAX_CENTAVOS))
    throw new BadRequestError('La PTU pagada va de $0 a $21,474,836.47, en pesos y centavos.')
}

/**
 * ¿El RFC está en locales de más de una organización? Misma búsqueda que `venuesOfRfc` del ISR: si el cálculo se niega (409), la
 * captura también, para no dejar un coeficiente distinto en cada organización (Codex código r1 #2).
 */
async function rfcEnVariasOrganizaciones(organizationId: string, rfc: string, db: Pick<typeof prisma, 'venue'> = prisma): Promise<boolean> {
  const otra = await db.venue.findFirst({
    where: {
      organizationId: { not: organizationId },
      OR: [{ rfc: { equals: rfc, mode: 'insensitive' } }, { fiscalEmisors: { some: { rfc: { equals: rfc, mode: 'insensitive' } } } }],
    },
    select: { id: true },
  })
  return otra !== null
}

/** El RFC de una persona moral tiene 12 caracteres; el de una física, 13 (sin contar guiones ni espacios). */
export const esPersonaMoral = (rfc: string) => rfc.replace(/[^A-Z0-9Ñ&]/gi, '').length === 12

export interface FilaDeCoeficiente {
  period: string
  coefficient: number
  ptuPaidCents: number
}

export interface CoeficienteDeUtilidad {
  needsFiscalSetup: boolean
  personaMoral: boolean
  /** La organización dueña de la fila (contribuyente = organización + RFC); va en la huella del MCP. */
  organizationId: string | null
  rfc: string | null
  period: string
  /** El que aplica en `period` (la última fila del ejercicio hasta ese mes); null si no hay. */
  coeficiente: number | null
  /** Desde qué mes aplica (AAAA-MM). */
  desde: string | null
  ptuPagadaCents: number
  capturadoEnEsteMes: boolean
  /** El RFC (de sociedad) está en locales de otra organización: el ISR da 409 y la captura se niega. */
  rfcEnVariasOrganizaciones: boolean
}

type ConTabla = Pick<typeof prisma, 'isrProfitCoefficient'>

/** Las filas del ejercicio de `period`, de enero a `period`, en orden. */
export async function coeficientesDelEjercicio(
  organizationId: string,
  rfc: string,
  period: string,
  db: ConTabla = prisma,
): Promise<FilaDeCoeficiente[]> {
  const filas = await db.isrProfitCoefficient.findMany({
    where: { organizationId, rfc, period: { gte: `${period.slice(0, 4)}-01`, lte: period } },
    orderBy: { period: 'asc' },
    select: { period: true, profitCoefficient: true, ptuPaidCents: true },
    take: 12,
  })
  return filas.map(f => ({ period: f.period, coefficient: Number(f.profitCoefficient), ptuPaidCents: f.ptuPaidCents }))
}

function vigente(filas: FilaDeCoeficiente[], base: CoeficienteDeUtilidad): CoeficienteDeUtilidad {
  const f = filas[filas.length - 1]
  if (!f) return base
  return {
    ...base,
    coeficiente: f.coefficient,
    desde: f.period,
    ptuPagadaCents: f.ptuPaidCents,
    capturadoEnEsteMes: f.period === base.period,
  }
}

/** La huella del estado vigente del mes (RFC, coeficiente, desde y PTU): el MCP la ata a su vista previa. */
export const huellaDelCoeficiente = (e: CoeficienteDeUtilidad) =>
  operationHash({
    organizationId: e.organizationId, // un traslado del local a otra organización con el mismo RFC cambia la huella (Codex código r2 #4)
    rfc: e.rfc,
    period: e.period,
    coeficiente: e.coeficiente,
    desde: e.desde,
    ptu: e.ptuPagadaCents,
  })

async function contribuyente(venueId: string, period: string) {
  if (!PERIOD_RE.test(period)) throw new BadRequestError('El periodo debe tener formato AAAA-MM (mes 01-12).')
  const scope = await resolveScopeOrNull(venueId)
  const base: CoeficienteDeUtilidad = {
    needsFiscalSetup: scope === null,
    personaMoral: !!scope && esPersonaMoral(scope.rfc),
    organizationId: scope?.organizationId ?? null,
    rfc: scope?.rfc ?? null,
    period,
    coeficiente: null,
    desde: null,
    ptuPagadaCents: 0,
    capturadoEnEsteMes: false,
    rfcEnVariasOrganizaciones: false,
  }
  if (scope && base.personaMoral) base.rfcEnVariasOrganizaciones = await rfcEnVariasOrganizaciones(scope.organizationId, scope.rfc)
  return { scope, base }
}

/** Lectura por venue (API/MCP): el coeficiente que aplica en el mes y desde cuándo. Persona física: no aplica (null). */
export async function getProfitCoefficient(venueId: string, period: string): Promise<CoeficienteDeUtilidad> {
  const { scope, base } = await contribuyente(venueId, period)
  if (!scope || !base.personaMoral) return base
  return vigente(await coeficientesDelEjercicio(scope.organizationId, scope.rfc, period), base)
}

/**
 * Guarda el coeficiente (y la PTU pagada) «desde» `period`. Lo que no viene en la captura se queda como ya aplicaba: cambiar uno no regresa
 * el otro, que alguien pudo guardar mientras tanto (hz:f2a864fc:D7). Con `huellaEsperada` (la del MCP), compara el estado vigente y escribe
 * en la MISMA transacción, con candado por contribuyente: si cambió, no guarda.
 */
export async function setProfitCoefficient(
  venueId: string,
  period: string,
  input: { coeficiente?: number; ptuPagadaCents?: number },
  actorStaffId: string | null,
  origen: 'DASHBOARD' | 'MCP',
  huellaEsperada?: string,
): Promise<CoeficienteDeUtilidad> {
  validarCoeficiente(input.coeficiente, input.ptuPagadaCents)
  const ptuIn = input.ptuPagadaCents
  const { scope, base } = await contribuyente(venueId, period)
  if (!scope) throw new BadRequestError('La sucursal no tiene RFC/emisor configurado.')
  if (!base.personaMoral)
    throw new BadRequestError('El coeficiente de utilidad es sólo para una sociedad (RFC de 12 caracteres); una persona física no lo usa.')
  const { organizationId, rfc } = scope
  const enVarias = () =>
    new ConflictError(
      'Este RFC está en más de un negocio de Avoqado, así que no sabemos de cuál es el coeficiente de utilidad. Escríbenos a soporte para dejarlo en uno solo.',
      'RFC_EN_VARIAS_ORGANIZACIONES',
    )
  if (base.rfcEnVariasOrganizaciones) throw enVarias()

  const { coeficiente, ptu } = await prisma.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`isr-coeficiente:${organizationId}:${rfc}`}, 0))`
    // Otra vez dentro de la transacción, ya con el candado: el RFC pudo aparecer en otra organización mientras tanto (Codex código r2 #6).
    if (await rfcEnVariasOrganizaciones(organizationId, rfc, tx)) throw enVarias()
    const antes = vigente(await coeficientesDelEjercicio(organizationId, rfc, period, tx), base)
    if (huellaEsperada !== undefined && huellaEsperada !== huellaDelCoeficiente(antes))
      throw new ConflictError('El coeficiente de ese mes cambió desde la vista previa; vuelve a pedirla.', 'EL_COEFICIENTE_CAMBIO')
    const ptu = ptuIn ?? antes.ptuPagadaCents
    const coeficiente = input.coeficiente ?? antes.coeficiente
    if (coeficiente === null) throw new BadRequestError('Falta el coeficiente de utilidad: todavía no hay uno capturado en este ejercicio.')
    const texto = coeficiente.toFixed(4)
    const fila = await tx.isrProfitCoefficient.upsert({
      where: { organizationId_rfc_period: { organizationId, rfc, period } },
      create: { organizationId, rfc, period, profitCoefficient: texto, ptuPaidCents: ptu },
      update: { profitCoefficient: texto, ptuPaidCents: ptu },
    })
    // La bitácora va en la MISMA transacción: si no se escribe, el coeficiente tampoco (Codex código r1 #5).
    // `tx.activityLog.create` directo, con la organización (como `logAction`, que abre su propia conexión y nunca lanza).
    await tx.activityLog.create({
      data: {
        staffId: actorStaffId,
        // La referencia duradera a la persona (la baja definitiva la respeta), como la bitácora clasificada (Codex código r2 #5).
        ...(actorStaffId ? { actorType: 'HUMAN' as const, actorStaffId } : {}),
        venueId,
        organizationId,
        action: 'ISR_PROFIT_COEFFICIENT_SET',
        entity: 'IsrProfitCoefficient',
        entityId: fila.id,
        data: {
          rfc,
          periodo: period,
          origen,
          antes: { coeficiente: antes.coeficiente, desde: antes.desde, ptuPagadaCents: antes.ptuPagadaCents },
          despues: { coeficiente, desde: period, ptuPagadaCents: ptu },
        },
      },
    })
    return { coeficiente, ptu }
  })

  return { ...base, coeficiente, desde: period, ptuPagadaCents: ptu, capturadoEnEsteMes: true }
}
