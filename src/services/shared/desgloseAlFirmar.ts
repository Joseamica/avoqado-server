/**
 * hz:de3ca3e4:D1 (plan v12 §6 + v12.1 B8): «Métodos de pago» del corte = una FOTO tomada al firmar.
 *
 * Se escribe en la MISMA transacción que firma la gaveta con conteo (cierre del POS y cierre del turno). Así el desglose que se
 * reimprime o se ve después dice lo mismo que el corte firmado, aunque luego llegue algo «debajo del corte».
 *   - Efectivo de la gaveta: los pagos cuyo movimiento NORMAL (no «llegó después») está en esta sesión.
 *   - «Efectivo · máquina»: los pagos del turno de la gaveta que cobró la máquina de efectivo.
 *   - Los demás métodos: los de la ventana de la sesión que ya estaban COMPLETED al firmar.
 * Sin foto (cortes de antes) se lee con la consulta de siempre. Los totales del turno que lee la TPV no salen de aquí (B8).
 *
 * hz:80ad6cb1:D1: con «Corte que cuadra con el banco» prendido AL FIRMAR, la foto guarda además `porOrigen` (el corte en tres partes),
 * salido de las MISMAS filas que `metodos`. Lo lee sólo el POS (`leerFotoConPorOrigen`); el panel y el MCP leen la foto sin él.
 */
import { Prisma } from '@prisma/client'
import { SQL_ES_EFECTIVO } from './cashDrawerPosting'
import { porOrigenDe, type FilaConDinero, type RenglonPorOrigen } from './seccionDelCobro'
import { utcTs } from '../../utils/sqlDates'

export type DestinoDelDesglose = 'GAVETA' | 'MAQUINA' | 'OTRO'

export interface FotoDelDesglose {
  version: 1
  firmadoEn: string
  metodos: Array<{ method: string; destino: DestinoDelDesglose; total: number; tips: number }>
  /** hz:80ad6cb1:D1: sólo si el switch estaba prendido al firmar. */
  porOrigen?: RenglonPorOrigen[]
}

type Db = Pick<Prisma.TransactionClient, '$queryRaw' | '$executeRaw' | 'cashDrawerSession'>
type Fila = {
  method: string | null
  type: string | null
  fundsFlow: string | null
  tenderTypeId: string | null
  tenderCountsAsCash: boolean | null
  merchantAccountId: string | null
  ecommerceMerchantId: string | null
  tenderLabel: string | null
  externalSource: string | null
  tenderTypeName: string | null
  oMethod: string | null
  oType: string | null
  oFundsFlow: string | null
  oEcommerceMerchantId: string | null
  oTenderLabel: string | null
  oExternalSource: string | null
  oTenderTypeName: string | null
  monto: Prisma.Decimal | null
  tips: Prisma.Decimal | null
}

// Las columnas que clasifican el cobro en el corte (`seccionDelCobro`). Las uniones son por llave primaria: no multiplican filas.
const COLUMNAS = Prisma.sql`p.method::text AS method, p.type::text AS type, p."fundsFlow"::text AS "fundsFlow", p."tenderTypeId",
  p."tenderCountsAsCash", p."merchantAccountId", p."ecommerceMerchantId", p."tenderLabel", p."externalSource", tt.name AS "tenderTypeName", o.method::text AS "oMethod", o.type::text AS "oType", o."fundsFlow"::text AS "oFundsFlow",
  o."ecommerceMerchantId" AS "oEcommerceMerchantId", o."tenderLabel" AS "oTenderLabel", o."externalSource" AS "oExternalSource", ott.name AS "oTenderTypeName",
  SUM(p.amount) AS monto, SUM(COALESCE(p."tipAmount", 0)) AS tips`
const UNIONES = Prisma.sql`LEFT JOIN "VenueTenderType" tt ON tt.id = p."tenderTypeId" AND tt."venueId" = p."venueId"
  LEFT JOIN "Payment" o ON p.type = 'REFUND' AND o.id = p."processorData" ->> 'originalPaymentId' AND o."venueId" = p."venueId"
  LEFT JOIN "VenueTenderType" ott ON ott.id = o."tenderTypeId" AND ott."venueId" = o."venueId"`
const AGRUPAR = Prisma.sql`GROUP BY 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17`
// Apagado (Codex r6 #5): la consulta de antes de D1, tal cual. Ni uniones ni columnas de más.
const COLUMNAS_DE_SIEMPRE = Prisma.sql`p.method::text AS method, SUM(p.amount) AS monto, SUM(COALESCE(p."tipAmount", 0)) AS tips`
const AGRUPAR_DE_SIEMPRE = Prisma.sql`GROUP BY p.method`

const aFila = (f: Fila): FilaConDinero => ({
  method: f.method || 'OTHER',
  type: f.type ?? 'REGULAR',
  fundsFlow: f.fundsFlow,
  tenderTypeId: f.tenderTypeId,
  tenderCountsAsCash: f.tenderCountsAsCash,
  merchantAccountId: f.merchantAccountId,
  ecommerceMerchantId: f.ecommerceMerchantId,
  tenderLabel: f.tenderLabel,
  externalSource: f.externalSource,
  tenderTypeName: f.tenderTypeName,
  original: f.oMethod
    ? {
        method: f.oMethod,
        type: f.oType,
        fundsFlow: f.oFundsFlow,
        ecommerceMerchantId: f.oEcommerceMerchantId,
        tenderLabel: f.oTenderLabel,
        externalSource: f.oExternalSource,
        tenderTypeName: f.oTenderTypeName,
      }
    : null,
  monto: Number(f.monto ?? 0),
  tips: Number(f.tips ?? 0),
})

const pesos = (v: Prisma.Decimal | number | null) => Number(Number(v ?? 0).toFixed(2))

/** ponytail: con más grupos (p. ej. un nombre de proveedor distinto por cobro registrado a mano) el corte sale como hoy (Codex r7 #7). */
export const MAX_GRUPOS_DEL_CORTE = 200

/**
 * Calcula la foto de la sesión (ya cerrada o a punto de cerrarse en `cerradaEn`). El switch de la sucursal se lee en la MISMA consulta de
 * la sesión (r6 #5: sin otra lectura que pueda fallar).
 */
export async function calcularFotoDelDesglose(db: Db, venueId: string, sesionId: string, cerradaEn: Date): Promise<FotoDelDesglose | null> {
  const s = await db.cashDrawerSession.findFirst({
    where: { id: sesionId, venueId },
    select: {
      id: true,
      cashRegisterId: true,
      openedAt: true,
      shiftId: true,
      venue: { select: { settings: { select: { corteQueCuadraEnabled: true } } } },
    },
  })
  if (!s) return null
  const detalle = s.venue?.settings?.corteQueCuadraEnabled === true
  const COLUMNAS_ = detalle ? COLUMNAS : COLUMNAS_DE_SIEMPRE
  const UNIONES_ = detalle ? UNIONES : Prisma.empty
  const AGRUPAR_ = detalle ? AGRUPAR : AGRUPAR_DE_SIEMPRE
  // Con el detalle, cada fila dice de qué parte viene (las tres van en UNA sentencia, abajo).
  const destino = (d: DestinoDelDesglose) => (detalle ? Prisma.raw(`, '${d}'::text AS destino`) : Prisma.empty)
  const gaveta = Prisma.sql`
    SELECT ${COLUMNAS_}${destino('GAVETA')}
    -- ve-posteriores: foto al firmar: sólo los movimientos del corte (posteriorAlCierre = false)
    FROM "CashDrawerEvent" e
    JOIN "Payment" p ON p.id = split_part(e."localId", ':', 2) AND p."venueId" = e."venueId"
    ${UNIONES_}
    WHERE e."sessionId" = ${s.id} AND e."posteriorAlCierre" = false
      AND (e."localId" LIKE 'srv-cash-sale:%' OR e."localId" LIKE 'srv-refund:%')
      AND p.status = 'COMPLETED' AND p."cashMachineRef" IS NULL
    ${AGRUPAR_}
  `
  const caja = s.cashRegisterId === null ? Prisma.sql`p."cashRegisterId" IS NULL` : Prisma.sql`p."cashRegisterId" = ${s.cashRegisterId}`
  // La máquina: los del turno de la gaveta; sin turno ligado, los de su ventana y su caja.
  const deLaMaquina = s.shiftId
    ? Prisma.sql`p."shiftId" = ${s.shiftId}`
    : Prisma.sql`${caja} AND p."createdAt" >= ${utcTs(s.openedAt)} AND p."createdAt" <= ${utcTs(cerradaEn)}`
  const maquina = Prisma.sql`
    SELECT ${COLUMNAS_}${destino('MAQUINA')}
    FROM "Payment" p
    ${UNIONES_}
    WHERE p."venueId" = ${venueId} AND ${deLaMaquina} AND p.status = 'COMPLETED' AND p."cashMachineRef" IS NOT NULL
    ${AGRUPAR_}
  `
  const otros = Prisma.sql`
    SELECT ${COLUMNAS_}${destino('OTRO')}
    FROM "Payment" p
    ${UNIONES_}
    WHERE p."venueId" = ${venueId} AND p.status = 'COMPLETED' AND ${caja} AND p."sinCaja" = false
      AND p."createdAt" >= ${utcTs(s.openedAt)} AND p."createdAt" <= ${utcTs(cerradaEn)}
      AND (p."horaDelCobro" IS NULL OR p."horaDelCobro" >= ${utcTs(s.openedAt)})
      AND p."cashMachineRef" IS NULL
      -- IS NOT TRUE, no NOT: tenderCountsAsCash es nullable y NOT (NULL) dejaría fuera las tarjetas.
      AND (${SQL_ES_EFECTIVO('p')}) IS NOT TRUE
    ${AGRUPAR_}
  `
  if (!detalle) {
    const [g, m, o] = await Promise.all([db.$queryRaw<Fila[]>`${gaveta}`, db.$queryRaw<Fila[]>`${maquina}`, db.$queryRaw<Fila[]>`${otros}`])
    const filas = (xs: Fila[], destino: DestinoDelDesglose) =>
      xs.map(f => ({ method: f.method || 'OTHER', destino, total: pesos(Number(f.monto ?? 0) + Number(f.tips ?? 0)), tips: pesos(f.tips) }))
    return { version: 1, firmadoEn: cerradaEn.toISOString(), metodos: [...filas(g, 'GAVETA'), ...filas(m, 'MAQUINA'), ...filas(o, 'OTRO')] }
  }
  // 🔴 Las tres partes en UNA sentencia (Codex r8 #4): una sola foto de la base, así un tipo de pago renombrado mientras se firma sale
  // con UN nombre. El tope es de las tres juntas, como el del corte vivo (r8 #1): con más grupos, la foto sale por método, sumada de
  // estas mismas filas. Sin otra consulta: la caja está bloqueada mientras se firma (Codex r9 #3).
  // ponytail: sin LIMIT, las filas las acota la sesión (a lo más una por cobro); si una llegara a miles, agrupar por método en SQL.
  const todas = await db.$queryRaw<Array<Fila & { destino: DestinoDelDesglose }>>`
    (${gaveta}) UNION ALL (${maquina}) UNION ALL (${otros})
  `
  const conDinero = (['GAVETA', 'MAQUINA', 'OTRO'] as const).map(d => todas.filter(f => f.destino === d).map(aFila))
  // Un renglón por método y destino, como antes: las filas más finas del mismo método se suman.
  const filas = (xs: FilaConDinero[], destino: DestinoDelDesglose) => {
    const porMetodo = new Map<string, { method: string; destino: DestinoDelDesglose; total: number; tips: number }>()
    for (const f of xs) {
      const r = porMetodo.get(f.method) ?? { method: f.method, destino, total: 0, tips: 0 }
      r.total = pesos(r.total + f.monto + f.tips)
      r.tips = pesos(r.tips + f.tips)
      porMetodo.set(f.method, r)
    }
    return [...porMetodo.values()]
  }
  return {
    version: 1,
    firmadoEn: cerradaEn.toISOString(),
    metodos: [...filas(conDinero[0], 'GAVETA'), ...filas(conDinero[1], 'MAQUINA'), ...filas(conDinero[2], 'OTRO')],
    ...(todas.length <= MAX_GRUPOS_DEL_CORTE && { porOrigen: porOrigenDe(conDinero.flat()) }),
  }
}

/**
 * Escribe la foto DENTRO de la transacción que firma. Sólo si falta: un segundo firmante (la reparación de la pareja) no la reescribe.
 */
export async function guardarFotoDelDesglose(db: Db, venueId: string, sesionId: string, cerradaEn: Date): Promise<void> {
  // hz:80ad6cb1:D1: el switch se lee en la MISMA transacción que firma: la foto dice lo que estaba prendido al firmar.
  const foto = await calcularFotoDelDesglose(db, venueId, sesionId, cerradaEn)
  if (!foto) return
  await db.$executeRaw`
    UPDATE "CashDrawerSession" SET "desgloseAlFirmar" = ${JSON.stringify(foto)}::jsonb
    WHERE id = ${sesionId} AND "venueId" = ${venueId} AND "desgloseAlFirmar" IS NULL`
}

/**
 * La foto leída de la columna, o `null` si no hay o no se reconoce (se cae a la consulta de siempre). SIN `porOrigen`: así la leen el
 * panel y el MCP, que reciben lo mismo que antes de D1 aunque la sucursal tenga el switch prendido (Codex r3 #2, r4 #2).
 */
export function leerFotoDelDesglose(valor: Prisma.JsonValue | null | undefined): FotoDelDesglose | null {
  const v = valor as Partial<FotoDelDesglose> | null | undefined
  if (!(v && v.version === 1 && Array.isArray(v.metodos))) return null
  const { porOrigen: _porOrigen, ...foto } = v as FotoDelDesglose
  return foto
}

const renglonLegible = (r: unknown): r is RenglonPorOrigen => {
  const x = r as Partial<RenglonPorOrigen> | null
  return (
    !!x &&
    typeof x.seccion === 'string' &&
    typeof x.etiqueta === 'string' &&
    typeof x.method === 'string' &&
    typeof x.total === 'number' &&
    typeof x.tips === 'number'
  )
}

/** La foto CON su `porOrigen`, si se firmó con el switch prendido y se puede leer entero (lo lee sólo el corte del POS). */
export function leerFotoConPorOrigen(valor: Prisma.JsonValue | null | undefined): FotoDelDesglose | null {
  const foto = leerFotoDelDesglose(valor)
  if (!foto) return null
  const porOrigen = (valor as { porOrigen?: unknown }).porOrigen
  return Array.isArray(porOrigen) && porOrigen.every(renglonLegible) ? { ...foto, porOrigen } : foto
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
