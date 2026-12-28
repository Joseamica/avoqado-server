/**
 * «Abrir cajón» sin una venta (hz:e255fb63:D1): el POS lo guarda en su disco, manda la orden al cajón y después sube aquí quién fue.
 *
 * 🔴 Cuando llega, el cajón YA se abrió. Por eso no se rechaza por permiso (una lista vieja, un puesto cambiado mientras no había internet):
 * sería perder justo el registro que el dueño quiere ver. Quien autorizó sale de `PermissionOverride` por la llave de esa apertura.
 */
import type { CashDrawerNoSaleOpen } from '@prisma/client'
import { ForbiddenError } from '@/errors/AppError'
import { llaveDelCajon } from '@/lib/llaveDelCajon'
import type { CajonSinVentaBody } from '@/schemas/mobile/cajonSinVenta.mobile.schema'
import { logAction } from '@/services/dashboard/activity-log.service'
import { horaDelToque, llegadaDeLaPeticion } from '@/services/shared/horaRealDelAparato'
import prisma from '@/utils/prismaClient'

export const PERMISO_ABRIR_CAJON_SIN_VENTA = 'cash-drawer:open-no-sale'

const nombreDe = (s: { firstName: string | null; lastName: string | null }) =>
  `${s.firstName ?? ''} ${s.lastName ?? ''}`.trim() || 'Sin nombre'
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
  const [sesion, declarado, autorizacion] = await Promise.all([
    prisma.staff.findUnique({ where: { id: sesionStaffId }, ...conNombre }),
    apertura.staffId && apertura.staffId !== sesionStaffId
      ? prisma.staffVenue.findUnique({ where: { staffId_venueId: { staffId: apertura.staffId, venueId } }, select: { staff: conNombre } })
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

  const subioOtra = declarado !== null
  // `createMany` con `skipDuplicates`: dos subidas a la vez de la misma apertura dejan una fila, sin choque que atrapar.
  const { count } = await prisma.cashDrawerNoSaleOpen.createMany({
    data: [
      {
        venueId,
        localId,
        staffId: subioOtra ? apertura.staffId! : sesionStaffId,
        staffName: nombreDe(subioOtra ? declarado.staff : sesion),
        authorizedByStaffVenueId: autorizacion?.authorizedById ?? null,
        authorizedByName: autorizo ? nombreDe(autorizo.staff) : null,
        uploadedByStaffId: subioOtra ? sesionStaffId : null,
        uploadedByName: subioOtra ? nombreDe(sesion) : null,
        deviceUid: aparato ?? null,
        result: apertura.result,
        openedAt: horaDelToque(apertura.openedAt) ?? llegadaDeLaPeticion(),
      },
    ],
    skipDuplicates: true,
  })
  const fila = await prisma.cashDrawerNoSaleOpen.findUniqueOrThrow({ where: donde })
  if (count === 1) {
    void logAction({
      staffId: fila.staffId,
      venueId,
      action: 'CASH_DRAWER_OPENED_NO_SALE',
      entity: 'CashDrawerNoSaleOpen',
      entityId: fila.id,
      data: {
        openedAt: fila.openedAt.toISOString(),
        result: fila.result,
        ...(fila.authorizedByName ? { authorizedByName: fila.authorizedByName } : {}),
        ...(fila.uploadedByName ? { uploadedByName: fila.uploadedByName } : {}),
      },
    })
  }
  return { apertura: fila, creada: count === 1 }
}

/** Lo que ve el dueño, la más reciente primero, con el total. */
export async function listarCajonSinVenta(venueId: string, { page, pageSize }: { page: number; pageSize: number }) {
  const [filas, total] = await Promise.all([
    prisma.cashDrawerNoSaleOpen.findMany({
      where: { venueId },
      orderBy: [{ openedAt: 'desc' }, { id: 'desc' }],
      skip: (page - 1) * pageSize,
      take: pageSize,
    }),
    prisma.cashDrawerNoSaleOpen.count({ where: { venueId } }),
  ])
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
      staffId: f.staffId,
      staffName: f.staffName,
      authorizedByName: f.authorizedByName,
      uploadedByName: f.uploadedByName,
      deviceName: (f.deviceUid && nombre.get(f.deviceUid)) || null,
      result: f.result,
    })),
    pagination: { page, pageSize, total, totalPages: Math.ceil(total / pageSize) },
  }
}
