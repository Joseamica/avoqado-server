/**
 * hz:de3ca3e4:D1 (plan v12 §6 + v12.1 B8): «Métodos de pago» del corte = una FOTO tomada al firmar.
 *
 * Se escribe en la MISMA transacción que firma la gaveta con conteo (cierre del POS y cierre del turno). Así el desglose que se
 * reimprime o se ve después dice lo mismo que el corte firmado, aunque luego llegue algo «debajo del corte».
 *   - Efectivo de la gaveta: los pagos cuyo movimiento NORMAL (no «llegó después») está en esta sesión.
 *   - «Efectivo · máquina»: los pagos del turno de la gaveta que cobró la máquina de efectivo.
 *   - Los demás métodos: los de la ventana de la sesión que ya estaban COMPLETED al firmar.
 * Sin foto (cortes de antes) se lee con la consulta de siempre. Los totales del turno que lee la TPV no salen de aquí (B8).
 */
import { Prisma } from '@prisma/client'
import { SQL_ES_EFECTIVO } from './cashDrawerPosting'
import { utcTs } from '../../utils/sqlDates'

export type DestinoDelDesglose = 'GAVETA' | 'MAQUINA' | 'OTRO'

export interface FotoDelDesglose {
  version: 1
  firmadoEn: string
  metodos: Array<{ method: string; destino: DestinoDelDesglose; total: number; tips: number }>
}

type Db = Pick<Prisma.TransactionClient, '$queryRaw' | '$executeRaw' | 'cashDrawerSession'>
type Fila = { method: string | null; monto: Prisma.Decimal | null; tips: Prisma.Decimal | null }

const pesos = (v: Prisma.Decimal | number | null) => Number(Number(v ?? 0).toFixed(2))

/** Calcula la foto de la sesión (ya cerrada o a punto de cerrarse en `cerradaEn`). */
export async function calcularFotoDelDesglose(db: Db, venueId: string, sesionId: string, cerradaEn: Date): Promise<FotoDelDesglose | null> {
  const s = await db.cashDrawerSession.findFirst({
    where: { id: sesionId, venueId },
    select: { id: true, cashRegisterId: true, openedAt: true, shiftId: true },
  })
  if (!s) return null
  const gaveta = db.$queryRaw<Fila[]>`
    SELECT p.method::text AS method, SUM(p.amount) AS monto, SUM(COALESCE(p."tipAmount", 0)) AS tips
    -- ve-posteriores: foto al firmar: sólo los movimientos del corte (posteriorAlCierre = false)
    FROM "CashDrawerEvent" e
    JOIN "Payment" p ON p.id = split_part(e."localId", ':', 2) AND p."venueId" = e."venueId"
    WHERE e."sessionId" = ${s.id} AND e."posteriorAlCierre" = false
      AND (e."localId" LIKE 'srv-cash-sale:%' OR e."localId" LIKE 'srv-refund:%')
      AND p.status = 'COMPLETED' AND p."cashMachineRef" IS NULL
    GROUP BY p.method
  `
  const caja = s.cashRegisterId === null ? Prisma.sql`p."cashRegisterId" IS NULL` : Prisma.sql`p."cashRegisterId" = ${s.cashRegisterId}`
  // La máquina: los del turno de la gaveta; sin turno ligado, los de su ventana y su caja.
  const deLaMaquina = s.shiftId
    ? Prisma.sql`p."shiftId" = ${s.shiftId}`
    : Prisma.sql`${caja} AND p."createdAt" >= ${utcTs(s.openedAt)} AND p."createdAt" <= ${utcTs(cerradaEn)}`
  const maquina = db.$queryRaw<Fila[]>`
    SELECT p.method::text AS method, SUM(p.amount) AS monto, SUM(COALESCE(p."tipAmount", 0)) AS tips
    FROM "Payment" p
    WHERE p."venueId" = ${venueId} AND ${deLaMaquina} AND p.status = 'COMPLETED' AND p."cashMachineRef" IS NOT NULL
    GROUP BY p.method
  `
  const otros = db.$queryRaw<Fila[]>`
    SELECT p.method::text AS method, SUM(p.amount) AS monto, SUM(COALESCE(p."tipAmount", 0)) AS tips
    FROM "Payment" p
    WHERE p."venueId" = ${venueId} AND p.status = 'COMPLETED' AND ${caja} AND p."sinCaja" = false
      AND p."createdAt" >= ${utcTs(s.openedAt)} AND p."createdAt" <= ${utcTs(cerradaEn)}
      AND (p."horaDelCobro" IS NULL OR p."horaDelCobro" >= ${utcTs(s.openedAt)})
      AND p."cashMachineRef" IS NULL
      -- IS NOT TRUE, no NOT: tenderCountsAsCash es nullable y NOT (NULL) dejaría fuera las tarjetas.
      AND (${SQL_ES_EFECTIVO('p')}) IS NOT TRUE
    GROUP BY p.method
  `
  const [g, m, o] = await Promise.all([gaveta, maquina, otros])
  const filas = (xs: Fila[], destino: DestinoDelDesglose) =>
    xs.map(f => ({ method: f.method || 'OTHER', destino, total: pesos(Number(f.monto ?? 0) + Number(f.tips ?? 0)), tips: pesos(f.tips) }))
  return { version: 1, firmadoEn: cerradaEn.toISOString(), metodos: [...filas(g, 'GAVETA'), ...filas(m, 'MAQUINA'), ...filas(o, 'OTRO')] }
}

/**
 * Escribe la foto DENTRO de la transacción que firma. Sólo si falta: un segundo firmante (la reparación de la pareja) no la reescribe.
 */
export async function guardarFotoDelDesglose(db: Db, venueId: string, sesionId: string, cerradaEn: Date): Promise<void> {
  const foto = await calcularFotoDelDesglose(db, venueId, sesionId, cerradaEn)
  if (!foto) return
  await db.$executeRaw`
    UPDATE "CashDrawerSession" SET "desgloseAlFirmar" = ${JSON.stringify(foto)}::jsonb
    WHERE id = ${sesionId} AND "venueId" = ${venueId} AND "desgloseAlFirmar" IS NULL`
}

/** La foto leída de la columna, o `null` si no hay o no se reconoce (se cae a la consulta de siempre). */
export function leerFotoDelDesglose(valor: Prisma.JsonValue | null | undefined): FotoDelDesglose | null {
  const v = valor as Partial<FotoDelDesglose> | null | undefined
  return v && v.version === 1 && Array.isArray(v.metodos) ? (v as FotoDelDesglose) : null
}

/** La foto en la forma de siempre del desglose (`method`, `total`, `tips`), sumando destinos del mismo método. */
export function desgloseDeLaFoto(foto: FotoDelDesglose) {
  const porMetodo = new Map<string, { method: string; total: number; tips: number }>()
  for (const f of foto.metodos) {
    const t = porMetodo.get(f.method) ?? { method: f.method, total: 0, tips: 0 }
    t.total = pesos(t.total + f.total)
    t.tips = pesos(t.tips + f.tips)
    porMetodo.set(f.method, t)
  }
  return [...porMetodo.values()].sort((a, b) => b.total - a.total)
}
