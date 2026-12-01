/**
 * D13 «C»: las dos salidas del vendedor dado de baja y lo que NO las abre. La regla completa vive contra Postgres real en
 * tests/integration/payments/vendedorDadoDeBaja.integration.test.ts; aquí sólo lo que la base real no deja provocar.
 */
import { validarVendedor } from '@/services/shared/vendedorDadoDeBaja'
import { prismaMock } from '../../../__helpers__/setup'

const activa = (staffId: string) => ({ id: `sv-${staffId}`, staffId, venueId: 'v1', active: true, staff: {} })

describe('validarVendedor (D13)', () => {
  beforeEach(() => {
    prismaMock.staffVenue.findFirst.mockReset()
    prismaMock.activityLog.findFirst.mockReset()
  })

  it('🔴 una caída de la base al validar la sesión sube tal cual: nunca se vuelve el 400 de hoy (Codex r1 #5)', async () => {
    const caida = new Error('Timed out fetching a new connection from the connection pool')
    prismaMock.staffVenue.findFirst
      .mockResolvedValueOnce(null) // la vendedora no está activa
      .mockResolvedValueOnce({ id: 'sv-beto' }) // pero sí dada de baja aquí
      .mockRejectedValueOnce(caida) // y la base cae al validar la sesión
    await expect(validarVendedor('beto', 'v1', undefined, { sesion: 'ana', deLaCola: true })).rejects.toBe(caida)
  })

  it('la vendedora activa pasa como hoy, sin salida', async () => {
    prismaMock.staffVenue.findFirst.mockResolvedValueOnce(activa('beto'))
    await expect(validarVendedor('beto', 'v1', undefined, { sesion: 'ana', deLaCola: true })).resolves.toEqual({
      staffId: 'beto',
      deBaja: null,
    })
  })

  it('una sesión que tampoco vale deja el 400 de hoy (no se inventa a quién ponerle la venta)', async () => {
    prismaMock.staffVenue.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 'sv-beto' }).mockResolvedValueOnce(null)
    await expect(validarVendedor('beto', 'v1', undefined, { sesion: 'ana', deLaCola: true })).rejects.toMatchObject({
      statusCode: 400,
    })
  })

  it('🔴 D7 eliminada para siempre (sin membresía) pero con el rastro del borrado: su venta de la cola queda a nombre de la sesión', async () => {
    prismaMock.staffVenue.findFirst
      .mockResolvedValueOnce(null) // no está activa
      .mockResolvedValueOnce(null) // ni dada de baja: ya no tiene membresía
      .mockResolvedValueOnce(activa('ana')) // la sesión sí vale
    prismaMock.activityLog.findFirst.mockResolvedValueOnce({ id: 'log-1' } as any)

    await expect(validarVendedor('beto', 'v1', undefined, { sesion: 'ana', deLaCola: true })).resolves.toEqual({
      staffId: 'ana',
      deBaja: { staffId: 'ana', caso: 'COLA_A_LA_SESION', vendedor: 'beto' },
    })
    expect(prismaMock.activityLog.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          venueId: 'v1',
          action: 'TEAM_MEMBER_HARD_DELETED',
          data: { path: ['staffId'], equals: 'beto' },
        }),
      }),
    )
  })

  it('D7 sin membresía y SIN rastro del borrado (un id ajeno o inventado): el 400 de hoy', async () => {
    prismaMock.staffVenue.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce(null)
    prismaMock.activityLog.findFirst.mockResolvedValueOnce(null)
    await expect(validarVendedor('beto', 'v1', undefined, { sesion: 'ana', deLaCola: true })).rejects.toMatchObject({
      statusCode: 400,
    })
  })

  it('D7 una venta en vivo nunca consulta el rastro: el 400 de hoy', async () => {
    prismaMock.staffVenue.findFirst.mockResolvedValueOnce(null)
    await expect(validarVendedor('beto', 'v1', undefined, { sesion: 'ana', deLaCola: false })).rejects.toMatchObject({
      statusCode: 400,
    })
    expect(prismaMock.activityLog.findFirst).not.toHaveBeenCalled()
  })

  it('🔴 D7 una caída de la base al buscar el rastro sube tal cual: nunca se vuelve el 400', async () => {
    const caida = new Error('Timed out fetching a new connection from the connection pool')
    prismaMock.staffVenue.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce(null)
    prismaMock.activityLog.findFirst.mockRejectedValueOnce(caida)
    await expect(validarVendedor('beto', 'v1', undefined, { sesion: 'ana', deLaCola: true })).rejects.toBe(caida)
  })

  it('la cuenta a su nombre basta, sin consultar la membresía', async () => {
    prismaMock.staffVenue.findFirst.mockResolvedValueOnce(null)
    await expect(validarVendedor('beto', 'v1', undefined, { sesion: 'ana', deLaCola: false, laCuentaEsSuya: true })).resolves.toEqual({
      staffId: 'beto',
      deBaja: { staffId: 'beto', caso: 'ORDEN_DEL_VENDEDOR', vendedor: 'beto' },
    })
    expect(prismaMock.staffVenue.findFirst).toHaveBeenCalledTimes(1)
  })
})
