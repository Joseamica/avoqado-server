/**
 * hz:5e806e4b:D7 (B′) · el motivo de un cierre sobrevive a un segundo cierre de la misma sesión.
 *
 * El caso real, en una tablet de mostrador:
 *   CAJERA B teclea su PIN en «Cambiar usuario» → el SERVIDOR cierra la sesión de la CAJERA A con `switch_user`
 *   → al mismo tiempo el DUEÑO toca «Sacar aparato» en el panel
 *   → ⚠️ si «Sacar aparato» publicara su lápida sobre la sesión de A (que ya no cerró: la cerró el relevo), la caché
 *     diría «device_removed» y el SERVIDOR dejaría de decir «fue un relevo»: la tablet sacaría a B a «Iniciar sesión».
 *
 * Caché y servicio REALES; sólo la base es de mentira (el mock global de Prisma).
 */
jest.mock('@/communication/sockets/managers/socketManager', () => ({ __esModule: true, default: { disconnectBySession: jest.fn() } }))

import prisma from '@/utils/prismaClient'
import { revokeSessionsForDevice } from '@/services/auth/session.service'
import { estadoDeSesionCached, invalidateSession, _limpiarCacheDeSesiones } from '@/services/auth/sessionCache'

const db = prisma as any

beforeEach(() => {
  _limpiarCacheDeSesiones()
  db.session.findUnique.mockReset()
  db.session.findMany.mockReset()
  db.session.updateMany.mockReset()
  db.session.updateManyAndReturn.mockReset()
})

it('🔴 «Sacar aparato» después de un relevo: la sesión de A sigue diciendo «switch_user»; la de B, «device_removed»', async () => {
  // 1. El relevo ganó el cierre de A y publica su lápida (lo que hace `switchUserByPin` tras su CAS).
  await invalidateSession('ses_a', 'switch_user')

  // 2. «Sacar aparato»: su UPDATE sólo alcanza a B (A ya tenía revokedAt) y devuelve lo que cerró ELLA.
  db.session.updateManyAndReturn.mockResolvedValue([{ id: 'ses_b' }])
  await revokeSessionsForDevice({ venueId: 'v1', deviceId: 'tablet-caja', reason: 'device_removed_from_dashboard' })

  // 3. Las consultas tardías de A siguen oyendo «fue un relevo»; las de B, el cierre de hoy. Ninguna pregunta a la base.
  await expect(estadoDeSesionCached('ses_a')).resolves.toEqual({ viva: false, motivo: 'switch_user' })
  await expect(estadoDeSesionCached('ses_b')).resolves.toEqual({ viva: false, motivo: 'device_removed_from_dashboard' })
  expect(db.session.findUnique).not.toHaveBeenCalled()
})

it('pasado el minuto de la caché, el relleno desde la base trae el motivo que quedó escrito en la fila', async () => {
  db.session.findUnique.mockResolvedValue({ revokedAt: new Date(), revokedReason: 'switch_user' })

  await expect(estadoDeSesionCached('ses_a')).resolves.toEqual({ viva: false, motivo: 'switch_user' })
  expect(db.session.findUnique).toHaveBeenCalledTimes(1)
  expect(db.session.findUnique).toHaveBeenCalledWith({
    where: { id: 'ses_a' },
    select: { revokedAt: true, revokedReason: true, pendienteDeUso: true },
  })
})
