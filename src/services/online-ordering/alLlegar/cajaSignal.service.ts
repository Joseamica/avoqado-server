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

/** ponytail: mira las 100 parejas aparato-persona capaces más recientes; una sucursal real tiene unas cuantas. */
const TOPE_DE_PAREJAS = 100
/** El aviso de cajas viejas lee a lo más 100 parejas viejas (las más recientes); una sucursal real tiene unas cuantas cajas. */
const TOPE_DE_VIEJAS = 100

const COLUMNA: Record<TipoDeSenal, Prisma.Sql> = {
  CAPAZ: Prisma.raw('"ultimaCapazAt"'),
  SIN_PERMISO: Prisma.raw('"ultimaSinPermisoAt"'),
  VIEJA: Prisma.raw('"ultimaViejaAt"'),
}

/**
 * §3.9: anota que la pareja aparato-persona consultó «Por pagar». `at` es la hora en que la petición ENTRÓ al servidor
 * (`llegadaDeLaPeticion`), nunca la de esta escritura. Las marcas sólo avanzan (`GREATEST`, que ignora el NULL): un sondeo viejo que
 * se quedó esperando nunca vuelve a marcar vieja a una caja ya actualizada. La versión (y el aparato) sólo se guardan con la marca más
 * nueva de la pareja. Quien llama atrapa el error: la lista de la caja nunca depende de esto.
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
  },
  db: Prisma.TransactionClient = prisma,
): Promise<void> {
  const col = COLUMNA[p.tipo]
  const at = utcTs(p.at)
  await db.$executeRaw`
    INSERT INTO "OnlineOrderingCajaSignal" AS s ("id", "venueId", "deviceKey", "staffId", ${col}, "lastSeenAt", "terminalId", "appVersion")
    VALUES (${cuid()}, ${p.venueId}, ${p.deviceKey}, ${p.staffId}, ${at}, ${at}, ${p.terminalId ?? null}, ${p.appVersion ?? null})
    ON CONFLICT ("venueId", "deviceKey", "staffId") DO UPDATE SET
      ${col} = GREATEST(s.${col}, EXCLUDED.${col}),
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
 * última señal vieja de ESE aparato (de cualquier persona).
 */
async function hayCajaCapaz(venueId: string, now: Date, db: Prisma.TransactionClient): Promise<boolean> {
  const capaces = await db.onlineOrderingCajaSignal.findMany({
    where: { venueId, ultimaCapazAt: { gte: new Date(now.getTime() - AL_LLEGAR_SENAL_VENTANA_MS) } },
    select: { deviceKey: true, ultimaCapazAt: true, ultimaSinPermisoAt: true },
    orderBy: [{ ultimaCapazAt: 'desc' }, { id: 'asc' }],
    take: TOPE_DE_PAREJAS,
  })
  const conPermiso = capaces.filter(c => c.ultimaCapazAt && (!c.ultimaSinPermisoAt || c.ultimaCapazAt > c.ultimaSinPermisoAt))
  if (conPermiso.length === 0) return false
  const viejas = await db.onlineOrderingCajaSignal.groupBy({
    by: ['deviceKey'],
    where: { venueId, deviceKey: { in: [...new Set(conPermiso.map(c => c.deviceKey))] }, ultimaViejaAt: { not: null } },
    _max: { ultimaViejaAt: true },
  })
  const viejaDe = new Map(viejas.map(v => [v.deviceKey, v._max.ultimaViejaAt]))
  return conPermiso.some(c => {
    const vieja = viejaDe.get(c.deviceKey)
    return !vieja || c.ultimaCapazAt! > vieja
  })
}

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
 * (capaz o sin permiso, de cualquier persona). La versión y el aparato son los de la pareja con la marca vieja más reciente.
 */
async function cajasViejas(venueId: string, now: Date, db: Prisma.TransactionClient): Promise<CajaVieja[]> {
  const filas = await db.onlineOrderingCajaSignal.findMany({
    where: { venueId, ultimaViejaAt: { gte: new Date(now.getTime() - AL_LLEGAR_SENAL_VENTANA_MS) } },
    select: { deviceKey: true, ultimaViejaAt: true, terminalId: true, appVersion: true },
    orderBy: [{ ultimaViejaAt: 'desc' }, { id: 'asc' }],
    take: TOPE_DE_VIEJAS,
  })
  const porAparato = new Map<string, (typeof filas)[number]>()
  for (const f of filas) if (!porAparato.has(f.deviceKey)) porAparato.set(f.deviceKey, f)
  if (porAparato.size === 0) return []
  const nuevas = await db.onlineOrderingCajaSignal.groupBy({
    by: ['deviceKey'],
    where: { venueId, deviceKey: { in: [...porAparato.keys()] } },
    _max: { ultimaCapazAt: true, ultimaSinPermisoAt: true },
  })
  const nuevaDe = new Map(
    nuevas.map(n => [
      n.deviceKey,
      Math.max(n._max.ultimaCapazAt?.getTime() ?? -Infinity, n._max.ultimaSinPermisoAt?.getTime() ?? -Infinity),
    ]),
  )
  const viejas = [...porAparato.values()].filter(f => f.ultimaViejaAt!.getTime() > (nuevaDe.get(f.deviceKey) ?? -Infinity))
  const ids = [...new Set(viejas.map(v => v.terminalId).filter((id): id is string => !!id))]
  const terminales = ids.length
    ? await db.terminal.findMany({
        where: { venueId, id: { in: ids } },
        select: { id: true, name: true, type: true, brand: true },
        take: ids.length,
      })
    : []
  const terminal = new Map(terminales.map(t => [t.id, t]))
  return viejas.map(v => {
    const t = v.terminalId ? terminal.get(v.terminalId) : undefined
    return {
      deviceKey: v.deviceKey,
      terminalId: t?.id ?? null,
      nombre: t?.name ?? null,
      version: v.appVersion ?? null,
      ...appYCamino(v.deviceKey, v.appVersion ?? null, t),
    }
  })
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
): Promise<{ hayCapaz: boolean; viejas: CajaVieja[] }> {
  const hayCapaz = await hayCajaCapaz(venueId, now, db)
  return { hayCapaz, viejas: opts.conViejas ? await cajasViejas(venueId, now, db) : [] }
}
