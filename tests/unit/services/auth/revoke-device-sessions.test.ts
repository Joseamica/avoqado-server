/**
 * «Sacar esta tablet»: cerrar las sesiones abiertas en UN aparato.
 *
 * El caso real: una tablet se pierde o se la lleva alguien que ya no trabaja ahí. Hoy el dueño
 * puede cerrar la sesión de una PERSONA («cerrar sesión en todos mis dispositivos») pero no la de
 * un APARATO — y el aparato es justo lo que se pierde. Peor: cerrar por persona echa a esa persona
 * de su propio teléfono, que no tiene nada que ver.
 */
jest.mock('../../../../src/utils/prismaClient')
jest.mock('@/services/auth/sessionCache')

import prisma from '../../../../src/utils/prismaClient'
import { invalidateSession } from '@/services/auth/sessionCache'
import { revokeSessionsForDevice } from '@/services/auth/session.service'

const mockPrisma = prisma as any

describe('revokeSessionsForDevice', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockPrisma.session = {
      findMany: jest.fn(),
      updateManyAndReturn: jest.fn().mockResolvedValue([{ id: 'sess_a' }, { id: 'sess_b' }]),
    }
    mockPrisma.$queryRaw = jest.fn().mockResolvedValue([])
    mockPrisma.$transaction = jest.fn((trabajo: any) => trabajo(mockPrisma))
    mockPrisma.terminal = { updateMany: jest.fn().mockResolvedValue({ count: 1 }) }
  })

  it('🔴 hz:45c542ef:D1 · desactiva el lector de huellas de esa caja en esa sucursal, aunque no tuviera sesiones abiertas', async () => {
    // El DUEÑO saca la tablet robada → sin esto, quien la tenga con otra cuenta seguiría recibiendo las huellas de la sucursal.
    mockPrisma.session.updateManyAndReturn.mockResolvedValue([])

    await revokeSessionsForDevice({ venueId: 'v1', deviceId: 'tablet-caja', reason: 'device_removed' })

    expect(mockPrisma.terminal.updateMany).toHaveBeenCalledWith({
      where: { venueId: 'v1', deviceUid: 'tablet-caja', dactilarActivadaAt: { not: null } },
      // También el hash del secreto de la caja (revisión final #2): el secreto viejo ya no sirve.
      data: { dactilarActivadaAt: null, dactilarActivadaPorStaffVenueId: null, dactilarSecretoHash: null },
    })
    // El cierre escribe la sesión ANTES que la caja (el orden único: … → Session → Terminal → …; Codex código r2 #1).
    expect(mockPrisma.session.updateManyAndReturn.mock.invocationCallOrder[0]).toBeLessThan(
      mockPrisma.terminal.updateMany.mock.invocationCallOrder[0],
    )
    // Dentro de la transacción, con el candado del aparato ya tomado.
    expect(mockPrisma.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(mockPrisma.terminal.updateMany.mock.invocationCallOrder[0])
  })

  it('cierra sólo las sesiones VIVAS de ESE aparato que nacieron en ESE negocio o recibieron llave de él', async () => {
    await revokeSessionsForDevice({ venueId: 'v1', deviceId: 'tablet-caja', reason: 'device_removed' })

    expect(mockPrisma.session.updateManyAndReturn).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          deviceId: 'tablet-caja',
          revokedAt: null,
          OR: [{ venueId: 'v1' }, { venuesConLlave: { has: 'v1' } }],
        },
        select: { id: true, pendienteDeUso: true, parentSessionId: true },
      }),
    )
  })

  it('🔴 INVALIDA la caché de cada sesión — si no, siguen sirviendo hasta 60 s', async () => {
    // Mismo defecto que se midió en vivo con el cambio de usuario: revocar escribe en la base,
    // pero el middleware pregunta a una caché de 60 s. Sacar una tablet robada y que siga
    // cobrando un minuto es exactamente lo que no puede pasar.
    await revokeSessionsForDevice({ venueId: 'v1', deviceId: 'tablet-caja', reason: 'device_removed' })

    expect(invalidateSession).toHaveBeenCalledWith('sess_a', 'device_removed')
    expect(invalidateSession).toHaveBeenCalledWith('sess_b', 'device_removed')
  })

  it('🔴 hz:5e806e4b:D7 · publica SÓLO lo que cerró ESTA llamada: una sesión que cerró un relevo no cambia de motivo', async () => {
    // El caso: el DUEÑO toca «Sacar aparato» justo cuando la CAJERA B releva a la CAJERA A. El relevo
    // cierra A con «switch_user»; el UPDATE de «Sacar aparato» ya no la alcanza (revokedAt no es null).
    // Si aun así se publicara A con «device_removed», la caché dejaría de decir «fue un relevo» y la
    // tablet sacaría a B a «Iniciar sesión». Lo que se publica son las filas que devolvió ESTE UPDATE.
    mockPrisma.session.updateManyAndReturn.mockResolvedValue([{ id: 'sess_b' }])

    await revokeSessionsForDevice({ venueId: 'v1', deviceId: 'tablet-caja', reason: 'device_removed' })

    expect(invalidateSession).toHaveBeenCalledTimes(1)
    expect(invalidateSession).toHaveBeenCalledWith('sess_b', 'device_removed')
  })

  it('🔴 Codex código r1 #1 · no hay una segunda lectura que pueda fallar DESPUÉS del cierre y dejar la llave viva en la caché', async () => {
    // Antes: UPDATE y luego un findMany de lo cerrado. Si esa lectura fallaba, el cierre ya estaba guardado, la caché
    // seguía diciendo «viva» hasta 60 s y el reintento contestaba 0 sin arreglarla. Ahora los ids salen del MISMO UPDATE.
    mockPrisma.session.findMany.mockRejectedValue(new Error('se cayó la base'))

    const n = await revokeSessionsForDevice({ venueId: 'v1', deviceId: 'tablet-caja', reason: 'device_removed' })

    expect(n).toBe(2)
    expect(mockPrisma.session.findMany).not.toHaveBeenCalled()
    expect(invalidateSession).toHaveBeenCalledWith('sess_a', 'device_removed')
    expect(invalidateSession).toHaveBeenCalledWith('sess_b', 'device_removed')
  })

  it('🔴 hz:4e87da3e:D6 · cierra con el candado del aparato tomado ANTES, el mismo que toma el relevo por PIN', async () => {
    // El caso: la CAJERA B teclea su PIN → el relevo cierra a A → ⚠️ justo ahí el DUEÑO toca «Sacar aparato» → sin candado no
    // encontraba nada vivo y la sesión de B nacía viva. Con el candado, uno espera al otro.
    await revokeSessionsForDevice({ venueId: 'v1', deviceId: 'tablet-caja', reason: 'device_removed' })

    expect(mockPrisma.$transaction).toHaveBeenCalledTimes(1)
    const candado = mockPrisma.$queryRaw.mock.calls[0]
    expect(candado[0].join('?')).toContain('pg_advisory_xact_lock')
    expect(candado).toContain('sesiones-del-aparato:tablet-caja')
    expect(mockPrisma.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
      mockPrisma.session.updateManyAndReturn.mock.invocationCallOrder[0],
    )
  })

  it('🔴 un aparato sin id NO revoca nada — nunca alcanza a las sesiones sin aparato', async () => {
    const n = await revokeSessionsForDevice({ venueId: 'v1', deviceId: '', reason: 'device_removed' })

    expect(n).toBe(0)
    expect(mockPrisma.session.updateManyAndReturn).not.toHaveBeenCalled()
  })

  it('devuelve cuántas cerró, para poder decírselo al dueño', async () => {
    const n = await revokeSessionsForDevice({ venueId: 'v1', deviceId: 'tablet-caja', reason: 'device_removed' })

    expect(n).toBe(2)
  })

  it('un aparato sin sesiones abiertas no es un error: cierra cero', async () => {
    mockPrisma.session.updateManyAndReturn.mockResolvedValue([])

    const n = await revokeSessionsForDevice({ venueId: 'v1', deviceId: 'tablet-fria', reason: 'device_removed' })

    expect(n).toBe(0)
    expect(invalidateSession).not.toHaveBeenCalled()
  })

  it('🔴 hz:4e87da3e:D2 Codex código r1 #1 · si cierra una sesión de relevo PENDIENTE, cierra también la de quien salía en ESE aparato', async () => {
    // El caso: ANA entró con contraseña en la sucursal X y se cambió a la Y. BETO teclea su PIN en Y (su sesión nace pendiente y la
    // de ANA sigue viva, anotada en X) → ⚠️ el DUEÑO toca «Sacar aparato» en Y. Antes de D2 la de ANA ya estaba cerrada por el PIN;
    // ahora hay que cerrarla aquí, o si la respuesta del PIN se perdió ANA seguiría usando el POS en Y.
    mockPrisma.session.updateManyAndReturn
      .mockResolvedValueOnce([{ id: 'sess_beto', pendienteDeUso: true, parentSessionId: 'sess_ana' }])
      .mockResolvedValueOnce([{ id: 'sess_ana' }])

    const n = await revokeSessionsForDevice({ venueId: 'v-y', deviceId: 'tablet-caja', reason: 'device_removed' })

    expect(n).toBe(2)
    expect(mockPrisma.session.updateManyAndReturn).toHaveBeenNthCalledWith(2, {
      where: { id: { in: ['sess_ana'] }, deviceId: 'tablet-caja', revokedAt: null },
      data: { revokedAt: expect.any(Date), revokedReason: 'device_removed' },
      select: { id: true },
    })
    expect(invalidateSession).toHaveBeenCalledWith('sess_ana', 'device_removed')
  })

  it('una sesión ya usada (no pendiente) no arrastra a su sesión de origen', async () => {
    mockPrisma.session.updateManyAndReturn.mockResolvedValueOnce([{ id: 'sess_beto', pendienteDeUso: false, parentSessionId: 'sess_ana' }])

    await revokeSessionsForDevice({ venueId: 'v1', deviceId: 'tablet-caja', reason: 'device_removed' })

    expect(mockPrisma.session.updateManyAndReturn).toHaveBeenCalledTimes(1)
  })
})
