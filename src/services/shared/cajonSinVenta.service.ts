/**
 * «Abrir cajón» sin una venta (hz:e255fb63:D1): el POS lo guarda en su disco, manda la orden al cajón y sube aquí quién lo tocó y cuándo.
 * No sabe si la impresora contestó ni si el cajón se abrió, a propósito (founder, 28-dic: «A»; docs/decisiones-de-producto/precedentes.md).
 *
 * 🔴 Cuando llega, alguien YA lo tocó. Por eso no se rechaza por permiso (una lista vieja, un puesto cambiado mientras no había internet):
 * sería perder justo el registro que el dueño quiere ver. Quien autorizó sale de `PermissionOverride` por la llave de esa apertura.
 */
import type { CashDrawerNoSaleOpen } from '@prisma/client'
import { ForbiddenError } from '@/errors/AppError'
import { llaveDelCajon } from '@/lib/llaveDelCajon'
import type { CajonSinVentaBody } from '@/schemas/mobile/cajonSinVenta.mobile.schema'
import { logAction } from '@/services/dashboard/activity-log.service'
import { getContext } from '@/observability/executionContext'
import { horaDelToque, llegadaDeLaPeticion } from '@/services/shared/horaRealDelAparato'
import prisma from '@/utils/prismaClient'

export const PERMISO_ABRIR_CAJON_SIN_VENTA = 'cash-drawer:open-no-sale'

const nombreDe = (s: { firstName: string | null; lastName: string | null }) =>
  `${s.firstName ?? ''} ${s.lastName ?? ''}`.trim() || 'Sin nombre'
/** Su ficha se eliminó antes de que esto llegara, o nunca fue de aquí: no se le carga a quien lo sube. */
const YA_NO_ESTA = 'Alguien que ya no está en el equipo'

/** Un aparato guardado sin internet sube hasta tres meses después; más atrás no es una espera, es un reloj reiniciado. */
const ESPERA_MAXIMA_MS = 90 * 24 * 60 * 60_000

/**
 * La hora del toque. Lo que esperó más de los 7 días de `horaDelToque` conserva su fecha: aquí no mueve dinero ni cortes, y ponerle la de
 * llegada mandaría al dueño a buscar en el día equivocado. Si no es creíble va la de llegada, dicho.
 */
function cuandoSeAbrio(openedAt: string): { openedAt: Date; openedAtIsArrival: boolean } {
  const llegada = llegadaDeLaPeticion()
  const espera = (getContext()?.relojDelAparato ?? llegada.getTime()) - new Date(openedAt).getTime()
  const hora = horaDelToque(openedAt) ?? (espera >= 0 && espera < ESPERA_MAXIMA_MS ? new Date(llegada.getTime() - espera) : null)
  return { openedAt: hora ?? llegada, openedAtIsArrival: hora === null }
}

const conNombre = { select: { firstName: true, lastName: true } } as const

export async function registrarCajonSinVenta(params: {
  venueId: string
  /** La persona de la sesión que sube. */
  sesionStaffId: string
  aparato?: string
  apertura: CajonSinVentaBody
}): Promise<{ apertura: CashDrawerNoSaleOpen; creada: boolean }> {
  const { venueId, sesionStaffId, aparato, apertura } = params
  const localId = apertura.localId.toLowerCase()
  const donde = { venueId_localId: { venueId, localId } }

  const ya = await prisma.cashDrawerNoSaleOpen.findUnique({ where: donde })
  if (ya) return { apertura: ya, creada: false }

  // Sin mirar `active`: a quien dieron de baja antes de que volviera internet también le toca su apertura.
  const subioOtra = !!apertura.staffId && apertura.staffId !== sesionStaffId
  const [sesion, declarado, autorizacion] = await Promise.all([
    prisma.staff.findUnique({ where: { id: sesionStaffId }, ...conNombre }),
    subioOtra
      ? prisma.staffVenue.findUnique({ where: { staffId_venueId: { staffId: apertura.staffId!, venueId } }, select: { staff: conNombre } })
      : null,
    prisma.permissionOverride.findFirst({
      where: { venueId, permission: PERMISO_ABRIR_CAJON_SIN_VENTA, operationKey: llaveDelCajon(localId) },
      orderBy: { createdAt: 'desc' },
      select: { authorizedById: true },
    }),
  ])
  if (!sesion) throw new ForbiddenError('Tu usuario ya no existe. Vuelve a entrar.')
  const autorizo = autorizacion
    ? await prisma.staffVenue.findUnique({ where: { id: autorizacion.authorizedById }, select: { staff: conNombre } })
    : null

  // `createMany` con `skipDuplicates`: dos subidas a la vez de la misma apertura dejan una fila, sin choque que atrapar.
  const { count } = await prisma.cashDrawerNoSaleOpen.createMany({
    data: [
      {
        venueId,
        localId,
        staffId: subioOtra ? apertura.staffId! : sesionStaffId,
        staffName: !subioOtra ? nombreDe(sesion) : declarado ? nombreDe(declarado.staff) : YA_NO_ESTA,
        authorizedByStaffVenueId: autorizacion?.authorizedById ?? null,
        authorizedByName: autorizo ? nombreDe(autorizo.staff) : autorizacion ? YA_NO_ESTA : null,
        uploadedByStaffId: subioOtra ? sesionStaffId : null,
        uploadedByName: subioOtra ? nombreDe(sesion) : null,
        deviceUid: aparato ?? null,
        ...cuandoSeAbrio(apertura.openedAt),
      },
    ],
    skipDuplicates: true,
  })
  const fila = await prisma.cashDrawerNoSaleOpen.findUniqueOrThrow({ where: donde })
  if (count === 1) {
    void logAction({
      // Sin ficha no hay a quién ligarlo: el nombre va en `data`, nunca a cargo de quien lo subió.
      staffId: fila.staffName === YA_NO_ESTA ? null : fila.staffId,
      venueId,
      action: 'CASH_DRAWER_OPENED_NO_SALE',
      entity: 'CashDrawerNoSaleOpen',
      entityId: fila.id,
      data: {
        [fila.openedAtIsArrival ? 'receivedAt' : 'openedAt']: fila.openedAt.toISOString(),
        // Siempre: si eliminan su ficha después, la bitácora pierde la liga y diría «Sistema» (Codex r3 #4).
        staffName: fila.staffName,
        ...(fila.authorizedByName ? { authorizedByName: fila.authorizedByName } : {}),
        ...(fila.uploadedByName ? { uploadedByName: fila.uploadedByName } : {}),
      },
    })
  }
  return { apertura: fila, creada: count === 1 }
}

/** Lo que ve el dueño, la más reciente primero, con el total. */
export async function listarCajonSinVenta(venueId: string, { page, pageSize }: { page: number; pageSize: number }) {
  // Una sola foto de la base: que el total y los renglones no se contradigan si llega una justo entonces.
  const [filas, total] = await prisma.$transaction(
    [
      prisma.cashDrawerNoSaleOpen.findMany({
        where: { venueId },
        orderBy: [{ openedAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
      prisma.cashDrawerNoSaleOpen.count({ where: { venueId } }),
    ],
    { isolationLevel: 'RepeatableRead' },
  )
  const uids = [...new Set(filas.flatMap(f => (f.deviceUid ? [f.deviceUid] : [])))]
  const aparatos = uids.length
    ? await prisma.terminal.findMany({
        where: { venueId, deviceUid: { in: uids } },
        select: { deviceUid: true, name: true },
        distinct: ['deviceUid'],
        take: uids.length,
      })
    : []
  const nombre = new Map(aparatos.map(a => [a.deviceUid, a.name]))
  return {
    opens: filas.map(f => ({
      id: f.id,
      openedAt: f.openedAt.toISOString(),
      /** `true`: la hora del aparato no era creíble y `openedAt` es cuando llegó. */
      openedAtIsArrival: f.openedAtIsArrival,
      /** Cuándo llegó al SERVIDOR: el panel lo dice si tardó. */
      receivedAt: f.createdAt.toISOString(),
      staffId: f.staffId,
      staffName: f.staffName,
      authorizedByName: f.authorizedByName,
      uploadedByName: f.uploadedByName,
      deviceName: (f.deviceUid && nombre.get(f.deviceUid)) || null,
    })),
    pagination: { page, pageSize, total, totalPages: Math.ceil(total / pageSize) },
  }
}
