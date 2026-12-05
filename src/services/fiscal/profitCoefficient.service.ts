// src/services/fiscal/profitCoefficient.service.ts
//
// hz:7dc9092c:D18 (D18b) · Coeficiente de utilidad de una SOCIEDAD (LISR art. 14; Reglamento art. 10: «hasta el diezmilésimo»), Capa B.
// Captura MANUAL por contribuyente (org, rfc) «desde» un mes del ejercicio, junto con la PTU pagada en el ejercicio. El pago
// provisional de la sociedad usa, para cada mes, la última fila del MISMO ejercicio hasta ese mes (`isr.service.ts`). El sistema no
// calcula la anual: el contador captura el coeficiente que aplica (el que el SAT le precarga), y 0 en los meses sin pago provisional.

import prisma from '../../utils/prismaClient'
import { BadRequestError, ConflictError } from '../../errors/AppError'
import { operationHash } from '../../utils/operationHash'
import { logAction } from '../dashboard/activity-log.service'
import { resolveScopeOrNull } from './chartOfAccounts.service'

const PERIOD_RE = /^\d{4}-(0[1-9]|1[0-2])$/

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
  rfc: string | null
  period: string
  /** El que aplica en `period` (la última fila del ejercicio hasta ese mes); null si no hay. */
  coeficiente: number | null
  /** Desde qué mes aplica (AAAA-MM). */
  desde: string | null
  ptuPagadaCents: number
  capturadoEnEsteMes: boolean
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
  operationHash({ rfc: e.rfc, period: e.period, coeficiente: e.coeficiente, desde: e.desde, ptu: e.ptuPagadaCents })

async function contribuyente(venueId: string, period: string) {
  if (!PERIOD_RE.test(period)) throw new BadRequestError('El periodo debe tener formato AAAA-MM (mes 01-12).')
  const scope = await resolveScopeOrNull(venueId)
  const base: CoeficienteDeUtilidad = {
    needsFiscalSetup: scope === null,
    personaMoral: !!scope && esPersonaMoral(scope.rfc),
    rfc: scope?.rfc ?? null,
    period,
    coeficiente: null,
    desde: null,
    ptuPagadaCents: 0,
    capturadoEnEsteMes: false,
  }
  return { scope, base }
}

/** Lectura por venue (API/MCP): el coeficiente que aplica en el mes y desde cuándo. Persona física: no aplica (null). */
export async function getProfitCoefficient(venueId: string, period: string): Promise<CoeficienteDeUtilidad> {
  const { scope, base } = await contribuyente(venueId, period)
  if (!scope || !base.personaMoral) return base
  return vigente(await coeficientesDelEjercicio(scope.organizationId, scope.rfc, period), base)
}

/**
 * Guarda el coeficiente (y la PTU pagada) «desde» `period`. Sin PTU en la captura, se queda la que ya aplicaba. Con `huellaEsperada`
 * (la del MCP), compara el estado vigente y escribe en la MISMA transacción, con candado por contribuyente: si cambió, no guarda.
 */
export async function setProfitCoefficient(
  venueId: string,
  period: string,
  input: { coeficiente: number; ptuPagadaCents?: number },
  actorStaffId: string | null,
  origen: 'DASHBOARD' | 'MCP',
  huellaEsperada?: string,
): Promise<CoeficienteDeUtilidad> {
  const c = input.coeficiente
  if (typeof c !== 'number' || !Number.isFinite(c) || c < 0 || c >= 10_000 || Math.abs(Math.round(c * 1e4) - c * 1e4) > 1e-6)
    throw new BadRequestError('El coeficiente de utilidad va de 0 a 9999.9999, con hasta 4 decimales (Reglamento de la LISR, art. 10).')
  const ptuIn = input.ptuPagadaCents
  if (ptuIn !== undefined && (!Number.isInteger(ptuIn) || ptuIn < 0)) throw new BadRequestError('La PTU pagada no puede ser negativa.')
  const { scope, base } = await contribuyente(venueId, period)
  if (!scope) throw new BadRequestError('El local no tiene RFC/emisor configurado.')
  if (!base.personaMoral)
    throw new BadRequestError('El coeficiente de utilidad es sólo para una sociedad (RFC de 12 caracteres); una persona física no lo usa.')
  const { organizationId, rfc } = scope
  const coeficiente = Math.round(c * 1e4) / 1e4
  const texto = coeficiente.toFixed(4)

  const { id, antes, ptu } = await prisma.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`isr-coeficiente:${organizationId}:${rfc}`}, 0))`
    const antes = vigente(await coeficientesDelEjercicio(organizationId, rfc, period, tx), base)
    if (huellaEsperada !== undefined && huellaEsperada !== huellaDelCoeficiente(antes))
      throw new ConflictError('El coeficiente de ese mes cambió desde la vista previa; vuelve a pedirla.', 'EL_COEFICIENTE_CAMBIO')
    const ptu = ptuIn ?? antes.ptuPagadaCents
    const fila = await tx.isrProfitCoefficient.upsert({
      where: { organizationId_rfc_period: { organizationId, rfc, period } },
      create: { organizationId, rfc, period, profitCoefficient: texto, ptuPaidCents: ptu },
      update: { profitCoefficient: texto, ptuPaidCents: ptu },
    })
    return { id: fila.id, antes, ptu }
  })

  const despues = { coeficiente, desde: period, ptuPagadaCents: ptu }
  await logAction({
    staffId: actorStaffId,
    venueId,
    organizationId,
    action: 'ISR_PROFIT_COEFFICIENT_SET',
    entity: 'IsrProfitCoefficient',
    entityId: id,
    data: {
      rfc,
      periodo: period,
      origen,
      antes: { coeficiente: antes.coeficiente, desde: antes.desde, ptuPagadaCents: antes.ptuPagadaCents },
      despues,
    },
  })
  return { ...base, ...despues, capturadoEnEsteMes: true }
}
