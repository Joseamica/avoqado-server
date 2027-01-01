/**
 * Escanear el QR de la tarjeta de un cliente desde la terminal.
 *
 * 🔴 El código del QR lo puede leer CUALQUIERA que vea la pantalla del cliente: la
 * mesa de al lado, alguien en la fila, una foto. Por eso este camino tiene dos
 * candados que no se pueden relajar — sólo lo llama personal autenticado del negocio,
 * y sólo resuelve tarjetas de ESE negocio.
 *
 * Y una regla de privacidad: devuelve el NOMBRE del cliente y nada más. El cajero
 * necesita saber a quién le está cobrando, no su teléfono ni su correo.
 */
import { Prisma } from '@prisma/client'
import { venueHasFeatureAccess } from '@/services/access/basePlan.service'
import { scanWalletPass, tarjetaParaLaCaja } from '../../../../src/services/wallet/scanWalletPass.service'
import { prismaMock } from '../../../__helpers__/setup'
import * as fichas from '../../../../src/services/shared/descuentoDelCliente.service'

jest.mock('@/services/access/basePlan.service', () => ({ __esModule: true, venueHasFeatureAccess: jest.fn() }))
const conPlan = venueHasFeatureAccess as jest.MockedFunction<typeof venueHasFeatureAccess>

const PASE = { id: 'wp1', venueId: 'v1', customerId: 'c1', qrToken: 'tok-qr', active: true }
// S4: la caja que declara combos recibe `version` (el createdAt del premio); los casos de antes la usan.
const CREADO_ANTES = new Date('2026-09-01T12:00:00.000Z')
const VERSION = CREADO_ANTES.toISOString()
const CLIENTE = { id: 'c1', firstName: 'Ana', lastName: 'Ruiz', phone: '5551234567', email: 'ana@correo.com' }

describe('scanWalletPass', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.walletPass.findFirst.mockResolvedValue(PASE as any)
    prismaMock.customer.findFirst.mockResolvedValue(CLIENTE as any)
    prismaMock.loyaltyConfig.findUnique.mockResolvedValue({
      stampsRequired: 7,
      stampRewardLabel: 'Un café gratis',
      stampsEnabled: true,
      maxStampsPerDay: 1,
    } as any)
    prismaMock.stampCard.findFirst.mockResolvedValue({ stampsEarned: 3, stampsRequired: 7 } as any)
    prismaMock.stampReward.count.mockResolvedValue(0)
    prismaMock.stampReward.findMany.mockResolvedValue([] as any)
    prismaMock.venue.findUnique.mockResolvedValue({ timezone: 'America/Mexico_City' } as any)
    prismaMock.stampEvent.count.mockResolvedValue(0)
    // Fase 3 de sellos (S2): el tope cuenta también las llegadas (`visitasDelDia`); aquí no hay ninguna.
    prismaMock.stampEvent.groupBy.mockResolvedValue([])
    conPlan.mockResolvedValue(true)
  })

  // ── D50 (hz:b37dd7ea:D50): el aviso del POS decía «esta compra le suma otro» con texto fijo, aunque la clienta ya tuviera su
  // sello del día. El SERVIDOR pronostica con la MISMA regla que usa al sellar (plan, interruptor de sellos y tope del día).
  describe('🔴 D50: ¿esta compra le suma sello?', () => {
    it('con el sello del día disponible, sí suma', async () => {
      const r = await scanWalletPass('v1', 'tok-qr', { aceptaCombos: true })

      expect(r.stampThisSale).toEqual({ willStamp: true })
    })

    it('si ya recibió su sello de hoy (tope 1), no suma y dice por qué', async () => {
      prismaMock.stampEvent.count.mockResolvedValue(1)

      const r = await scanWalletPass('v1', 'tok-qr', { aceptaCombos: true })

      expect(r.stampThisSale).toEqual({ willStamp: false, reason: 'DAILY_LIMIT_REACHED' })
      // Cuenta VISITAS (la parte 0) de ESA clienta, igual que `grantStamp`.
      const consulta = prismaMock.stampEvent.count.mock.calls[0][0] as any
      expect(consulta.where).toMatchObject({ venueId: 'v1', part: 0, stampCard: { customerId: 'c1' } })
    })

    it('tope 0 = sin tope: aunque ya haya sellado hoy, suma', async () => {
      prismaMock.loyaltyConfig.findUnique.mockResolvedValue({ stampsRequired: 7, stampsEnabled: true, maxStampsPerDay: 0 } as any)
      prismaMock.stampEvent.count.mockResolvedValue(5)

      const r = await scanWalletPass('v1', 'tok-qr', { aceptaCombos: true })

      expect(r.stampThisSale).toEqual({ willStamp: true })
    })

    it('con la tarjeta de sellos apagada, no suma', async () => {
      prismaMock.loyaltyConfig.findUnique.mockResolvedValue({ stampsRequired: 7, stampsEnabled: false, maxStampsPerDay: 1 } as any)

      const r = await scanWalletPass('v1', 'tok-qr', { aceptaCombos: true })

      expect(r.stampThisSale).toEqual({ willStamp: false, reason: 'STAMPS_DISABLED' })
    })

    it('sin el plan con lealtad, no suma (como `grantStamp` vía la lealtad de la venta)', async () => {
      conPlan.mockResolvedValue(false)

      const r = await scanWalletPass('v1', 'tok-qr', { aceptaCombos: true })

      expect(r.stampThisSale).toEqual({ willStamp: false, reason: 'STAMPS_DISABLED' })
    })

    it('🔴 si el pronóstico falla, el escaneo sale igual y dice «sin comprobar» (la app ni promete ni niega)', async () => {
      // Codex D50 r1 #2: sin el campo, la app nueva diría «le suma otro» aunque la clienta ya tenga su sello de hoy.
      conPlan.mockRejectedValue(new Error('se cayó la lectura del plan'))

      const r = await scanWalletPass('v1', 'tok-qr', { aceptaCombos: true })

      expect(r.found).toBe(true)
      expect(r.customer?.firstName).toBe('Ana')
      expect(r.stampThisSale).toEqual({ willStamp: false, reason: 'UNCHECKED' })
    })

    it('🔴 si el pronóstico tarda más de 1 s, el escaneo no lo espera (Codex D50 r1 #1)', async () => {
      jest.useFakeTimers()
      try {
        conPlan.mockReturnValue(new Promise<boolean>(() => {}))

        const escaneo = scanWalletPass('v1', 'tok-qr', { aceptaCombos: true })
        await jest.advanceTimersByTimeAsync(1000)
        const r = await escaneo

        expect(r.found).toBe(true)
        expect(r.stampThisSale).toEqual({ willStamp: false, reason: 'UNCHECKED' })
      } finally {
        jest.useRealTimers()
      }
    })

    it('una tarjeta que no se encuentra no trae pronóstico', async () => {
      prismaMock.walletPass.findFirst.mockResolvedValue(null)

      const r = await scanWalletPass('v1', 'tok-qr', { aceptaCombos: true })

      expect(r.stampThisSale).toBeUndefined()
    })
  })

  // ── hz:797e1cc9:D2: en «Cobrar» la clienta también se elige por nombre, sin QR.
  describe('la misma tarjeta, por nombre (`tarjetaParaLaCaja`)', () => {
    it('🔴 contesta lo mismo que el escaneo de su QR, sin buscar un pase', async () => {
      prismaMock.stampReward.count.mockResolvedValue(1)
      prismaMock.stampReward.findMany.mockResolvedValue([
        { id: 'r1', rewardLabel: 'Un café gratis', rewardType: 'FREE_PRODUCT', rewardValue: null, parts: null, createdAt: CREADO_ANTES },
      ] as any)
      const porQr = await scanWalletPass('v1', 'tok-qr', { aceptaCombos: true })
      prismaMock.walletPass.findFirst.mockClear()

      const porNombre = await tarjetaParaLaCaja('v1', 'c1', { aceptaCombos: true })

      expect(porNombre).toEqual(porQr)
      expect(porNombre.rewardsToClaim).toHaveLength(1)
      expect(prismaMock.walletPass.findFirst).not.toHaveBeenCalled()
    })

    it('🔴 una clienta de otra sucursal no se encuentra', async () => {
      prismaMock.customer.findFirst.mockResolvedValue(null)

      expect(await tarjetaParaLaCaja('v1', 'ajena', { aceptaCombos: true })).toEqual({ found: false })
      expect((prismaMock.customer.findFirst.mock.calls[0][0] as any).where).toEqual({ id: 'ajena', venueId: 'v1', active: true })
    })
  })

  it('resuelve el QR al cliente y su avance', async () => {
    const r = await scanWalletPass('v1', 'tok-qr', { aceptaCombos: true })

    expect(r.customer?.firstName).toBe('Ana')
    expect(r.stampsEarned).toBe(3)
    expect(r.stampsRequired).toBe(7)
  })

  it('🔴 devuelve el NOMBRE y nada más', async () => {
    // El cajero necesita saber a quién le cobra. No su teléfono ni su correo: eso es
    // dato personal que no hace falta para cobrar, y la pantalla de una terminal la
    // ve cualquiera que esté en el mostrador.
    const r = await scanWalletPass('v1', 'tok-qr', { aceptaCombos: true })

    // El mock de Prisma NO respeta el `select`: devuelve la fila entera. Eso lo hace
    // el escenario perfecto para esta prueba — comprueba que el CÓDIGO filtra, no
    // sólo la consulta.
    expect(r.customer).toEqual({ id: 'c1', firstName: 'Ana', lastName: 'Ruiz' })
    expect(JSON.stringify(r)).not.toContain('5551234567')
    expect(JSON.stringify(r)).not.toContain('ana@correo.com')

    // Y que la consulta tampoco los pida: es el primer candado de los dos.
    const consulta = prismaMock.customer.findFirst.mock.calls[0][0] as any
    expect(consulta.select).toEqual({ id: true, firstName: true, lastName: true })
  })

  it('🔴 avisa cuando el cliente tiene un premio sin cobrar', async () => {
    // Es la razón de ser de esto: sin el aviso, el cajero tendría que acordarse de
    // preguntar "¿tienes premio?" en cada venta — que en la práctica no pasa, y el
    // cliente se va sin cobrar lo que ya se ganó.
    prismaMock.stampReward.findMany.mockResolvedValue([
      { id: 'rw1', rewardLabel: 'Un café gratis', rewardType: 'FREE_PRODUCT', rewardValue: null, createdAt: CREADO_ANTES },
    ] as any)

    const r = await scanWalletPass('v1', 'tok-qr', { aceptaCombos: true })

    expect(r.rewardsToClaim).toEqual([
      { id: 'rw1', rewardLabel: 'Un café gratis', rewardType: 'FREE_PRODUCT', rewardValue: null, version: VERSION },
    ])
  })

  it('🔴 el premio viaja con su TIPO y su VALOR, para que la caja lo muestre antes de cobrar', async () => {
    // Estándar de Square y Toast: el premio aparece como descuento en la cuenta ANTES
    // de elegir cómo paga el cliente. Con sólo la etiqueta, la caja no puede calcular
    // cuánto baja la cuenta y el botón de cobrar dice el precio completo.
    prismaMock.stampReward.findMany.mockResolvedValue([
      { id: 'rw1', rewardLabel: '$30 de premio', rewardType: 'FIXED_AMOUNT', rewardValue: new Prisma.Decimal(30), createdAt: CREADO_ANTES },
      { id: 'rw2', rewardLabel: 'Un café gratis', rewardType: 'FREE_PRODUCT', rewardValue: null, createdAt: CREADO_ANTES },
    ] as any)

    const r = await scanWalletPass('v1', 'tok-qr', { aceptaCombos: true })

    // 🔴 Un número, no un Decimal de Prisma: en JSON un Decimal sale como texto ("30")
    // y la caja lo leería como cero.
    expect(r.rewardsToClaim).toEqual([
      { id: 'rw1', rewardLabel: '$30 de premio', rewardType: 'FIXED_AMOUNT', rewardValue: 30, version: VERSION },
      { id: 'rw2', rewardLabel: 'Un café gratis', rewardType: 'FREE_PRODUCT', rewardValue: null, version: VERSION },
    ])
    const consulta = prismaMock.stampReward.findMany.mock.calls[0][0] as any
    expect(consulta.select).toEqual({ id: true, rewardLabel: true, rewardType: true, rewardValue: true, parts: true, createdAt: true })
    // Del más viejo al más nuevo y con tope (la caja ofrece el primero que aplica). Ronda 3 · R7: el tope de la tienda, 100.
    expect(consulta.orderBy).toEqual([{ createdAt: 'asc' }, { id: 'asc' }])
    expect(consulta.take).toBe(100)
  })

  it('🔴 una tarjeta de OTRO negocio no se resuelve', async () => {
    // Sin este filtro, el QR de un cliente de otra sucursal identificaría a alguien
    // que no es cliente de aquí, y le sellaría una cartilla ajena.
    prismaMock.walletPass.findFirst.mockResolvedValue(null)

    const r = await scanWalletPass('v1', 'tok-de-otro-venue', { aceptaCombos: true })

    expect(r.found).toBe(false)
    expect(r.customer).toBeUndefined()
  })

  it('un código inventado no revienta: simplemente no encuentra nada', async () => {
    prismaMock.walletPass.findFirst.mockResolvedValue(null)

    const r = await scanWalletPass('v1', 'basura-escaneada', { aceptaCombos: true })

    expect(r.found).toBe(false)
  })

  it('un cliente sin cartilla todavía sale en ceros, no falla', async () => {
    prismaMock.stampCard.findFirst.mockResolvedValue(null)

    const r = await scanWalletPass('v1', 'tok-qr', { aceptaCombos: true })

    expect(r.found).toBe(true)
    expect(r.stampsEarned).toBe(0)
  })

  // ── Tarjeta de sellos, fase 1 (spec 2026-12-02 §5.4): la caja nueva estima con la parte del premio y sabe qué da sello.
  describe('la parte del premio y qué da sello', () => {
    const CAFES = { tipo: 'CATEGORIA', categoryId: 'c-cafes', nombre: 'Cafés', productIds: ['p-latte', 'p-moka'] }
    const CAFE = { tipo: 'PRODUCTO', productId: 'p-cafe', nombre: 'Café' }
    const premio = (id: string, parts: unknown) => ({
      id,
      rewardLabel: 'Café gratis',
      rewardType: 'FREE_PRODUCT',
      rewardValue: null,
      parts,
      createdAt: CREADO_ANTES,
    })
    const ids = (n: number) => Array.from({ length: n }, (_, i) => `p${i}`)

    it('el escaneo manda la parte del premio y la regla', async () => {
      prismaMock.stampReward.findMany.mockResolvedValue([premio('rw1', [CAFES]), premio('rw2', [CAFE])] as any)
      prismaMock.loyaltyConfig.findUnique.mockResolvedValue({
        stampsRequired: 7,
        stampsEnabled: true,
        maxStampsPerDay: 1,
        stampEarnProductIds: ['p-pan'],
        stampEarnCategoryIds: ['c-cafes'],
        stampEarnCategoryProductIds: ['p-latte', 'p-moka'],
      } as any)

      const r = await scanWalletPass('v1', 'tok-qr', { aceptaCombos: true })

      expect(r.rewardsToClaim).toEqual([
        { id: 'rw1', rewardLabel: 'Café gratis', rewardType: 'FREE_PRODUCT', rewardValue: null, parts: [CAFES], version: VERSION },
        // Un producto no trae categoría ni foto: sólo lo suyo.
        { id: 'rw2', rewardLabel: 'Café gratis', rewardType: 'FREE_PRODUCT', rewardValue: null, parts: [CAFE], version: VERSION },
      ])
      expect(r.earnRule).toEqual({ productIds: ['p-pan'], categoryIds: ['c-cafes'], categoryProductIds: ['p-latte', 'p-moka'] })
    })

    it('una foto de más de 500 se manda como null (omitida), distinta de la vacía', async () => {
      prismaMock.stampReward.findMany.mockResolvedValue([
        premio('rw-grande', [{ ...CAFES, productIds: ids(501) }]),
        premio('rw-justa', [{ ...CAFES, productIds: ids(500) }]),
        premio('rw-vacia', [{ ...CAFES, productIds: [] }]),
      ] as any)
      prismaMock.loyaltyConfig.findUnique.mockResolvedValue({
        stampsEnabled: true,
        stampEarnProductIds: [],
        stampEarnCategoryIds: ['c-cafes'],
        stampEarnCategoryProductIds: ids(501),
      } as any)

      const r = await scanWalletPass('v1', 'tok-qr', { aceptaCombos: true })

      const fotos = r.rewardsToClaim!.map(x => x.parts![0].productIds)
      expect(fotos[0]).toBeNull() // >500: la caja no estima por su cuenta; deja que el SERVIDOR decida
      expect(fotos[1]).toHaveLength(500)
      expect(fotos[2]).toEqual([])
      expect(r.earnRule).toEqual({ productIds: [], categoryIds: ['c-cafes'], categoryProductIds: null })
    })

    it('un premio sin partes no manda el campo (la caja vieja y la nueva leen la misma forma de siempre)', async () => {
      prismaMock.stampReward.findMany.mockResolvedValue([premio('rw1', null)] as any)

      const r = await scanWalletPass('v1', 'tok-qr', { aceptaCombos: true })

      expect(r.rewardsToClaim![0]).toStrictEqual({
        id: 'rw1',
        rewardLabel: 'Café gratis',
        rewardType: 'FREE_PRODUCT',
        rewardValue: null,
        version: VERSION,
      })
      expect('parts' in r.rewardsToClaim![0]).toBe(false)
    })

    it('unas partes que no se pueden leer tampoco viajan (el SERVIDOR las rechaza al canjear)', async () => {
      prismaMock.stampReward.findMany.mockResolvedValue([premio('rw1', [{ tipo: 'PRODUCTO' }]), premio('rw2', 'basura')] as any)

      const r = await scanWalletPass('v1', 'tok-qr', { aceptaCombos: true })

      expect(r.rewardsToClaim!.some(x => 'parts' in x)).toBe(false)
    })

    it('sin regla de «qué da sello» (las dos listas vacías) earnRule es null: toda venta con cliente suma', async () => {
      const r = await scanWalletPass('v1', 'tok-qr', { aceptaCombos: true }) // la config del beforeEach no trae listas

      expect(r.found).toBe(true)
      expect(r.earnRule).toBeNull()
    })

    it('la regla viaja aunque el pronóstico del sello no se pueda comprobar', async () => {
      prismaMock.loyaltyConfig.findUnique.mockResolvedValue({
        stampsEnabled: true,
        stampEarnProductIds: ['p-pan'],
        stampEarnCategoryIds: [],
        stampEarnCategoryProductIds: [],
      } as any)
      conPlan.mockRejectedValue(new Error('se cayó la lectura del plan'))

      const r = await scanWalletPass('v1', 'tok-qr', { aceptaCombos: true })

      expect(r.stampThisSale).toEqual({ willStamp: false, reason: 'UNCHECKED' })
      expect(r.earnRule).toEqual({ productIds: ['p-pan'], categoryIds: [], categoryProductIds: [] })
    })

    it('🔴 una tarjeta que no se encuentra no trae regla ni premios', async () => {
      prismaMock.walletPass.findFirst.mockResolvedValue(null)

      const r = await scanWalletPass('v1', 'tok-qr', { aceptaCombos: true })

      expect(r).toEqual({ found: false })
    })
  })

  it('🔴 un cliente SIN nombre no rompe la pantalla del cajero', async () => {
    // Pasa de verdad: un cliente creado desde un cobro rápido puede no tener nombre.
    // Si esto reventara o devolviera "undefined undefined", el cajero vería basura
    // justo cuando tiene a la persona enfrente.
    prismaMock.customer.findFirst.mockResolvedValue({ id: 'c1', firstName: null, lastName: null } as any)

    const r = await scanWalletPass('v1', 'tok-qr', { aceptaCombos: true })

    expect(r.found).toBe(true)
    expect(r.customer).toEqual({ id: 'c1', firstName: null, lastName: null })
  })
})

/**
 * Codex código r1 · H5 (hz:ca384958:D2): la lectura de «qué da sello» es secundaria: si falla o tarda, el escaneo identifica al
 * cliente igual (sin `earnRule`: la caja no promete ni niega). Y un premio con partes ilegibles se distingue del genérico para que la
 * caja nueva no lo estime como «lo más caro».
 */
describe('H5 · el escaneo no se cae por la regla y distingue partes ilegibles', () => {
  const CONFIG = { stampsRequired: 7, stampRewardLabel: 'Un café gratis', stampsEnabled: true, maxStampsPerDay: 1 }

  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.walletPass.findFirst.mockResolvedValue(PASE as any)
    prismaMock.customer.findFirst.mockResolvedValue(CLIENTE as any)
    prismaMock.loyaltyConfig.findUnique.mockResolvedValue(CONFIG as any)
    prismaMock.stampCard.findFirst.mockResolvedValue({ stampsEarned: 3, stampsRequired: 7 } as any)
    prismaMock.stampReward.count.mockResolvedValue(0)
    prismaMock.stampReward.findMany.mockResolvedValue([] as any)
    prismaMock.venue.findUnique.mockResolvedValue({ timezone: 'America/Mexico_City' } as any)
    prismaMock.stampEvent.count.mockResolvedValue(0)
    // Fase 3 de sellos (S2): el tope cuenta también las llegadas (`visitasDelDia`); aquí no hay ninguna.
    prismaMock.stampEvent.groupBy.mockResolvedValue([])
    conPlan.mockResolvedValue(true)
  })

  it('🔴 la lectura de la regla truena ⇒ el escaneo responde con el cliente, sin earnRule', async () => {
    prismaMock.loyaltyConfig.findUnique.mockImplementation((async (a: any) => {
      if (a?.select?.stampEarnProductIds) throw new Error('la base no contestó')
      return CONFIG
    }) as never)

    const r = await scanWalletPass('v1', 'tok-qr', { aceptaCombos: true })

    expect(r.found).toBe(true)
    expect(r.customer).toEqual({ id: 'c1', firstName: 'Ana', lastName: 'Ruiz' })
    expect('earnRule' in r).toBe(false)
  })

  it('partes ilegibles ⇒ `partsUnreadable: true` (sin `parts`); el genérico sigue sin el campo', async () => {
    prismaMock.stampReward.findMany.mockResolvedValue([
      {
        id: 'rw-mal',
        rewardLabel: 'Café gratis',
        rewardType: 'FREE_PRODUCT',
        rewardValue: null,
        parts: [{ tipo: 'PRODUCTO' }],
        createdAt: CREADO_ANTES,
      },
      {
        id: 'rw-generico',
        rewardLabel: 'Café gratis',
        rewardType: 'FREE_PRODUCT',
        rewardValue: null,
        parts: null,
        createdAt: CREADO_ANTES,
      },
    ] as any)

    const r = await scanWalletPass('v1', 'tok-qr', { aceptaCombos: true })

    expect(r.rewardsToClaim![0]).toStrictEqual({
      id: 'rw-mal',
      rewardLabel: 'Café gratis',
      rewardType: 'FREE_PRODUCT',
      rewardValue: null,
      partsUnreadable: true,
      version: VERSION,
    })
    expect(r.rewardsToClaim![1]).toStrictEqual({
      id: 'rw-generico',
      rewardLabel: 'Café gratis',
      rewardType: 'FREE_PRODUCT',
      rewardValue: null,
      version: VERSION,
    })
  })
})

/** Codex código r1 · H8 (hz:ca384958:D2) y Ronda 3 · R7: el escaneo manda hasta 100 premios y dice cuántos hay en total, para que la caja sepa que hay más. */
describe('H8 · el escaneo dice cuántos premios por cobrar hay en total', () => {
  const premio = (i: number) => ({
    id: `rw-${i}`,
    rewardLabel: 'Café gratis',
    rewardType: 'FIXED_AMOUNT',
    rewardValue: 10,
    parts: null,
    createdAt: CREADO_ANTES,
  })

  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.walletPass.findFirst.mockResolvedValue(PASE as any)
    prismaMock.customer.findFirst.mockResolvedValue(CLIENTE as any)
    prismaMock.loyaltyConfig.findUnique.mockResolvedValue({ stampsRequired: 7, stampsEnabled: true, maxStampsPerDay: 1 } as any)
    prismaMock.stampCard.findFirst.mockResolvedValue({ stampsEarned: 3, stampsRequired: 7 } as any)
    prismaMock.venue.findUnique.mockResolvedValue({ timezone: 'America/Mexico_City' } as any)
    prismaMock.stampEvent.count.mockResolvedValue(0)
    // Fase 3 de sellos (S2): el tope cuenta también las llegadas (`visitasDelDia`); aquí no hay ninguna.
    prismaMock.stampEvent.groupBy.mockResolvedValue([])
    conPlan.mockResolvedValue(true)
  })

  // Ronda 3 · R7 de Codex código r2: el tope del escaneo es el de la tienda (100). Con 20, la caja no podía llegar al premio 21.
  it('🔴 25 pendientes ⇒ el escaneo devuelve los 25 (tope de 100, del más viejo)', async () => {
    prismaMock.stampReward.findMany.mockResolvedValue(Array.from({ length: 25 }, (_, i) => premio(i + 1)) as any)
    prismaMock.stampReward.count.mockResolvedValue(25)

    const r = await scanWalletPass('v1', 'tok-qr', { aceptaCombos: true })

    expect(r.rewardsToClaim).toHaveLength(25)
    expect(r.rewardsToClaim?.[24]?.id).toBe('rw-25')
    expect(r.pendingRewardsTotal).toBe(25)
    expect(prismaMock.stampReward.findMany.mock.calls[0][0]).toMatchObject({ take: 100, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] })
  })

  it('🔴 123 pendientes: viajan 100 (del más viejo) y `pendingRewardsTotal: 123`', async () => {
    prismaMock.stampReward.findMany.mockResolvedValue(Array.from({ length: 100 }, (_, i) => premio(i + 1)) as any)
    prismaMock.stampReward.count.mockResolvedValue(123)

    const r = await scanWalletPass('v1', 'tok-qr', { aceptaCombos: true })

    expect(r.rewardsToClaim).toHaveLength(100)
    expect(r.pendingRewardsTotal).toBe(123)
    expect((prismaMock.stampReward.findMany.mock.calls[0][0] as any).take).toBe(100)
    expect(prismaMock.stampReward.count).toHaveBeenCalledWith({ where: { venueId: 'v1', customerId: 'c1', status: 'PENDING' } })
  })

  it('el total sale del MISMO conteo que ya lee el avance de la cartilla: ninguna consulta de más', async () => {
    prismaMock.stampReward.findMany.mockResolvedValue([premio(1), premio(2)] as any)
    prismaMock.stampReward.count.mockResolvedValue(2)

    const r = await scanWalletPass('v1', 'tok-qr', { aceptaCombos: true })

    expect(r.pendingRewardsTotal).toBe(2)
    expect(prismaMock.stampReward.count).toHaveBeenCalledTimes(1)
  })

  // hz:9520ac8a:D4 · B: al escanear la tarjeta, la caja liga a la clienta con su descuento, igual que al elegirla en «Clientes».
  describe('🔴 D4 · B: el escaneo trae el descuento de la ficha', () => {
    afterEach(() => jest.restoreAllMocks())
    const QUINCE = { discountId: 'premio-ana', name: 'Premio 15 %', type: 'PERCENTAGE' as const, value: 15, maxDiscountAmount: null }

    it('con descuento asignado: viaja el mismo de la ficha (misma regla: descuentosDeLosClientes)', async () => {
      const lee = jest.spyOn(fichas, 'descuentosDeLosClientes').mockResolvedValue(new Map([['c1', QUINCE]]))

      const r = await scanWalletPass('v1', 'tok-qr', { conFicha: true, aceptaCombos: true })

      expect(lee).toHaveBeenCalledWith('v1', ['c1'])
      expect(r.ficha).toEqual({ descuentoDelCliente: QUINCE })
      // El cliente sigue siendo sólo su nombre (privacidad).
      expect(r.customer).toEqual({ id: 'c1', firstName: 'Ana', lastName: 'Ruiz' })
    })

    it('sin descuento asignado: la ficha dice null (la caja sabe que ya no tiene)', async () => {
      jest.spyOn(fichas, 'descuentosDeLosClientes').mockResolvedValue(new Map())

      const r = await scanWalletPass('v1', 'tok-qr', { conFicha: true, aceptaCombos: true })

      expect(r.ficha).toEqual({ descuentoDelCliente: null })
    })

    it('🔴 sin «ver clientes» (conFicha falso, el de siempre) no se lee ni viaja la ficha', async () => {
      const lee = jest.spyOn(fichas, 'descuentosDeLosClientes').mockResolvedValue(new Map([['c1', QUINCE]]))

      const r = await scanWalletPass('v1', 'tok-qr', { aceptaCombos: true })

      expect(lee).not.toHaveBeenCalled()
      expect('ficha' in r).toBe(false)
      expect(r.found).toBe(true)
    })

    it('si leerlo falla, el escaneo identifica a la clienta igual y el campo no viaja (la caja conserva lo que sabía)', async () => {
      jest.spyOn(fichas, 'descuentosDeLosClientes').mockRejectedValue(new Error('base caída'))

      const r = await scanWalletPass('v1', 'tok-qr', { conFicha: true, aceptaCombos: true })

      expect(r.found).toBe(true)
      expect(r.customer).toEqual({ id: 'c1', firstName: 'Ana', lastName: 'Ruiz' })
      expect('ficha' in r).toBe(false)
    })
  })

  // hz:2eb4740a:D14: y de qué grupo es, para que la caja ponga sola la rebaja de su grupo.
  describe('🔴 D14: el escaneo dice de qué grupo es', () => {
    const VIP = { id: 'g1', name: 'VIP' }
    beforeEach(() => jest.spyOn(fichas, 'descuentosDeLosClientes').mockResolvedValue(new Map()))
    afterEach(() => jest.restoreAllMocks())
    const escanear = (conFicha = true) => scanWalletPass('v1', 'tok-qr', { conFicha, aceptaCombos: true })

    it('con grupo: viaja en la ficha; se busca el suyo, en este negocio y sin eliminar', async () => {
      prismaMock.customerGroup.findFirst.mockResolvedValue(VIP as any)

      expect((await escanear()).ficha).toEqual({ descuentoDelCliente: null, customerGroup: VIP })
      expect(prismaMock.customerGroup.findFirst).toHaveBeenCalledWith({
        where: { venueId: 'v1', active: true, customers: { some: { id: 'c1' } } },
        select: { id: true, name: true },
      })
    })

    it('sin grupo o con el grupo eliminado: null', async () => {
      prismaMock.customerGroup.findFirst.mockResolvedValue(null)
      expect((await escanear()).ficha).toEqual({ descuentoDelCliente: null, customerGroup: null })
    })

    it('sin «ver clientes» no se lee', async () => {
      await escanear(false)
      expect(prismaMock.customerGroup.findFirst).not.toHaveBeenCalled()
    })

    it('si leerlo falla, el escaneo sale igual con su descuento y el grupo no viaja (null diría que no tiene)', async () => {
      prismaMock.customerGroup.findFirst.mockRejectedValue(new Error('base caída'))
      const r = await escanear()
      expect(r.customer?.firstName).toBe('Ana')
      expect(r.ficha).toEqual({ descuentoDelCliente: null })
      expect(r.ficha).not.toHaveProperty('customerGroup')
    })

    it('si tarda más de 1 s, el escaneo no lo espera', async () => {
      jest.useFakeTimers()
      try {
        prismaMock.customerGroup.findFirst.mockReturnValue(new Promise(() => {}) as any)
        const escaneo = escanear()
        await jest.advanceTimersByTimeAsync(1000)
        const r = await escaneo
        expect(r.found).toBe(true)
        expect(r.ficha).not.toHaveProperty('customerGroup')
      } finally {
        jest.useRealTimers()
      }
    })
  })
})

/**
 * S4 (hz:ca384958:D3): una caja que no manda `acceptsComboRewards` no sabe canjear un combo: el escaneo no se lo enseña ni lo cuenta.
 * El filtro va en la base (antes del tope de 100), así una clienta con combos viejos no le tapa a la caja sus premios de una parte.
 */
describe('S4 · el escaneo y los premios combo', () => {
  const CREADO = new Date('2026-10-01T12:00:00.000Z')
  const sqlDe = (llamada: unknown[]) => {
    const q = llamada[0] as any
    return Array.isArray(q) ? q.join('?') : String(q?.strings?.join('?') ?? q?.sql ?? q)
  }

  beforeEach(() => {
    jest.clearAllMocks()
    prismaMock.walletPass.findFirst.mockResolvedValue(PASE as any)
    prismaMock.customer.findFirst.mockResolvedValue(CLIENTE as any)
    prismaMock.loyaltyConfig.findUnique.mockResolvedValue({ stampsRequired: 7, stampsEnabled: true, maxStampsPerDay: 1 } as any)
    prismaMock.stampCard.findFirst.mockResolvedValue({ stampsEarned: 3, stampsRequired: 7 } as any)
    prismaMock.stampReward.count.mockResolvedValue(105)
    prismaMock.venue.findUnique.mockResolvedValue({ timezone: 'America/Mexico_City' } as any)
    prismaMock.stampEvent.count.mockResolvedValue(0)
    prismaMock.stampEvent.groupBy.mockResolvedValue([])
    conPlan.mockResolvedValue(true)
  })

  it('sin acceptsComboRewards no ve el combo y pendingRewardsTotal no lo cuenta (105 premios con 5 combos: la caja vieja ve 100)', async () => {
    const compatibles = Array.from({ length: 100 }, (_, i) => ({
      id: `rw${i}`,
      rewardLabel: 'Café',
      rewardType: 'FREE_PRODUCT',
      rewardValue: null,
      parts: i === 0 ? null : [{ tipo: 'PRODUCTO', productId: 'p-cafe', nombre: 'Café' }],
      createdAt: CREADO,
    }))
    prismaMock.$queryRaw.mockImplementation((async (...a: unknown[]) =>
      /COUNT\(\*\)/.test(sqlDe(a)) ? [{ total: 100 }] : compatibles) as never)

    const r = await scanWalletPass('v1', 'tok-qr', { aceptaCombos: false })

    expect(prismaMock.stampReward.findMany).not.toHaveBeenCalled()
    expect(r.rewardsToClaim).toHaveLength(100)
    expect(r.pendingRewardsTotal).toBe(100)
    expect(r.rewardsToClaim![0]).not.toHaveProperty('version')
    // El filtro y el tope van en la MISMA consulta, en la base: primero quita los combos, luego topa.
    const filas = prismaMock.$queryRaw.mock.calls.map(sqlDe).find((q: string) => !/COUNT\(\*\)/.test(q))!
    expect(filas).toMatch(/NOT \(/)
    expect(filas).toMatch(/LIMIT 100/)
  })

  it('un premio de monto fijo (parts = null de JSON) y uno de antes de la fase 1 (parts NULL de SQL) se ven en la caja vieja', async () => {
    const { premioEsComboSql } = require('@/services/wallet/ventaConCombo')
    // El predicado de la base: sólo un arreglo de más de una parte es combo (null de JSON y NULL de SQL dan 0).
    expect(sqlDe([premioEsComboSql('sr')])).toMatch(/jsonb_typeof\(sr\.parts\) = 'array'|jsonb_typeof\(sr\.parts\)='array'/)
    prismaMock.$queryRaw.mockImplementation((async (...a: unknown[]) =>
      /COUNT\(\*\)/.test(sqlDe(a))
        ? [{ total: 2 }]
        : [
            { id: 'monto', rewardLabel: '$20', rewardType: 'FIXED_AMOUNT', rewardValue: 20, parts: null, createdAt: CREADO },
            { id: 'viejo', rewardLabel: 'Café', rewardType: 'FREE_PRODUCT', rewardValue: null, parts: null, createdAt: CREADO },
          ]) as never)

    const r = await scanWalletPass('v1', 'tok-qr', { aceptaCombos: false })

    expect(r.rewardsToClaim!.map(p => p.id)).toEqual(['monto', 'viejo'])
    expect(r.pendingRewardsTotal).toBe(2)
  })

  it('con la marca los ve y cada uno trae version, que es el createdAt', async () => {
    prismaMock.stampReward.findMany.mockResolvedValue([
      {
        id: 'combo',
        rewardLabel: 'Pan y café',
        rewardType: 'FREE_PRODUCT',
        rewardValue: null,
        parts: [
          { tipo: 'PRODUCTO', productId: 'p-pan', nombre: 'Pan' },
          { tipo: 'PRODUCTO', productId: 'p-cafe', nombre: 'Café' },
        ],
        createdAt: CREADO,
      },
    ] as any)

    const r = await scanWalletPass('v1', 'tok-qr', { aceptaCombos: true })

    expect(prismaMock.$queryRaw).not.toHaveBeenCalled()
    expect(r.rewardsToClaim![0]).toMatchObject({ id: 'combo', version: CREADO.toISOString() })
    expect(r.pendingRewardsTotal).toBe(105)
  })

  it('un premio de una parte se ve igual que hoy en cualquier caja (regresión)', async () => {
    const cafe = {
      id: 'cafe',
      rewardLabel: 'Café',
      rewardType: 'FREE_PRODUCT',
      rewardValue: null,
      parts: [{ tipo: 'PRODUCTO', productId: 'p-cafe', nombre: 'Café' }],
      createdAt: CREADO,
    }
    prismaMock.stampReward.findMany.mockResolvedValue([cafe] as any)
    prismaMock.$queryRaw.mockImplementation((async (...a: unknown[]) => (/COUNT\(\*\)/.test(sqlDe(a)) ? [{ total: 1 }] : [cafe])) as never)

    const nueva = await scanWalletPass('v1', 'tok-qr', { aceptaCombos: true })
    const vieja = await scanWalletPass('v1', 'tok-qr', { aceptaCombos: false })

    const { version, ...sinVersion } = nueva.rewardsToClaim![0] as any
    expect(version).toBe(CREADO.toISOString())
    expect(vieja.rewardsToClaim![0]).toEqual(sinVersion)
  })
})
