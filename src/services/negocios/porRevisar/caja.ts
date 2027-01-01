/**
 * «Para revisar», la caja: la que se cerró sola sin conteo, la que no cuadró y la que sale corta seguido, para varias sucursales a la
 * vez (hz:fefe1a4f:D11). Nombra la caja, nunca a quien la cerró.
 *
 *  - Un corte es del día en que llegó al SERVIDOR (`closedAt`), a propósito: el que un aparato sube tarde sale entonces, en lugar de
 *    perderse.
 *  - «Ya avisó esta semana» no se guarda, se vuelve a calcular. Por eso lo que le llega tarde a un corte viejo puede mover cuál avisa.
 *  - Una lectura que falla truena: la atrapa quien llama. Una lista vacía sólo quiere decir que no hay nada que revisar.
 */
import { Prisma } from '@prisma/client'
import { NOMBRE_DE_LA_PRINCIPAL } from '@/services/shared/cajaDelAparato'
import { isAutoClosedSession } from '@/services/shared/cashDrawerAutoClose'
import { sqlMovimientosDeLaCaja } from '@/services/shared/eventosDelCorte'
import { diaDeNegocioDe } from '@/utils/diaDeNegocio'
import prisma from '@/utils/prismaClient'
import { utcTs } from '@/utils/sqlDates'
import { addCivilDays, venueIsoWeekKey } from '@/utils/venueDateKeys'

export type AvisoDeCaja = {
  type: 'CASH_NOT_COUNTED' | 'CASH_DIFFERENCE' | 'CASH_SHORT_AGAIN' | 'CASH_SHORT_BY_FLOAT'
  venueId: string
  /** Día de negocio, `AAAA-MM-DD`: el de la apertura si nadie contó; si no, el del corte. */
  day: string
  /** El corte. Una caja puede tener varios avisos iguales el mismo día, uno por corte: lo único que los distingue es esto. */
  sessionId: string
  /** Sólo si la sucursal tiene más de una caja. */
  registerName: string | null
  /** Pesos. Negativo es faltante; en `CASH_SHORT_BY_FLOAT` es el fondo. */
  amount?: number
  /** Sólo en los repetidos: cortes así en 14 días, contando éste. */
  times?: number
}

/** `margenDelFondo`: quien no contó el fondo también se equivoca por unos pesos. Medido el 31-dic: entre $10 y $50 del fondo, ninguno. */
export const AVISAR = { pesos: 50, veces: 3, enDias: 14, margenDelFondo: 10 } as const
/** El lunes de la semana de ayer queda hasta 6 días atrás, y sus 14 días, 13 más. */
const HISTORIA_MS = 21 * 24 * 60 * 60 * 1000

interface CajaCerrada {
  sessionId: string
  venueId: string
  cashRegisterId: string | null
  registerName: string | null
  timezone: string
  status: string
  openedAt: Date
  closedAt: Date
  closedByStaffId: string | null
  startingAmount: Prisma.Decimal
  actualAmount: Prisma.Decimal | null
  overShort: Prisma.Decimal | null
  llegoDespues: Prisma.Decimal
  tuvoMovimientos: boolean
}

/** Un corte contado: su día y cuánto le falta (−) o le sobra (+) con lo que llegó después. */
interface Corte extends CajaCerrada {
  day: string
  diferencia: Prisma.Decimal
}

/** Le falta (o le sobra) el fondo: casi siempre, que no lo contaron. Se mira lo que se firmó, sin lo que llegó después. Un fondo que cabe en
 *  el margen no cuenta: hasta un corte que cuadró se le parecería. */
const igualAlFondo = (c: Corte) =>
  c.startingAmount.gt(AVISAR.margenDelFondo) && c.overShort!.abs().minus(c.startingAmount).abs().lte(AVISAR.margenDelFondo)
/** Contó $0: cerró sin contar. */
const enCero = (c: Corte) => c.actualAmount!.isZero()
const esCorto = (c: Corte) => c.diferencia.lte(-AVISAR.pesos)

/** De los cortes cortos de una caja, en orden, los que son el primero de su semana con 3 o más en 14 días. */
function repetidos(cortos: Corte[]): Array<Corte & { times: number }> {
  const semanas = new Set<string>()
  return cortos.flatMap((c, i) => {
    const times = cortos.slice(0, i + 1).filter(otro => otro.day > addCivilDays(c.day, -AVISAR.enDias)).length
    const semana = venueIsoWeekKey(new Date(c.day), 'UTC')
    if (times < AVISAR.veces || semanas.has(semana)) return []
    semanas.add(semana)
    return [{ ...c, times }]
  })
}

const aviso = (
  type: AvisoDeCaja['type'],
  { venueId, sessionId, registerName }: CajaCerrada,
  day: string,
  amount?: Prisma.Decimal,
  times?: number,
): AvisoDeCaja => ({ type, venueId, day, sessionId, registerName, ...(amount && { amount: Number(amount) }), ...(times && { times }) })

/** `ayer` es el día de negocio de las sucursales que se piden juntas: comparten zona. */
export async function avisosDeCaja(venueIds: string[], ayer: { desde: Date; hasta: Date }, T: Date): Promise<AvisoDeCaja[]> {
  if (venueIds.length === 0) return []
  const cajas = await prisma.$queryRaw<CajaCerrada[]>`
    SELECT s.id AS "sessionId", s."venueId", s."cashRegisterId", v.timezone, s.status, s."openedAt", s."closedAt", s."closedByStaffId",
      s."startingAmount", s."actualAmount", s."overShort", mov."llegoDespues", mov."tuvoMovimientos",
      COALESCE(r.name, CASE WHEN EXISTS (
        SELECT 1 FROM "CashRegister" extra WHERE extra."venueId" = s."venueId" AND extra."archivedAt" IS NULL
      ) THEN ${NOMBRE_DE_LA_PRINCIPAL} END) AS "registerName"
    FROM "CashDrawerSession" s
    JOIN "Venue" v ON v.id = s."venueId"
    LEFT JOIN "CashRegister" r ON r.id = s."cashRegisterId"
    CROSS JOIN LATERAL ${sqlMovimientosDeLaCaja('s')} mov
    WHERE s."venueId" = ANY(${venueIds}::text[]) AND s.status = 'CLOSED'
      AND s."closedAt" >= ${utcTs(new Date(ayer.desde.getTime() - HISTORIA_MS))} AND s."closedAt" <= ${utcTs(T)}
    ORDER BY s."venueId", s."closedAt", s.id`
  const fueAyer = (d: Date) => d >= ayer.desde && d <= ayer.hasta

  const avisos: AvisoDeCaja[] = []
  const porCaja = new Map<string, Corte[]>()
  for (const c of cajas) {
    if (isAutoClosedSession(c)) {
      if (c.tuvoMovimientos && fueAyer(c.openedAt)) avisos.push(aviso('CASH_NOT_COUNTED', c, diaDeNegocioDe(c.openedAt, c.timezone)))
    } else if (c.actualAmount && c.overShort) {
      const caja = `${c.venueId}|${c.cashRegisterId ?? ''}`
      const cortes = porCaja.get(caja) ?? []
      cortes.push({ ...c, day: diaDeNegocioDe(c.closedAt, c.timezone), diferencia: c.overShort.minus(c.llegoDespues) })
      porCaja.set(caja, cortes)
    }
  }

  for (const cortes of porCaja.values()) {
    const cortos = cortes.filter(c => esCorto(c) && !enCero(c))
    const seguido = repetidos(cortos.filter(c => !igualAlFondo(c))).filter(c => fueAyer(c.closedAt))
    const porElFondo = repetidos(cortos.filter(c => igualAlFondo(c) && c.overShort!.isNegative())).filter(c => fueAyer(c.closedAt))
    const conDiferencia = cortes.filter(
      c =>
        c.closedAt >= ayer.desde &&
        c.diferencia.abs().gte(AVISAR.pesos) &&
        !enCero(c) &&
        !igualAlFondo(c) &&
        !seguido.some(s => s.sessionId === c.sessionId),
    )
    avisos.push(
      ...seguido.map(c => aviso('CASH_SHORT_AGAIN', c, c.day, c.diferencia, c.times)),
      ...porElFondo.map(c => aviso('CASH_SHORT_BY_FLOAT', c, c.day, c.startingAmount, c.times)),
      ...conDiferencia.map(c => aviso('CASH_DIFFERENCE', c, c.day, c.diferencia)),
    )
  }
  return avisos
}
