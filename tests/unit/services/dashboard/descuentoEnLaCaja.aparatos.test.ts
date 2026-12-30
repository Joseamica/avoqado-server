/**
 * hz:3d4be3d8:D3 · Qué aparatos del negocio ya ponen solo un descuento. Lo lee el dueño bajo «Caja» en el panel y en el asistente: decir
 * que una caja ya lo hace cuando no lo sabemos es prometer un descuento que no va a entrar.
 */
import logger from '@/config/logger'
import { aparatosQuePonenSoloElDescuento } from '@/services/dashboard/descuentoEnLaCaja/aparatos.service'
import { prismaMock } from '../../../__helpers__/setup'

const MINIMA = { AUTO_DISCOUNT_MIN_POS_ANDROID_VERSION: '2.26.0', AUTO_DISCOUNT_MIN_TPV_ANDROID_VERSION: '2.25.4' }
const aparato = (name: string, type: string, version: string | null, brand: string | null = null) => ({ name, type, version, brand })
const hay = (...filas: ReturnType<typeof aparato>[]) => prismaMock.terminal.findMany.mockResolvedValue(filas as never)

describe('aparatosQuePonenSoloElDescuento', () => {
  beforeEach(() => jest.mocked(logger.warn).mockClear())

  it('cuenta la tableta y la PC (`POS_ANDROID`) con la versión mínima o una mayor', async () => {
    hay(
      aparato('Barra', 'POS_ANDROID', '2.26.0'),
      aparato('PC', 'POS_ANDROID', '2.27.1-escritorio'),
      aparato('Salón', 'POS_ANDROID', '10.0.0'),
    )
    expect(await aparatosQuePonenSoloElDescuento('v1', MINIMA)).toEqual({ supporting: 3, notSupporting: [] })
  })

  it('🔴 una versión anterior, sin número o desconocida no cuenta, y sale con lo que reporta', async () => {
    hay(
      aparato('Vieja', 'POS_ANDROID', '2.25.99', 'sunmi'), // una marca que no es de terminal se deja tal cual
      aparato('Rara', 'POS_ANDROID', 'dev'),
      aparato('Muda', 'POS_ANDROID', null),
    )
    expect(await aparatosQuePonenSoloElDescuento('v1', MINIMA)).toEqual({
      supporting: 0,
      notSupporting: [
        { name: 'Vieja', platform: 'POS_ANDROID', brand: 'sunmi', appVersion: '2.25.99' },
        { name: 'Rara', platform: 'POS_ANDROID', brand: null, appVersion: 'dev' },
        { name: 'Muda', platform: 'POS_ANDROID', brand: null, appVersion: null },
      ],
    })
  })

  // hz:2eb4740a:D13: PAX y Nexgo salen de la misma versión, así que aquí no se mira la marca.
  it('la terminal cuenta desde SU versión, sea PAX o Nexgo; una anterior sale con su marca', async () => {
    hay(
      aparato('T1', 'TPV_ANDROID', '2.25.4', 'PAX'),
      aparato('T2', 'TPV_ANDROID', '2.25.4-nexgo-prod', 'nexgo'),
      aparato('T3', 'TPV_ANDROID', '2.25.3', 'nexgo'),
      aparato('T4', 'TPV_ANDROID', null),
    )
    const r = await aparatosQuePonenSoloElDescuento('v1', MINIMA)
    expect([r.supporting, r.notSupporting.map(a => [a.name, a.brand])]).toEqual([
      2,
      [
        ['T3', 'NEXGO'], // el panel dice cuál es: la marca con las mayúsculas de siempre
        ['T4', null],
      ],
    ])
  })

  it('🔴 los iPad y la app de escritorio vieja no lo hacen, por alta que sea su versión', async () => {
    hay(aparato('T2', 'TPV_IOS', '99.0.0'), aparato('iPad', 'POS_IOS', '99.0.0'), aparato('Vieja de escritorio', 'POS_DESKTOP', '99.0.0'))
    const r = await aparatosQuePonenSoloElDescuento('v1', MINIMA)
    expect(r.supporting).toBe(0)
    expect(r.notSupporting.map(a => a.platform)).toEqual(['TPV_IOS', 'POS_IOS', 'POS_DESKTOP'])
  })

  it('🔴 sin variables: la caja desde la 2.25.88 y la terminal desde la 2.25.4, las primeras que lo traen; las de antes no', async () => {
    hay(
      aparato('Caja al día', 'POS_ANDROID', '2.25.88'),
      aparato('Caja de antes', 'POS_ANDROID', '2.25.87'),
      aparato('Terminal al día', 'TPV_ANDROID', '2.25.4'),
      aparato('Terminal de antes', 'TPV_ANDROID', '2.25.3'),
    )
    const r = await aparatosQuePonenSoloElDescuento('v1', {})
    expect([r.supporting, r.notSupporting.map(a => a.name)]).toEqual([2, ['Caja de antes', 'Terminal de antes']])
    expect(logger.warn).not.toHaveBeenCalled()
  })

  // `2,26,0` se leía como 2.0.0: un dedazo en la variable prendía la función en todas las cajas.
  it.each(['', '2,26,0', '2.26', 'v2.26.0'])('🔴 un mínimo mal escrito (%j) no prende nada y avisa una sola vez', async valor => {
    hay(aparato('Barra', 'POS_ANDROID', '99.0.0'), aparato('PC', 'POS_ANDROID', '99.0.0-escritorio'))
    expect((await aparatosQuePonenSoloElDescuento('v1', { AUTO_DISCOUNT_MIN_POS_ANDROID_VERSION: valor })).supporting).toBe(0)
    expect(logger.warn).toHaveBeenCalledTimes(1)
  })

  it('🔴 la variable de las terminales mal escrita las apaga sólo a ellas', async () => {
    hay(aparato('Barra', 'POS_ANDROID', '2.26.0'), aparato('T1', 'TPV_ANDROID', '99.0.0'))
    const r = await aparatosQuePonenSoloElDescuento('v1', { ...MINIMA, AUTO_DISCOUNT_MIN_TPV_ANDROID_VERSION: '2,25,4' })
    expect([r.supporting, r.notSupporting.map(a => a.name)]).toEqual([1, ['T1']])
    expect(logger.warn).toHaveBeenCalledTimes(1)
  })

  it('con espacios alrededor sí vale, y no avisa', async () => {
    hay(aparato('Barra', 'POS_ANDROID', '2.26.0'), aparato('Vieja', 'POS_ANDROID', '2.25.0'))
    expect((await aparatosQuePonenSoloElDescuento('v1', { AUTO_DISCOUNT_MIN_POS_ANDROID_VERSION: ' 2.26.0 ' })).supporting).toBe(1)
    expect(logger.warn).not.toHaveBeenCalled()
  })

  it('un negocio sin aparatos: cero y lista vacía', async () => {
    hay()
    expect(await aparatosQuePonenSoloElDescuento('v1', MINIMA)).toEqual({ supporting: 0, notSupporting: [] })
  })

  it('sólo los de ese negocio, sin retirados, vistos en 30 días, sin impresoras ni KDS y con tope', async () => {
    hay()
    await aparatosQuePonenSoloElDescuento('v1', MINIMA, new Date('2026-12-28T12:00:00Z'))
    expect(prismaMock.terminal.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          venueId: 'v1',
          type: { in: ['TPV_ANDROID', 'TPV_IOS', 'POS_ANDROID', 'POS_IOS', 'POS_DESKTOP'] },
          status: { not: 'RETIRED' },
          lastHeartbeat: { gte: new Date('2026-11-28T12:00:00Z') },
        },
        take: 200,
      }),
    )
  })
})
