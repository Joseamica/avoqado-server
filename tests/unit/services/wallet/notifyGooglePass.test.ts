/**
 * Cuando sube un sello, la tarjeta del cliente se actualiza sola — en las DOS carteras.
 *
 * 🔴 Defecto latente que este archivo guarda: `notifyCustomerPassUpdated` buscaba el
 * pase SIN filtrar por plataforma. Con un pase de Google en la base, ese findFirst podía
 * devolverlo, APNs no encontraba aparatos y devolvía 0 en silencio: el iPhone del
 * cliente dejaba de recibir sus sellos y NADA fallaba.
 */
const patchObject = jest.fn().mockResolvedValue({ data: {} })

jest.mock('@/services/wallet/apnsClient', () => ({
  sendSilentPush: jest.fn().mockResolvedValue({ ok: true }),
  apnsAvailable: jest.fn().mockReturnValue(true),
}))
jest.mock('@/services/wallet/googleWalletClient', () => ({
  googleWalletAvailable: jest.fn(() => true),
  issuerId: jest.fn(() => '338'),
  // 🔴 `notifyGooglePass` ya no lee `env.BASE_URL` directo — pasa por `walletBaseUrl()`
  // (googleWalletClient), y este módulo está mockeado completo aquí. Sin esto, el mock
  // deja `walletBaseUrl` en `undefined`: "is not a function" cae dentro del try/catch
  // de `notifyGooglePass` y `patchObject` nunca se llama, con las mismas 3 pruebas
  // "reventando en silencio" que destapó el Alienware (sin .env, `env.BASE_URL as
  // string` producía el mismo TypeError vía un camino distinto).
  walletBaseUrl: jest.fn(() => 'https://api.avoqado.io'),
  walletClient: jest.fn(async () => ({ loyaltyobject: { patch: patchObject } })),
}))

import { notifyCustomerPassUpdated } from '@/services/wallet/notifyPassUpdated.service'
import { getStampCardStatusParaElPase } from '@/services/wallet/stampLedger.service'
import { sendSilentPush } from '@/services/wallet/apnsClient'
import { googleWalletAvailable, walletBaseUrl } from '@/services/wallet/googleWalletClient'
import { prismaMock } from '../../../__helpers__/setup'

const APPLE = {
  id: 'wp-a',
  platform: 'APPLE',
  serialNumber: 'AVQ-A',
  qrToken: 'a'.repeat(48),
  revision: 1,
  venueId: 'v1',
  customerId: 'c1',
  googleObjectId: null,
}
const GOOGLE = {
  id: 'wp-g',
  platform: 'GOOGLE',
  serialNumber: 'AVQ-G',
  qrToken: 'g'.repeat(48),
  revision: 3,
  venueId: 'v1',
  customerId: 'c1',
  googleObjectId: '338.pass-wp-g',
}

describe('notifyCustomerPassUpdated con las dos plataformas', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.$executeRaw.mockResolvedValue(0)
    prismaMock.$queryRaw
      .mockReset()
      .mockResolvedValue([])
      .mockResolvedValueOnce([{ ocupado: false }])
      .mockResolvedValueOnce([{ id: 'aviso', intentos: 0 }])
    prismaMock.walletPass.update.mockResolvedValue({} as any)
    prismaMock.walletPassRegistration.findMany.mockResolvedValue([{ id: 'r1', pushToken: 't', deviceLibraryIdentifier: 'd' }] as any)
    prismaMock.loyaltyConfig.findUnique.mockResolvedValue({ stampsRequired: 7, stampRewardLabel: 'Un café gratis' })
    prismaMock.stampCard.findFirst.mockResolvedValue({ stampsEarned: 4, stampsRequired: 7 })
    prismaMock.stampReward.count.mockResolvedValue(0)
    prismaMock.stampReward.findMany.mockResolvedValue([])
  })

  it('🔴 con las DOS tarjetas, avisa a las dos', async () => {
    prismaMock.walletPass.findMany.mockResolvedValue([APPLE, GOOGLE] as any)
    await notifyCustomerPassUpdated('v1', 'c1')
    expect(sendSilentPush).toHaveBeenCalled()
    expect(patchObject).toHaveBeenCalledWith(expect.objectContaining({ resourceId: '338.pass-wp-g' }), { timeout: 20000 })
  })

  it('🔴 la revisión sube: sin eso Google serviría la franja vieja', async () => {
    prismaMock.walletPass.findMany.mockResolvedValue([GOOGLE] as any)
    await notifyCustomerPassUpdated('v1', 'c1')
    expect(prismaMock.walletPass.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'wp-g' }, data: expect.objectContaining({ revision: { increment: 1 } }) }),
    )
  })

  it('la franja que se manda a Google trae la revisión NUEVA, no la vieja', async () => {
    prismaMock.walletPass.findMany.mockResolvedValue([GOOGLE] as any)
    // 🔴 Simula lo que Prisma de verdad devuelve tras el `increment`: la fila YA con el
    // número nuevo. Confiar en un valor calculado a mano (viejo + 1) en vez de leer la
    // respuesta de la base es justo el descuido que produce la colisión que este test
    // guarda — dos sellos casi simultáneos podrían calcular el mismo número viejo y
    // pisarse la URL.
    prismaMock.walletPass.update.mockResolvedValue({ revision: GOOGLE.revision + 1 } as any)
    await notifyCustomerPassUpdated('v1', 'c1')
    const body = patchObject.mock.calls[0][0].requestBody
    expect(body.heroImage.sourceUri.uri).toContain('/AVQ-G/4.png')
  })

  it('con sólo el pase de Apple, Google ni se toca', async () => {
    prismaMock.walletPass.findMany.mockResolvedValue([APPLE] as any)
    await notifyCustomerPassUpdated('v1', 'c1')
    expect(patchObject).not.toHaveBeenCalled()
  })

  it('🔴 si Google truena, el sello NO se cae: nunca lanza', async () => {
    patchObject.mockRejectedValueOnce(new Error('Google caído'))
    prismaMock.walletPass.findMany.mockResolvedValue([GOOGLE] as any)
    await expect(notifyCustomerPassUpdated('v1', 'c1')).resolves.toEqual(expect.objectContaining({ notified: expect.any(Number) }))
  })

  it('🔴 sin BASE_URL configurado, Google ni se toca (el caso que el Alienware destapó)', async () => {
    // Un servidor recién desplegado sin BASE_URL: `googleWalletAvailable()` real ya
    // devolvería false por esto mismo (ver googleWalletClient.test.ts), pero aquí el
    // módulo está mockeado completo — así que se prueba el guard de `notifyGooglePass`
    // directamente, pisando SÓLO `walletBaseUrl` y dejando `googleWalletAvailable` en
    // true, para aislar que el guard nuevo es el que lo detiene.
    ;(walletBaseUrl as jest.Mock).mockReturnValueOnce(null)
    prismaMock.walletPass.findMany.mockResolvedValue([GOOGLE] as any)
    const r = await notifyCustomerPassUpdated('v1', 'c1')
    expect(patchObject).not.toHaveBeenCalled()
    // Tampoco se gastó el `update` que sube la revisión: si Google no puede recibir el
    // objeto, no tiene sentido haber subido la revisión igual.
    expect(prismaMock.walletPass.update).not.toHaveBeenCalled()
    expect(r).toEqual(expect.objectContaining({ notified: 0 }))
    expect(googleWalletAvailable).toHaveBeenCalled()
  })
})

/**
 * Codex código r1 · H10 (hz:ca384958:D2): «Tu premio» del pase dice el premio YA GANADO (el pendiente más viejo, con su etiqueta congelada),
 * no el de la configuración: si el dueño cambió el premio a «Postre gratis», la clienta que ganó un café sigue viendo «Café gratis».
 */
describe('H10 · el pase muestra el premio ya ganado', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.$executeRaw.mockResolvedValue(0)
    prismaMock.$queryRaw
      .mockReset()
      .mockResolvedValue([])
      .mockResolvedValueOnce([{ ocupado: false }])
      .mockResolvedValueOnce([{ id: 'aviso', intentos: 0 }])
    prismaMock.walletPass.update.mockResolvedValue({ revision: 4 } as any)
    prismaMock.walletPass.findMany.mockResolvedValue([GOOGLE] as any)
    prismaMock.loyaltyConfig.findUnique.mockResolvedValue({ stampsRequired: 7, stampRewardLabel: 'Postre gratis' })
    prismaMock.stampCard.findFirst.mockResolvedValue({ stampsEarned: 0, stampsRequired: 7 })
  })

  it('🔴 la config dice «Postre gratis» y hay un premio pendiente «Café gratis» ⇒ el pase dice «Café gratis»', async () => {
    prismaMock.stampReward.count.mockResolvedValue(1)
    prismaMock.stampReward.findMany.mockResolvedValue([{ rewardLabel: 'Café gratis' }] as any)

    await notifyCustomerPassUpdated('v1', 'c1')

    const body = patchObject.mock.calls[0][0].requestBody
    // hz:797e1cc9:D1 · con un premio por usar, el pase lo dice (detalles y frente).
    expect(body.textModulesData).toEqual([{ header: 'Tienes 1 premio disponible', body: 'Café gratis', id: 'reward' }])
    expect(body.secondaryLoyaltyPoints).toEqual({ label: 'PREMIOS', balance: { string: '1' } })
    // El pendiente MÁS VIEJO de ESTA clienta en ESTE negocio.
    expect(prismaMock.stampReward.findMany.mock.calls[0][0]).toMatchObject({
      where: { venueId: 'v1', customerId: 'c1', status: 'PENDING' },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    })
  })

  it('sin premios pendientes, el de la configuración, como hoy', async () => {
    prismaMock.stampReward.count.mockResolvedValue(0)
    prismaMock.stampReward.findMany.mockResolvedValue([])

    await notifyCustomerPassUpdated('v1', 'c1')

    const body = patchObject.mock.calls[0][0].requestBody
    expect(body.textModulesData).toEqual([{ header: 'Tu premio', body: 'Postre gratis', id: 'reward' }])
    expect(body.secondaryLoyaltyPoints).toEqual({ label: 'PREMIOS', balance: { string: '0' } })
  })

  // Ronda 3 · R9: el pase lleva las DOS etiquetas: el ganado para el frente y el de la configuración para el reverso de Apple.
  it('🔴 el avance del pase trae también el premio SIGUIENTE (el de la configuración), con o sin pendientes', async () => {
    prismaMock.stampReward.count.mockResolvedValue(1)
    prismaMock.stampReward.findMany.mockResolvedValue([{ rewardLabel: 'Café gratis' }] as any)
    await expect(getStampCardStatusParaElPase('v1', 'c1')).resolves.toMatchObject({
      rewardLabel: 'Café gratis',
      nextRewardLabel: 'Postre gratis',
    })

    prismaMock.stampReward.count.mockResolvedValue(0)
    prismaMock.stampReward.findMany.mockResolvedValue([])
    await expect(getStampCardStatusParaElPase('v1', 'c1')).resolves.toMatchObject({
      rewardLabel: 'Postre gratis',
      nextRewardLabel: 'Postre gratis',
    })
  })

  it('🔴 cuántos premios y cuál salen de UNA lectura: si canjean uno entre lecturas, el pase no dice de más (hz:797e1cc9:D1)', async () => {
    // El conteo viejo dice 2, pero la lectura de los pendientes ya sólo trae uno: manda la lectura de los pendientes.
    prismaMock.stampReward.count.mockResolvedValue(2)
    prismaMock.stampReward.findMany.mockResolvedValue([{ rewardLabel: 'Café gratis' }] as any)
    await expect(getStampCardStatusParaElPase('v1', 'c1')).resolves.toMatchObject({ pendingRewards: 1, rewardLabel: 'Café gratis' })

    // Y si ya no queda ninguno, el pase no anuncia un premio (ni el de la configuración, que nunca ganó).
    prismaMock.stampReward.count.mockResolvedValue(1)
    prismaMock.stampReward.findMany.mockResolvedValue([])
    await expect(getStampCardStatusParaElPase('v1', 'c1')).resolves.toMatchObject({ pendingRewards: 0, rewardLabel: 'Postre gratis' })
  })

  it('con 50 premios o más, el número sale del conteo completo (la lectura trae a lo más 50)', async () => {
    prismaMock.stampReward.count.mockResolvedValue(51)
    prismaMock.stampReward.findMany.mockResolvedValue(Array.from({ length: 50 }, () => ({ rewardLabel: 'Café gratis' })) as any)
    await expect(getStampCardStatusParaElPase('v1', 'c1')).resolves.toMatchObject({ pendingRewards: 51, rewardLabel: 'Café gratis' })
  })

  it('la huella de Google no cambia por el premio siguiente: el objeto sólo lleva el premio ganado', async () => {
    prismaMock.stampReward.count.mockResolvedValue(1)
    prismaMock.stampReward.findMany.mockResolvedValue([{ rewardLabel: 'Café gratis' }] as any)

    await notifyCustomerPassUpdated('v1', 'c1')

    const body = patchObject.mock.calls[0][0].requestBody
    expect(JSON.stringify(body)).not.toContain('Postre gratis')
  })
})
