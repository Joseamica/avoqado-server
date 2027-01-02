/**
 * Quién recibe el resumen de ventas de cada mañana y de cuáles sucursales, y cómo se apaga. Es una frontera de permisos: lo que sale de
 * aquí se manda por correo, así que ante la duda son MENOS sucursales. El dueño lo recibe sin prenderlo; un administrador, si lo prende.
 */
import { NotificationChannel, NotificationType, type Prisma } from '@prisma/client'
import logger from '@/config/logger'
import { evaluatePermissionList } from '@/lib/permissions'
import { SELECT_FILA_DE_ROL } from '@/lib/permisosDelRol'
import { resolveStaffVenuePermissions } from '@/lib/resolveEffectivePermissions'
import { VENUE_HAS_MONEY_SQL } from '@/services/crm/realVenueSql'
import { sumsLegacyQrPayments } from '@/services/legacy/qrPayments.legacy.service'
import { MODULE_CODES, moduleService } from '@/services/modules/module.service'
import { leerSucursales, sucursalesDelDueno, type SucursalDelPanel } from '@/services/negocios/sucursalesDelDueno'
import prisma from '@/utils/prismaClient'
import { retry, shouldRetryDbConnectionError } from '@/utils/retry'

export type FilaDePreferencia = { type: NotificationType; venueId: string | null; enabled: boolean; channels: NotificationChannel[] }
export type PreferenciaDelResumen = { enabled: boolean; channels: NotificationChannel[] }

export interface Destinatario {
  staffId: string
  email: string
  sucursales: SucursalDelPanel[]
  /** Todas las de este correo son suyas (no sólo las administra). */
  esDuenoDeTodas: boolean
  /** Y son de un solo negocio, del que es dueña: entonces abre su pantalla. La dueña de dos sucursales de un negocio ajeno, no. */
  esSuNegocio: boolean
  /** En las suyas, todo; en las que administra, lo que dé su ficha. */
  puede: (permiso: string, venueId: string) => boolean
  /** En alguna de este correo no se supo qué puede: ahí `puede` dice que no. */
  permisosSinLeer: boolean
}

const RESUMEN = NotificationType.DAILY_SALES_SUMMARY
/**
 * Ningún trabajo ni servicio manda estos tres: si los tres tienen fila sin correo, fue el interruptor «Correo» para todo del panel. Una
 * fila apagada también cuenta: ese interruptor se salta los avisos apagados.
 */
const DEL_INTERRUPTOR_GENERAL: NotificationType[] = [
  NotificationType.SYSTEM_MAINTENANCE,
  NotificationType.HIGH_COMMISSION_ALERT,
  NotificationType.VENUE_APPROVAL_NEEDED,
]

/** La respuesta para UNA sucursal, con todas las filas de la persona. `nacePrendido`: lo que vale si nunca eligió. */
export function preferenciaDelResumen(filas: FilaDePreferencia[], venueId: string, nacePrendido: boolean): PreferenciaDelResumen {
  const suya = filas.find(f => f.type === RESUMEN && f.venueId === venueId)
  // Su único canal es el correo. `[IN_APP]` cuenta como prendido: así nació la fila de quien ya lo recibía.
  if (suya) return { enabled: suya.enabled, channels: suya.channels.length > 0 ? [NotificationChannel.EMAIL] : [] }

  // La baja de la persona, para todas sus sucursales: también las que abra después.
  if (filas.some(f => f.type === RESUMEN && f.venueId === null && !f.enabled)) {
    return { enabled: false, channels: [NotificationChannel.EMAIL] }
  }

  const apagoTodo = DEL_INTERRUPTOR_GENERAL.every(type =>
    filas.some(f => f.type === type && f.venueId === venueId && !(f.enabled && f.channels.includes(NotificationChannel.EMAIL))),
  )
  return { enabled: nacePrendido, channels: apagoTodo ? [] : [NotificationChannel.EMAIL] }
}

export const correoPrendido = (p: PreferenciaDelResumen): boolean => p.enabled && p.channels.length > 0

/** Las fichas de quien puede recibirlo. */
const FICHAS = {
  where: { active: true, role: { in: ['OWNER', 'ADMIN'] } },
  select: { role: true, venueId: true, permissionSetId: true, permissionSet: true, venue: { select: { organizationId: true } } },
  orderBy: { venueId: 'asc' },
} satisfies Prisma.Staff$venuesArgs
type Ficha = Prisma.StaffVenueGetPayload<{ select: (typeof FICHAS)['select'] }>

/** Las suyas, sin las de un negocio donde ya no le queda ficha OWNER: lo quitaron del equipo y su membresía sigue viva. */
async function propiasDe(staffId: string, fichas: Ficha[]): Promise<SucursalDelPanel[]> {
  const negocios = new Set(fichas.filter(f => f.role === 'OWNER').map(f => f.venue.organizationId))
  if (negocios.size === 0) return []
  return (await sucursalesDelDueno(staffId)).filter(s => negocios.has(s.organizationId))
}

/** Los negocios donde el correo no nace prendido: basta una sucursal con marca blanca, como al entrar al panel. */
async function conMarcaBlanca(organizationIds: string[]): Promise<Set<string>> {
  const venues = await prisma.venue.findMany({
    where: { organizationId: { in: organizationIds } },
    select: { id: true, organizationId: true },
  })
  const marcadas = await moduleService.venuesWithModule(
    venues.map(v => v.id),
    MODULE_CODES.WHITE_LABEL_DASHBOARD,
  )
  return new Set(venues.filter(v => marcadas.has(v.id)).map(v => v.organizationId))
}

const leerFilas = (staffIds: string[]) =>
  prisma.notificationPreference.findMany({
    where: { staffId: { in: staffIds }, type: { in: [RESUMEN, ...DEL_INTERRUPTOR_GENERAL] } },
    select: { staffId: true, type: true, venueId: true, enabled: true, channels: true },
  })

/** Lo que la persona eligió para esa sucursal, con la misma regla del correo. No dice si mañana sale: falta que venda. No escribe nada. */
export async function leerPreferenciaDelResumen(staffId: string, venueId: string): Promise<PreferenciaDelResumen> {
  const [persona, filas] = await Promise.all([
    prisma.staff.findUnique({ where: { id: staffId }, select: { venues: FICHAS } }),
    leerFilas([staffId]),
  ])
  const suya = (await propiasDe(staffId, persona?.venues ?? [])).find(s => s.id === venueId)
  const nacePrendido = !!suya && !(await conMarcaBlanca([suya.organizationId])).has(suya.organizationId)
  return preferenciaDelResumen(filas, venueId, nacePrendido)
}

/** Sólo lecturas. Una falla de conexión en una consulta que es para todos dejaría a todos sin correo. */
const conReintento = <T>(leer: () => Promise<T>): Promise<T> =>
  retry(leer, { retries: 2, initialDelay: 1500, shouldRetry: shouldRetryDbConnectionError, context: 'resumenDiario.destinatarios' })

/** A quién le toca el correo de hoy. Con `soloVenueId`, sólo quien recibe esa sucursal, y sólo con ella. */
export async function destinatariosDelResumen(soloVenueId?: string): Promise<Destinatario[]> {
  const personas = await conReintento(() =>
    prisma.staff.findMany({
      where: {
        active: true,
        email: { not: '' },
        // Quien puede recibir una sucursal tiene ficha en ella o en otra del mismo negocio.
        venues: { some: { ...FICHAS.where, ...(soloVenueId && { venue: { organization: { venues: { some: { id: soloVenueId } } } } }) } },
      },
      select: {
        id: true,
        email: true,
        venues: FICHAS,
        organizations: { where: { role: 'OWNER', isActive: true, leftAt: null }, select: { organizationId: true } },
      },
      orderBy: { id: 'asc' },
    }),
  )

  const leidas: ((typeof personas)[number] & { propias: SucursalDelPanel[] })[] = []
  for (const persona of personas) {
    try {
      leidas.push({ ...persona, propias: await conReintento(() => propiasDe(persona.id, persona.venues)) })
    } catch (error) {
      // Sin saber cuáles son suyas no se le manda una lista a medias.
      logger.error('📧 [RESUMEN] No se pudieron leer las sucursales de una persona: hoy no recibe el correo', {
        staffId: persona.id,
        error,
      })
    }
  }

  const idsDeFicha = [...new Set(leidas.flatMap(p => p.venues.map(f => f.venueId)))]
  const deFicha = new Map((await conReintento(() => leerSucursales({ id: { in: idsDeFicha } }))).map(s => [s.id, s]))
  const propias = leidas.flatMap(p => p.propias)
  const ids = [...new Set([...deFicha.keys(), ...propias.map(s => s.id)])]
  const [filas, marcaBlanca, conDinero] = await conReintento(() =>
    Promise.all([
      leerFilas(leidas.map(p => p.id)),
      conMarcaBlanca([...new Set(propias.map(s => s.organizationId))]),
      prisma.$queryRaw<{ id: string }[]>`SELECT v."id" FROM "Venue" v WHERE v."id" = ANY(${ids}::text[]) AND ${VENUE_HAS_MONEY_SQL}`,
    ]),
  )
  // Aparte: sólo decide qué ve en «Para revisar» quien no es dueño. Si falla, su correo sale y dice que no se pudo revisar.
  const puestos = await conReintento(() =>
    prisma.venueRolePermission.findMany({
      where: { venueId: { in: idsDeFicha }, role: FICHAS.where.role },
      select: { venueId: true, role: true, ...SELECT_FILA_DE_ROL },
    }),
  ).catch(error => {
    logger.error('📧 [RESUMEN] No se pudieron leer los permisos de los puestos: a quien administra se le dice que no se pudo revisar', {
      error,
    })
    return null
  })
  const yaVendieron = new Set(conDinero.map(v => v.id))
  const puestoDe = puestos && new Map(puestos.map(p => [`${p.venueId}:${p.role}`, p]))
  const filasDe = new Map<string, FilaDePreferencia[]>()
  for (const fila of filas) filasDe.set(fila.staffId, [...(filasDe.get(fila.staffId) ?? []), fila])

  const leToca = (s: SucursalDelPanel) =>
    (s.status === 'ACTIVE' || s.status === 'TRIAL') &&
    (yaVendieron.has(s.id) || sumsLegacyQrPayments(s.id)) &&
    (!soloVenueId || s.id === soloVenueId)

  return leidas.flatMap(({ id: staffId, email, venues, propias, organizations }) => {
    const suyas = new Set(propias.map(s => s.id))
    const otras = venues.flatMap(f => (suyas.has(f.venueId) ? [] : (deFicha.get(f.venueId) ?? [])))
    const sucursales = [...propias, ...otras].filter(s => {
      const nacePrendido = suyas.has(s.id) && !marcaBlanca.has(s.organizationId)
      return leToca(s) && correoPrendido(preferenciaDelResumen(filasDe.get(staffId) ?? [], s.id, nacePrendido))
    })
    if (sucursales.length === 0) return []
    // Con Conjunto de Permisos no hace falta su puesto. Sin los dos no se adivina con la lista de fábrica: el dueño pudo quitarle algo.
    const conocidas = new Map(venues.filter(f => puestoDe || f.permissionSet).map(f => [f.venueId, f]))
    const puede: Destinatario['puede'] = (permiso, id) => {
      const ficha = conocidas.get(id)
      if (suyas.has(id) || !ficha) return suyas.has(id)
      return evaluatePermissionList(resolveStaffVenuePermissions(ficha, puestoDe?.get(`${id}:${ficha.role}`)), permiso)
    }
    return [
      {
        staffId,
        email,
        sucursales,
        esDuenoDeTodas: sucursales.every(s => suyas.has(s.id)),
        esSuNegocio: organizations.some(o => sucursales.every(s => s.organizationId === o.organizationId)),
        puede,
        permisosSinLeer: sucursales.some(s => !suyas.has(s.id) && !conocidas.has(s.id)),
      },
    ]
  })
}

/** La baja de un toque: de la persona, no de una sucursal. `yaEstaba`: ya existía y ninguna sucursal suya seguía prendida. */
export async function apagarResumenDiario(staffId: string): Promise<{ yaEstaba: boolean }> {
  return prisma.$transaction(async tx => {
    // La llave única de la tabla no cuida las filas sin sucursal (NULL no choca con NULL): dos toques a la vez dejarían dos bajas.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`resumen-diario:${staffId}`}))`
    const { count: prendidas } = await tx.notificationPreference.updateMany({
      where: { staffId, type: RESUMEN, enabled: true },
      data: { enabled: false },
    })
    const baja = await tx.notificationPreference.findFirst({ where: { staffId, type: RESUMEN, venueId: null }, select: { id: true } })
    if (!baja) {
      await tx.notificationPreference.create({
        data: { staffId, venueId: null, type: RESUMEN, enabled: false, channels: [NotificationChannel.EMAIL] },
      })
    }
    return { yaEstaba: !!baja && prendidas === 0 }
  })
}
