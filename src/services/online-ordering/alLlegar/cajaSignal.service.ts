import { Prisma } from '@prisma/client'
import cuid from 'cuid'
import prisma from '@/utils/prismaClient'
import { utcTs } from '@/utils/sqlDates'
import { AL_LLEGAR_SENAL_VENTANA_MS } from '../constants'

/** §3.9: el rechazo al PRENDER sin una caja capaz vista en 7 días (el panel, el MCP y el servicio dicen lo mismo). */
export const MENSAJE_NO_AL_LLEGAR_DEVICE =
  'Ninguna caja puede recibir los pedidos al llegar todavía: actualiza la terminal o el POS y ábrelo con alguien que cobre'

/** Pedir sin caja prendida (§3.9): un aparato que todavía cobra folios con la app vieja (sólo para el aviso; nunca bloquea). */
export type CajaVieja = {
  deviceKey: string
  terminalId: string | null
  nombre: string | null
  app: 'TPV_PAX' | 'TPV_NEXGO' | 'POS' | 'DESCONOCIDA'
  version: string | null
  camino: 'AVISO_TPV' | 'TMS' | 'ACTUALIZADOR_POS' | 'ABRIR_APP_NUEVA'
}

export type TipoDeSenal = 'CAPAZ' | 'SIN_PERMISO' | 'VIEJA'

/** El aviso de cajas viejas trae a lo más 100 APARATOS (los de marca vieja más reciente) y dice si quedaron más (`hayMasViejas`). */
const TOPE_DE_VIEJAS = 100

const COLUMNA: Record<TipoDeSenal, Prisma.Sql> = {
  CAPAZ: Prisma.raw('"ultimaCapazAt"'),
  SIN_PERMISO: Prisma.raw('"ultimaSinPermisoAt"'),
  VIEJA: Prisma.raw('"ultimaViejaAt"'),
}
/** Lo que una caja `CAPAZ` sabe además, cada cosa con su marca. */
const PAGADOS = Prisma.raw('"ultimaCapazPagadosAt"')
const SALIDA = Prisma.raw('"ultimaCapazSalidaAt"')

/**
 * §3.9: anota que la pareja aparato-persona consultó «Por pagar». `at` es la hora en que la petición ENTRÓ al servidor
 * (`llegadaDeLaPeticion`), nunca la de esta escritura. Las marcas sólo avanzan (`GREATEST`, que ignora el NULL): un sondeo viejo que
 * se quedó esperando nunca vuelve a marcar vieja a una caja ya actualizada. La versión (y el aparato) sólo se guardan con la marca más
 * nueva de la pareja. Quien llama atrapa el error: la lista de la caja nunca depende de esto.
 * hz:be9ff982:D1 (Task 3): `pagados: true` (sólo con `CAPAZ`) dice que esa caja además sabe mostrar los pedidos PAGADOS que esperan «Ya llegó»
 * (cabecera `x-online-orders-pagados-al-llegar`): en el MISMO upsert avanza también `ultimaCapazPagadosAt`, con la misma hora y la misma regla.
 * Un `CAPAZ` sin `pagados` no la toca: deja `ultimaCapazAt` por delante y `hayCajaCapazDePagados` deja de contar a esa pareja.
 * hz:a5bfc2b4:D1: `salida: true` hace lo mismo con `ultimaCapazSalidaAt` (cabecera `x-online-orders-salida`), por su lado: ninguna de las
 * dos dice nada de la otra.
 */
export async function anotarSenalDeCaja(
  p: {
    venueId: string
    deviceKey: string
    staffId: string
    tipo: TipoDeSenal
    at: Date
    terminalId?: string | null
    appVersion?: string | null
    pagados?: boolean
    salida?: boolean
  },
  db: Prisma.TransactionClient = prisma,
): Promise<void> {
  const at = utcTs(p.at)
  const capaz = p.tipo === 'CAPAZ'
  const marcas = [COLUMNA[p.tipo], ...(capaz && p.pagados ? [PAGADOS] : []), ...(capaz && p.salida ? [SALIDA] : [])]
  await db.$executeRaw`
    INSERT INTO "OnlineOrderingCajaSignal" AS s ("id", "venueId", "deviceKey", "staffId", ${Prisma.join(marcas)}, "lastSeenAt", "terminalId", "appVersion")
    VALUES (${cuid()}, ${p.venueId}, ${p.deviceKey}, ${p.staffId}, ${Prisma.join(marcas.map(() => at))}, ${at}, ${p.terminalId ?? null}, ${p.appVersion ?? null})
    ON CONFLICT ("venueId", "deviceKey", "staffId") DO UPDATE SET
      ${Prisma.join(marcas.map(c => Prisma.sql`${c} = GREATEST(s.${c}, EXCLUDED.${c})`))},
      "lastSeenAt" = GREATEST(s."lastSeenAt", EXCLUDED."lastSeenAt"),
      "appVersion" = CASE WHEN EXCLUDED."lastSeenAt" >= s."lastSeenAt" THEN EXCLUDED."appVersion" ELSE s."appVersion" END,
      "terminalId" = CASE WHEN EXCLUDED."lastSeenAt" >= s."lastSeenAt" THEN COALESCE(EXCLUDED."terminalId", s."terminalId") ELSE s."terminalId" END`
}

/**
 * §3.9: el `Terminal` del aparato, DENTRO de la sucursal: la TPV por su serial (`x-terminal-serial`), el POS por su `x-device-id`
 * (el `deviceUid` del registro de aparatos). Sin aparato, o registrado en otra sucursal, `null`.
 */
export async function terminalDeLaCaja(
  venueId: string,
  aparato: { serial?: string | null; deviceId?: string | null },
  db: Prisma.TransactionClient = prisma,
): Promise<string | null> {
  const where = aparato.serial
    ? { venueId, serialNumber: { equals: aparato.serial, mode: 'insensitive' as const } }
    : aparato.deviceId
      ? { venueId, deviceUid: aparato.deviceId }
      : null
  if (!where) return null
  return (await db.terminal.findFirst({ where, select: { id: true } }))?.id ?? null
}

/**
 * §3.9 «Caja capaz»: alguna pareja aparato-persona con `ultimaCapazAt` en 7 días, posterior a su `ultimaSinPermisoAt` y posterior a la
 * última señal vieja de ESE aparato (de cualquier persona). Codex C6: todo el filtro va en SQL (`EXISTS`, se detiene en la primera), sin
 * tope antes de filtrar: cien parejas invalidadas nunca esconden a la capaz que sigue vigente.
 */
async function hayCajaCapaz(venueId: string, now: Date, db: Prisma.TransactionClient): Promise<boolean> {
  const [fila] = await db.$queryRaw<{ hay: boolean }[]>`
    SELECT EXISTS (
      SELECT 1 FROM "OnlineOrderingCajaSignal" s
      WHERE s."venueId" = ${venueId}
        AND s."ultimaCapazAt" >= ${utcTs(new Date(now.getTime() - AL_LLEGAR_SENAL_VENTANA_MS))}
        AND (s."ultimaSinPermisoAt" IS NULL OR s."ultimaCapazAt" > s."ultimaSinPermisoAt")
        AND NOT EXISTS (
          SELECT 1 FROM "OnlineOrderingCajaSignal" v
          WHERE v."venueId" = s."venueId" AND v."deviceKey" = s."deviceKey" AND v."ultimaViejaAt" >= s."ultimaCapazAt"
        )
    ) AS "hay"`
  return fila?.hay === true
}

/**
 * hz:be9ff982:D1 (Task 3) «Caja capaz de X» (`marca`: la de pagados o la de salidas): alguna pareja aparato-persona con esa marca en 7 días
 * (la misma ventana que la caja capaz), que sigue siendo su señal más nueva de capaz (`>= ultimaCapazAt`: si después consultó como `CAPAZ`
 * SIN esa cabecera, la app volvió a una versión que no los muestra), posterior a su `ultimaSinPermisoAt` y posterior a la última señal vieja
 * de ESE aparato (de cualquier persona). Fix ronda 1: la versión de la app es del APARATO y el permiso es de la pareja, así que además el
 * último CAPAZ de ese aparato, de cualquier persona, debe traer la marca: si otra persona del mismo aparato consultó después como `CAPAZ`
 * sin la cabecera (su `ultimaCapazAt` va por delante de su propia marca), nadie de ese aparato cuenta hasta que vuelva a reportar con ella.
 * Todo en SQL (`EXISTS`, se detiene en la primera), igual que `hayCajaCapaz`. La marca se escribe en el TEXTO de la consulta (`Prisma.sql`
 * junta los `Prisma.raw`), no como un valor: así la consulta que llega es la misma de siempre, con su columna.
 */
async function hayCajaConMarca(marca: Prisma.Sql, venueId: string, now: Date, db: Prisma.TransactionClient): Promise<boolean> {
  const { strings, values } = Prisma.sql`
    SELECT EXISTS (
      SELECT 1 FROM "OnlineOrderingCajaSignal" s
      WHERE s."venueId" = ${venueId}
        AND s.${marca} >= ${utcTs(new Date(now.getTime() - AL_LLEGAR_SENAL_VENTANA_MS))}
        AND s.${marca} >= s."ultimaCapazAt"
        AND (s."ultimaSinPermisoAt" IS NULL OR s.${marca} > s."ultimaSinPermisoAt")
        AND NOT EXISTS (
          SELECT 1 FROM "OnlineOrderingCajaSignal" v
          WHERE v."venueId" = s."venueId" AND v."deviceKey" = s."deviceKey" AND v."ultimaViejaAt" >= s.${marca}
        )
        AND NOT EXISTS (
          SELECT 1 FROM "OnlineOrderingCajaSignal" c
          WHERE c."venueId" = s."venueId" AND c."deviceKey" = s."deviceKey" AND c."ultimaCapazAt" > s.${marca}
            AND (c.${marca} IS NULL OR c.${marca} < c."ultimaCapazAt")
        )
    ) AS "hay"`
  const [fila] = await db.$queryRaw<{ hay: boolean }[]>(Object.assign([...strings], { raw: strings }), ...values)
  return fila?.hay === true
}

/** Lo leen el interruptor del dueño y lo que decide si la tienda cobra la tarjeta con la caja apagada. */
export const hayCajaCapazDePagados = (venueId: string, now: Date, db: Prisma.TransactionClient = prisma): Promise<boolean> =>
  hayCajaConMarca(PAGADOS, venueId, now, db)

/** Shake al salir (hz:a5bfc2b4:D1): lo lee la oferta. Sin una caja que lo muestre, nadie vería lo pagado hasta su hora: no se ofrece. */
export const hayCajaCapazDeSalidas = (venueId: string, now: Date, db: Prisma.TransactionClient = prisma): Promise<boolean> =>
  hayCajaConMarca(SALIDA, venueId, now, db)

const NEXGO = /nexgo/i
const TPV = new Set(['TPV_ANDROID', 'TPV_IOS'])
const POS = new Set(['POS_ANDROID', 'POS_IOS', 'POS_DESKTOP'])

/**
 * §3.10: qué app es y qué camino la actualiza. La TPV es la que se registró por serial (tipo `TPV_*`); es Nexgo si su marca lo dice o si
 * su versión trae `-nexgo` (toda compilación de Nexgo lo lleva: `nexgo` y `nexgoProd` en el build de la TPV). El POS es el aparato del
 * registro (`POS_*`). Sin aparato reconocible, «abre la app actualizada en esa caja».
 */
function appYCamino(
  deviceKey: string,
  version: string | null,
  t: { type: string; brand: string | null } | undefined,
): Pick<CajaVieja, 'app' | 'camino'> {
  const esNexgo = NEXGO.test(t?.brand ?? '') || /-nexgo(-|$)/i.test(version ?? '')
  if (t && TPV.has(t.type)) return esNexgo ? { app: 'TPV_NEXGO', camino: 'TMS' } : { app: 'TPV_PAX', camino: 'AVISO_TPV' }
  if (t && POS.has(t.type)) return { app: 'POS', camino: 'ACTUALIZADOR_POS' }
  if (!deviceKey.startsWith('staff:') && esNexgo) return { app: 'TPV_NEXGO', camino: 'TMS' }
  return { app: 'DESCONOCIDA', camino: 'ABRIR_APP_NUEVA' }
}

/**
 * §3.9 «Caja vieja» (sólo el aviso F11): un aparato con `ultimaViejaAt` en 7 días, posterior a la última señal NUEVA de ese aparato
 * (capaz o sin permiso, de cualquier persona). La versión y el aparato son los de la pareja con la marca vieja más reciente. Codex C6: se
 * filtra y se agrupa por aparato en SQL y DESPUÉS se topa (uno de más para saber si quedaron otros).
 */
async function cajasViejas(venueId: string, now: Date, db: Prisma.TransactionClient): Promise<{ viejas: CajaVieja[]; hayMas: boolean }> {
  const filas = await db.$queryRaw<{ deviceKey: string; terminalId: string | null; appVersion: string | null }[]>`
    SELECT d."deviceKey", d."terminalId", d."appVersion" FROM (
      SELECT DISTINCT ON (s."deviceKey") s."deviceKey", s."terminalId", s."appVersion", s."ultimaViejaAt"
      FROM "OnlineOrderingCajaSignal" s
      WHERE s."venueId" = ${venueId}
        AND s."ultimaViejaAt" >= ${utcTs(new Date(now.getTime() - AL_LLEGAR_SENAL_VENTANA_MS))}
        AND NOT EXISTS (
          SELECT 1 FROM "OnlineOrderingCajaSignal" n
          WHERE n."venueId" = s."venueId" AND n."deviceKey" = s."deviceKey"
            AND (n."ultimaCapazAt" >= s."ultimaViejaAt" OR n."ultimaSinPermisoAt" >= s."ultimaViejaAt")
        )
      ORDER BY s."deviceKey", s."ultimaViejaAt" DESC, s."id" ASC
    ) d
    ORDER BY d."ultimaViejaAt" DESC, d."deviceKey" ASC
    LIMIT ${TOPE_DE_VIEJAS + 1}`
  const hayMas = filas.length > TOPE_DE_VIEJAS
  const viejas = filas.slice(0, TOPE_DE_VIEJAS)
  if (viejas.length === 0) return { viejas: [], hayMas: false }
  const ids = [...new Set(viejas.map(v => v.terminalId).filter((id): id is string => !!id))]
  const terminales = ids.length
    ? await db.terminal.findMany({
        where: { venueId, id: { in: ids } },
        select: { id: true, name: true, type: true, brand: true },
        take: ids.length,
      })
    : []
  const terminal = new Map(terminales.map(t => [t.id, t]))
  const lista = viejas.map(v => {
    const t = v.terminalId ? terminal.get(v.terminalId) : undefined
    return {
      deviceKey: v.deviceKey,
      terminalId: t?.id ?? null,
      nombre: t?.name ?? null,
      version: v.appVersion ?? null,
      ...appYCamino(v.deviceKey, v.appVersion ?? null, t),
    }
  })
  return { viejas: lista, hayMas }
}

/**
 * §3.9: ¿hay caja capaz? y, sólo si se pide (`conViejas`, la vista de ajustes), el aviso de cajas viejas. La admisión y el interruptor
 * sólo necesitan `hayCapaz`: sin `conViejas`, `viejas` llega vacía y no cuesta ninguna lectura más.
 */
export async function estadoDeCajas(
  venueId: string,
  now: Date,
  db: Prisma.TransactionClient = prisma,
  opts: { conViejas?: boolean } = {},
): Promise<{ hayCapaz: boolean; viejas: CajaVieja[]; hayMasViejas: boolean }> {
  const hayCapaz = await hayCajaCapaz(venueId, now, db)
  const { viejas, hayMas } = opts.conViejas ? await cajasViejas(venueId, now, db) : { viejas: [], hayMas: false }
  return { hayCapaz, viejas, hayMasViejas: hayMas }
}
