import { VenueStatus } from '@prisma/client'
import {
  buildBlumonEventId,
  escribirEnlaceDelAviso,
  processBlumonPaymentWebhook,
  reconcileBlumonEvent,
  validateBlumonWebhookPayload,
} from '@/services/tpv/blumon-webhook.service'
import prisma from '@/utils/prismaClient'

jest.mock('@/utils/prismaClient', () => ({
  __esModule: true,
  default: {
    $executeRaw: jest.fn().mockResolvedValue(1),
    $queryRaw: jest.fn().mockResolvedValue([{ written: 1, op: null }]),
    payment: {
      findFirst: jest.fn(),
      findMany: jest.fn(),
      update: jest.fn(),
    },
    providerEventLog: {
      create: jest.fn(),
      findFirst: jest.fn(),
      update: jest.fn(),
    },
    terminal: {
      findUnique: jest.fn(),
    },
    merchantAccount: {
      findFirst: jest.fn(),
    },
    venuePaymentConfig: {
      findMany: jest.fn(),
    },
  },
}))

const mockedFindFirst = prisma.payment.findFirst as jest.Mock
const mockedFindMany = prisma.payment.findMany as jest.Mock
const mockedPaymentUpdate = prisma.payment.update as jest.Mock
const mockedEventLogUpdate = prisma.providerEventLog.update as jest.Mock
const mockedEventLogCreate = prisma.providerEventLog.create as jest.Mock
const mockedEventLogFindFirst = prisma.providerEventLog.findFirst as jest.Mock
const mockedTerminalFindUnique = prisma.terminal.findUnique as jest.Mock
const mockedMerchantFindFirst = prisma.merchantAccount.findFirst as jest.Mock
const mockedVenueConfigFindMany = prisma.venuePaymentConfig.findMany as jest.Mock

const ventaPayload = {
  amount: '100.00',
  reference: '260718120000',
  operationNumber: 99000001,
  authorizationCode: 'AUTH99',
  operationType: 'VENTA',
  codeResponse: '00',
} as any

/** Matching candidate that satisfies the amount check (base + tip == 100.00). */
const matchingPayment = {
  id: 'pay_1',
  amount: 100,
  tipAmount: 0,
  processorData: null,
  order: null,
}

beforeEach(() => {
  ;[
    mockedFindFirst,
    mockedFindMany,
    mockedPaymentUpdate,
    mockedEventLogUpdate,
    mockedEventLogCreate,
    mockedEventLogFindFirst,
    mockedTerminalFindUnique,
    mockedMerchantFindFirst,
    mockedVenueConfigFindMany,
  ].forEach(m => m.mockReset())
  mockedEventLogCreate.mockResolvedValue({ id: 'evt_row' })
  mockedEventLogFindFirst.mockResolvedValue(null)
  mockedTerminalFindUnique.mockResolvedValue(null)
  mockedMerchantFindFirst.mockResolvedValue(null)
  mockedVenueConfigFindMany.mockResolvedValue([])
  mockedPaymentUpdate.mockResolvedValue({})
  mockedEventLogUpdate.mockResolvedValue({})
  // Resolve on the first attempt so the retry backoff (0/2s/3s) never runs.
  mockedFindFirst.mockResolvedValue(matchingPayment)
  mockedFindMany.mockResolvedValue([matchingPayment])
})

/**
 * Refunds share `referenceNumber` with the sale they reverse, so a VENTA
 * webhook can select a REFUND row and "confirm" it — writing Blumon operation
 * data onto the wrong Payment. The guard mirrors payment.tpv.service.ts:1413.
 */
describe('Task 1 — VENTA matching excludes REFUND payments', () => {
  it('the search WHERE excludes type REFUND', async () => {
    await reconcileBlumonEvent('evt_t1', ventaPayload, { scopeVenueIds: ['venue_1'] })

    const call = mockedFindMany.mock.calls[0] ?? mockedFindFirst.mock.calls[0]
    expect(call).toBeDefined()
    expect(call[0].where).toEqual(expect.objectContaining({ type: { not: 'REFUND' } }))
  })
})

const candidate = (id: string, amount: number, tip = 0) => ({
  id,
  amount,
  tipAmount: tip,
  processorData: null,
  order: { id: 'o1', orderNumber: 1, venueId: 'venue_1', venue: { id: 'venue_1', name: 'V', status: VenueStatus.ACTIVE } },
})

/**
 * The weak keys are NOT unique in production (verified 2026-07-18):
 * `referenceNumber` is a timestamp to the second (yyMMddHHmmss) and 6-digit
 * issuer auth codes recycle — both collide TODAY with DIFFERENT amounts. The
 * amount is only compared AFTER a candidate is chosen, and both the MATCHED
 * and DISCREPANCY branches write to that Payment — so a wrong pick is never
 * caught. Hence: amount belongs in the KEY for weak tiers, and a partial
 * reference must never auto-link.
 */
describe('Task 2 — deterministic tiered matching', () => {
  it('empty venue scope → PENDING without searching', async () => {
    const result = await reconcileBlumonEvent('evt_t2a', ventaPayload, { scopeVenueIds: [] })

    expect(result.action).toBe('PENDING')
    expect(mockedFindMany).not.toHaveBeenCalled()
    expect(mockedFindFirst).not.toHaveBeenCalled()
  })

  it('two candidates in a tier → AMBIGUOUS, never auto-links', async () => {
    mockedFindMany.mockResolvedValue([candidate('pay_a', 100), candidate('pay_b', 100)])

    const result = await reconcileBlumonEvent('evt_t2b', ventaPayload, { scopeVenueIds: ['venue_1'] })

    expect(result.action).toBe('AMBIGUOUS')
    expect(mockedPaymentUpdate).not.toHaveBeenCalled()
    expect(mockedEventLogUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ errorReason: 'AMBIGUOUS_MATCH' }) }),
    )
  })

  it('exactly one candidate still matches (regression)', async () => {
    mockedFindMany.mockResolvedValue([candidate('pay_one', 100)])

    const result = await reconcileBlumonEvent('evt_t2c', ventaPayload, { scopeVenueIds: ['venue_1'] })

    expect(['MATCHED', 'RECONCILED']).toContain(result.action)
    expect(result.paymentId).toBe('pay_one')
  })

  /**
   * hz:485ef8e6:D1 (14-dic): un código de autorización (6 dígitos, se recicla) o una referencia ligaban el aviso a OTRA venta de la
   * misma cuenta aunque esa venta guardara otro número de operación de Blumon. Medido en producción: de 2,516 avisos ligados, 2
   * tenían un número distinto y los 2 estaban mal ligados (uno a un pago de 20 días antes cuyo pago verdadero sí existía).
   * Fail-open como la marca: una venta sin número guardado no prueba nada.
   */
  describe('un escalón débil no liga una venta cuyo número de operación contradice el del aviso', () => {
    const conOperacion = (id: string, op: unknown) => ({ ...candidate(id, 100), processorData: { blumonOperationNumber: op } })
    const enElEscalon = (escalon: 'authorizationNumber' | 'referenceNumber', filas: unknown[]) =>
      mockedFindMany.mockImplementation(async ({ where }: any) =>
        escalon in where && (escalon !== 'referenceNumber' || typeof where.referenceNumber === 'string') ? filas : [],
      )

    it('AUTH_CODE: la venta con otro número no se liga y el aviso sigue reintentando', async () => {
      enElEscalon('authorizationNumber', [conOperacion('pay_otra', 12345678)])

      const result = await reconcileBlumonEvent('evt_op_a', ventaPayload, { scopeVenueIds: ['venue_1'] })

      expect(result.action).toBe('NOT_FOUND')
      expect(result.paymentId).toBeUndefined()
      expect(mockedPaymentUpdate).not.toHaveBeenCalled()
    })

    it('REFERENCE_EXACT: igual', async () => {
      enElEscalon('referenceNumber', [conOperacion('pay_otra', 12345678)])

      const result = await reconcileBlumonEvent('evt_op_r', ventaPayload, { scopeVenueIds: ['venue_1'] })

      expect(result.action).toBe('NOT_FOUND')
      expect(mockedPaymentUpdate).not.toHaveBeenCalled()
    })

    it('REFERENCE_PARTIAL: la contradicha no cuenta como «sólo coincidencia débil» (no lo saca del reintento)', async () => {
      mockedFindMany.mockImplementation(async ({ where }: any) =>
        where.referenceNumber?.contains ? [conOperacion('pay_otra', 12345678)] : [],
      )

      const result = await reconcileBlumonEvent('evt_op_p', ventaPayload, { scopeVenueIds: ['venue_1'] })

      expect(result.action).toBe('NOT_FOUND')
      expect(mockedEventLogUpdate).not.toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ errorReason: 'WEAK_MATCH_ONLY' }) }),
      )
    })

    it('con la contradicha y la verdadera en el mismo escalón, liga la verdadera (no queda ambiguo)', async () => {
      enElEscalon('authorizationNumber', [conOperacion('pay_otra', 12345678), conOperacion('pay_buena', 99000001)])

      const result = await reconcileBlumonEvent('evt_op_b', ventaPayload, { scopeVenueIds: ['venue_1'] })

      expect(['MATCHED', 'RECONCILED']).toContain(result.action)
      expect(result.paymentId).toBe('pay_buena')
    })

    it('la contradicha no cuenta: con ella y una SIN número, se porta como si sólo estuviera la sin número (Codex r2 #1)', async () => {
      // La venta verdadera subió por la cola sin número; la otra (contradicha) no debe dejar el aviso «ambiguo» y fuera del reintento.
      enElEscalon('authorizationNumber', [conOperacion('pay_otra', 12345678), candidate('pay_de_la_cola', 100)])

      const result = await reconcileBlumonEvent('evt_op_cola', ventaPayload, { scopeVenueIds: ['venue_1'] })

      expect(result.paymentId).toBe('pay_de_la_cola')
    })

    it('una referencia que apunta a la contradicha no tapa a la verdadera por autorización (Codex r2 #2)', async () => {
      mockedFindMany.mockImplementation(async ({ where }: any) =>
        typeof where.referenceNumber === 'string'
          ? [conOperacion('pay_otra', 12345678)]
          : where.authorizationNumber
            ? [candidate('pay_verdadera', 100)]
            : [],
      )

      const result = await reconcileBlumonEvent('evt_op_ref', ventaPayload, { scopeVenueIds: ['venue_1'] })

      expect(result.paymentId).toBe('pay_verdadera')
    })

    it('las contradichas no ocupan los 5 lugares: se lee más ancho y quedan las 5 de siempre (Codex r3 #1)', async () => {
      // 4 contradichas más nuevas + 2 sin número: sin ellas, la consulta de siempre traería las 2 ⇒ ambiguo (no se elige).
      const filas = [1, 2, 3, 4].map(i => conOperacion(`pay_otra_${i}`, 12345670 + i))
      enElEscalon('authorizationNumber', [...filas, candidate('pay_a', 100), candidate('pay_b', 100)])

      const result = await reconcileBlumonEvent('evt_op_cupo', ventaPayload, { scopeVenueIds: ['venue_1'] })

      expect(result.action).toBe('AMBIGUOUS')
      const delEscalon = mockedFindMany.mock.calls.find(([a]: any) => a.where.authorizationNumber)
      expect(delEscalon?.[0].take).toBe(50)
      // Orden total (desempate por id): las 5 primeras de 50 son las mismas que daría un LIMIT 5 (Codex r6).
      expect(delEscalon?.[0].orderBy).toEqual([{ createdAt: 'desc' }, { id: 'desc' }])
    })

    it('con el tope lleno y menos de 5 que sobreviven, no liga nada y sigue pendiente (Codex r4 #3, r5 #1)', async () => {
      const contradichas = Array.from({ length: 49 }, (_, i) => conOperacion(`pay_otra_${i}`, 10000000 + i))
      enElEscalon('authorizationNumber', [...contradichas, candidate('pay_sola', 100)])

      const result = await reconcileBlumonEvent('evt_op_tope', ventaPayload, { scopeVenueIds: ['venue_1'] })

      expect(result.action).toBe('NOT_FOUND')
      expect(mockedPaymentUpdate).not.toHaveBeenCalled()
    })

    describe('al ligar: UNA sola sentencia, y sólo si el número guardado está vacío o es el mismo (Codex r3 #2, r4, r5)', () => {
      const queryRaw = () => (prisma as any).$queryRaw as jest.Mock
      const sentenciaDelLigado = () => queryRaw().mock.calls.filter(([sql]: any) => sql.join('').includes('FOR NO KEY UPDATE'))
      beforeEach(() =>
        queryRaw()
          .mockReset()
          .mockResolvedValue([{ written: 1, op: null }]),
      )
      afterEach(() => queryRaw().mockResolvedValue([{ written: 1, op: null }]))

      it('una sola sentencia con número, sello y la condición (un null guardado cuenta como vacío)', async () => {
        enElEscalon('authorizationNumber', [{ ...candidate('pay_null', 100), processorData: { blumonOperationNumber: null } }])

        const result = await reconcileBlumonEvent('evt_op_un', ventaPayload, { scopeVenueIds: ['venue_1'] })

        expect(result.paymentId).toBe('pay_null')
        expect(sentenciaDelLigado()).toHaveLength(1)
        const [sql, ...valores] = sentenciaDelLigado()[0]
        expect(sql.join('')).toContain(`->>'blumonOperationNumber' FROM cur) IS NULL`)
        const parche = valores.find((v: unknown) => typeof v === 'string' && v.startsWith('{'))
        expect(JSON.parse(parche)).toMatchObject({ blumonOperationNumber: 99000001, blumonWebhookReceived: expect.any(String) })
        expect(valores).toContain('99000001')
      })

      it('si en ese instante la venta ya guardó OTRO número, no se liga y el aviso sigue pendiente', async () => {
        enElEscalon('authorizationNumber', [candidate('pay_carrera', 100)])
        queryRaw().mockResolvedValue([{ written: 0, op: '12345678' }])

        const result = await reconcileBlumonEvent('evt_op_carrera', ventaPayload, { scopeVenueIds: ['venue_1'] })

        expect(result.action).toBe('NOT_FOUND')
        expect(result.paymentId).toBeUndefined()
      })

      it('si no escribió porque ya tenía su aviso (mismo número), sigue ligado como antes', async () => {
        enElEscalon('authorizationNumber', [candidate('pay_ya', 100)])
        queryRaw().mockResolvedValue([{ written: 0, op: '99000001' }])

        expect((await reconcileBlumonEvent('evt_op_ya', ventaPayload, { scopeVenueIds: ['venue_1'] })).paymentId).toBe('pay_ya')
      })
    })

    it('dos con el mismo número siguen ambiguas (no se elige)', async () => {
      enElEscalon('authorizationNumber', [conOperacion('pay_a', 99000001), conOperacion('pay_b', 99000001)])

      expect((await reconcileBlumonEvent('evt_op_2', ventaPayload, { scopeVenueIds: ['venue_1'] })).action).toBe('AMBIGUOUS')
    })

    it('el mismo número guardado como texto sí liga, y una venta sin número también (fail-open)', async () => {
      enElEscalon('authorizationNumber', [conOperacion('pay_texto', '99000001')])
      expect((await reconcileBlumonEvent('evt_op_t', ventaPayload, { scopeVenueIds: ['venue_1'] })).paymentId).toBe('pay_texto')

      enElEscalon('authorizationNumber', [candidate('pay_sin_numero', 100)])
      expect((await reconcileBlumonEvent('evt_op_s', ventaPayload, { scopeVenueIds: ['venue_1'] })).paymentId).toBe('pay_sin_numero')
    })

    it('un aviso sin número de operación no descarta a nadie', async () => {
      const sinNumero = { ...ventaPayload, operationNumber: undefined }
      enElEscalon('authorizationNumber', [conOperacion('pay_con_numero', 12345678)])

      const result = await reconcileBlumonEvent('evt_op_n', sinNumero, { scopeVenueIds: ['venue_1'] })

      expect(result.paymentId).toBe('pay_con_numero')
    })
  })

  it('weak tier (partial reference) NEVER auto-links, even with a single candidate', async () => {
    const referenceOnly = { amount: '100.00', reference: '260718120000', operationType: 'VENTA', codeResponse: '00' } as any
    mockedFindMany
      .mockResolvedValueOnce([]) // REFERENCE_EXACT finds nothing
      .mockResolvedValueOnce([candidate('pay_weak', 100)]) // REFERENCE_PARTIAL finds one

    const result = await reconcileBlumonEvent('evt_t2d', referenceOnly, { scopeVenueIds: ['venue_1'] })

    expect(result.action).toBe('NO_AUTO_MATCH')
    expect(mockedPaymentUpdate).not.toHaveBeenCalled()
    expect(mockedEventLogUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ errorReason: 'WEAK_MATCH_ONLY' }) }),
    )
  })

  it('amount is part of the KEY in weak tiers — a wrong-amount row is never selected', async () => {
    const referenceOnly = { amount: '100.00', reference: '260718120000', operationType: 'VENTA', codeResponse: '00' } as any
    mockedFindMany.mockResolvedValue([candidate('pay_wrong_amount', 999)])

    const result = await reconcileBlumonEvent('evt_t2e', referenceOnly, { scopeVenueIds: ['venue_1'] })

    expect(result.paymentId).toBeUndefined()
    expect(mockedPaymentUpdate).not.toHaveBeenCalled()
  })
})

/**
 * Incidente 2026-07-30 (Mindform): el webhook llegó 1.97 s ANTES de que el
 * Payment existiera, así que los niveles fuertes (OP_NUMBER, REFERENCE_EXACT)
 * no encontraron nada y la cascada cayó a AUTH_CODE — cuya llave era solo
 * `venue + authorizationNumber` (+ monto como filtro). Los auth de 6 dígitos se
 * reciclan, así que enganchó un pago de HACE 20 DÍAS: mismo venue, mismo $110,
 * mismo auth 436971, pero VISA en vez de MASTERCARD y otro número de operación.
 *
 * La guarda de ambigüedad no salvó nada porque el competidor legítimo aún no
 * existía: había UN solo candidato, y era el equivocado. Al consumirse ahí, el
 * evento nunca llegó a PENDING, así que ni el reintento de 24 h ni el backfill
 * —que lo habrían resuelto en segundos— llegaron a correr.
 *
 * Dos cotas independientes, cada una habría bastado sola:
 *   1. ventana temporal en AUTH_CODE (un auth reciclado a 20 días no es defendible)
 *   2. la marca de la tarjeta debe cuadrar cuando el payload la trae
 */
describe('AUTH_CODE — llave débil acotada (incidente cross-time 2026-07-30)', () => {
  const authOnlyPayload = {
    amount: '110.00',
    authorizationCode: '436971',
    brand: 'MASTERCARD',
    operationType: 'VENTA',
    codeResponse: '00',
  } as any

  it('acota AUTH_CODE por fecha — un pago viejo queda FUERA del universo de búsqueda', async () => {
    mockedFindMany.mockResolvedValue([])

    await reconcileBlumonEvent('evt_auth_window', authOnlyPayload, { scopeVenueIds: ['venue_1'] })

    const authCall = mockedFindMany.mock.calls.find(c => c[0]?.where?.authorizationNumber === '436971')
    expect(authCall).toBeDefined()
    // Sin esta cota, el pago de hace 20 días es un candidato válido.
    expect(authCall![0].where.createdAt).toEqual(expect.objectContaining({ gte: expect.any(Date) }))
  })

  it('la ventana es de días, no de meses (un auth reciclado a 20 días NO debe alcanzarse)', async () => {
    mockedFindMany.mockResolvedValue([])

    await reconcileBlumonEvent('evt_auth_window_size', authOnlyPayload, { scopeVenueIds: ['venue_1'] })

    const authCall = mockedFindMany.mock.calls.find(c => c[0]?.where?.authorizationNumber === '436971')
    // Banda, no igualdad: el servicio calcula su `gte` unos ms ANTES que este
    // Date.now(), así que un `<= 48` exacto solo pasa si ambos caen en el mismo
    // milisegundo. Lo que importa es el ORDEN DE MAGNITUD — días, no meses.
    const horas = (Date.now() - (authCall![0].where.createdAt.gte as Date).getTime()) / 36e5
    expect(horas).toBeGreaterThan(1) // no tan corta que rompa un replay de cola offline
    expect(horas).toBeLessThan(72) // ni tan larga que alcance un auth reciclado (el caso real: 20 días)
  })

  // hz:f90179f7:D1: sin número de operación, el importe es parte de la identidad y se compara en centavos enteros. Con un centavo de
  // diferencia puede ser OTRO cobro (los códigos de autorización se reciclan) y el exacto puede registrarse un segundo después:
  // el aviso sigue esperando y, si nadie llega en 24 h, sale como cobro sin venta para que una persona lo revise.
  it.each([
    ['10.00', 'MATCHED', 'pay_1c'],
    ['10.01', 'NOT_FOUND', undefined],
    ['9.99', 'NOT_FOUND', undefined],
  ])('aviso de $%s contra una venta de $10.00 ⇒ %s', async (amount, accion, pago) => {
    mockedFindMany.mockResolvedValue([{ ...candidate('pay_1c', 10), cardBrand: 'MASTERCARD' }])

    const result = await reconcileBlumonEvent('evt_1c', { ...authOnlyPayload, amount }, { scopeVenueIds: ['venue_1'] })

    expect(result.action).toBe(accion)
    expect(result.paymentId).toBe(pago)
  })

  it('el cobro exacto gana al que difiere un centavo: no se vuelve ambiguo (hz:f90179f7:D1)', async () => {
    mockedFindMany.mockResolvedValue([
      { ...candidate('pay_casi', 10.01), cardBrand: 'MASTERCARD' },
      { ...candidate('pay_exacto', 10), cardBrand: 'MASTERCARD' },
    ])

    const result = await reconcileBlumonEvent('evt_1c', { ...authOnlyPayload, amount: '10.00' }, { scopeVenueIds: ['venue_1'] })

    expect(result.paymentId).toBe('pay_exacto')
  })

  it('exige que cuadre la MARCA cuando el payload la trae — VISA nunca satisface un webhook MASTERCARD', async () => {
    // El caso real: el único candidato en ventana es de otra marca.
    mockedFindMany.mockResolvedValue([{ ...candidate('pay_visa_vieja', 110), cardBrand: 'VISA' }])

    const result = await reconcileBlumonEvent('evt_auth_brand', authOnlyPayload, { scopeVenueIds: ['venue_1'] })

    expect(result.paymentId).toBeUndefined()
    expect(mockedPaymentUpdate).not.toHaveBeenCalled()
  })

  it('la marca correcta SÍ engancha (regresión — no romper el camino feliz)', async () => {
    mockedFindMany.mockResolvedValue([{ ...candidate('pay_mc_real', 110), cardBrand: 'MASTERCARD' }])

    const result = await reconcileBlumonEvent('evt_auth_brand_ok', authOnlyPayload, { scopeVenueIds: ['venue_1'] })

    expect(['MATCHED', 'RECONCILED']).toContain(result.action)
    expect(result.paymentId).toBe('pay_mc_real')
  })

  it('un pago sin marca registrada NO se descarta (los AngelPay/legacy no traen cardBrand)', async () => {
    mockedFindMany.mockResolvedValue([{ ...candidate('pay_sin_marca', 110), cardBrand: null }])

    const result = await reconcileBlumonEvent('evt_auth_brand_null', authOnlyPayload, { scopeVenueIds: ['venue_1'] })

    expect(['MATCHED', 'RECONCILED']).toContain(result.action)
    expect(result.paymentId).toBe('pay_sin_marca')
  })

  it('los niveles FUERTES no llevan cota temporal (un replay tardío debe seguir enganchando)', async () => {
    mockedFindMany.mockResolvedValue([])

    await reconcileBlumonEvent('evt_strong_no_window', ventaPayload, { scopeVenueIds: ['venue_1'] })

    const opCall = mockedFindMany.mock.calls.find(c => JSON.stringify(c[0]?.where ?? {}).includes('99000001'))
    expect(opCall).toBeDefined()
    expect(opCall![0].where.createdAt).toBeUndefined()
  })
})

/**
 * Incidente 2026-07-30 (Berthe, $9,324): un cobro real se descartó como
 * UNKNOWN_TERMINAL antes de llegar a la cascada.
 *
 * CAUSA: los SERIALES VIRTUALES son una estrategia deliberada de multi-merchant
 * (ver `.claude/rules/blumon-seriales-virtuales.md`). Un mismo aparato físico
 * lleva N afiliaciones en Blumon: la base + variantes con un dígito extra
 * (2840744167 → 28407441672). El serial virtual vive SOLO en
 * `MerchantAccount.blumonSerialNumber`; NO existe como fila en `Terminal`.
 *
 * El gate preguntaba únicamente por `Terminal` y tiraba el webhook. Dos líneas
 * más abajo, `resolveBlumonScope` — que ya corre en el mismo `Promise.all` — SÍ
 * lo resuelve. El sistema sabía de quién era; le preguntó a la tabla equivocada.
 *
 * El match sigue siendo EXACTO en ambas tablas: nada de comparación difusa de
 * seriales para rutear dinero.
 */
describe('Serial virtual (multi-merchant) — el gate acepta terminal O merchant', () => {
  const webhookSerialVirtual = {
    serialNumber: '28407441672', // afiliación virtual: existe en MerchantAccount, no en Terminal
    amount: '9324.00',
    operationNumber: 77000001,
    authorizationCode: 'AUTH77',
    operationType: 'VENTA',
    codeResponse: '00',
    lastFour: '1234',
    cardType: 'CREDITO',
    brand: 'VISA',
    bank: 'BANORTE',
  } as any

  it('NO descarta el webhook cuando el serial resuelve a un MerchantAccount', async () => {
    mockedTerminalFindUnique.mockResolvedValue(null) // no hay Terminal con ese serial
    mockedMerchantFindFirst.mockResolvedValue({ id: 'merchant_goia' }) // pero sí un merchant
    mockedVenueConfigFindMany.mockResolvedValue([{ venueId: 'venue_berthe' }])

    const result = await processBlumonPaymentWebhook(webhookSerialVirtual)

    expect(result.action).not.toBe('UNKNOWN_TERMINAL')
    expect(mockedEventLogCreate).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ errorReason: 'UNKNOWN_TERMINAL' }) }),
    )
  })

  // hz:f90179f7:D1: el reintento, la alerta de las 24 h y los casos de dinero buscan `blumon-tpv-…`; con el identificador vacío, el
  // aviso que no encontraba su venta se quedaba esperando sin que nadie se enterara.
  it('un aviso que sólo trae código de autorización también lleva identificador, uno distinto cada vez', async () => {
    mockedTerminalFindUnique.mockResolvedValue(null)
    mockedMerchantFindFirst.mockResolvedValue({ id: 'merchant_goia' })
    mockedVenueConfigFindMany.mockResolvedValue([{ venueId: 'venue_berthe' }])

    mockedEventLogCreate.mockClear()
    await processBlumonPaymentWebhook({ ...webhookSerialVirtual, operationNumber: undefined })
    await processBlumonPaymentWebhook({ ...webhookSerialVirtual, operationNumber: undefined })

    const ids = mockedEventLogCreate.mock.calls.map(([args]: any) => args.data.eventId)
    expect(ids).toEqual([expect.stringMatching(/^blumon-tpv-sin-folio-/), expect.stringMatching(/^blumon-tpv-sin-folio-/)])
    expect(ids[0]).not.toBe(ids[1])
  })

  it('un serial ajeno (ni Terminal ni MerchantAccount) SÍ sigue siendo UNKNOWN_TERMINAL', async () => {
    mockedTerminalFindUnique.mockResolvedValue(null)
    mockedMerchantFindFirst.mockResolvedValue(null) // de otro integrador

    const result = await processBlumonPaymentWebhook({ ...webhookSerialVirtual, serialNumber: '99999999999' })

    expect(result.action).toBe('UNKNOWN_TERMINAL')
  })

  it('el camino normal (terminal física registrada) no cambia', async () => {
    mockedTerminalFindUnique.mockResolvedValue({ id: 'term_1', venueId: 'venue_berthe', serialNumber: 'AVQD-2840744167' })
    mockedMerchantFindFirst.mockResolvedValue(null)

    const result = await processBlumonPaymentWebhook({ ...webhookSerialVirtual, serialNumber: '2840744167' })

    expect(result.action).not.toBe('UNKNOWN_TERMINAL')
  })
})

/**
 * `operationNumber` is Blumon's strongest per-transaction key, yet the payload
 * validator rejected any webhook identified ONLY by it. And a payload with no
 * usable key can never match — leaving it PENDING would make the cron retry it
 * forever, so it must terminate as ERROR/NO_MATCH_FIELDS with a visible alert.
 */
describe('Task 3 — operationNumber is a valid identifier; keyless payloads alert', () => {
  it('a payload identified ONLY by operationNumber is accepted', () => {
    const p = { amount: '100.00', operationNumber: 99000001, operationType: 'VENTA', codeResponse: '00' }
    expect(validateBlumonWebhookPayload(p)).toBe(true)
  })

  it('payload with NO matchable key → ERROR + NO_MATCH_FIELDS (not eternal PENDING)', async () => {
    const keyless = { amount: '50.00', operationType: 'VENTA', codeResponse: '00' } as any

    const result = await reconcileBlumonEvent('evt_t3b', keyless, { scopeVenueIds: ['venue_1'] })

    expect(result.action).toBe('ERROR')
    expect(mockedEventLogUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ errorReason: 'NO_MATCH_FIELDS' }) }),
    )
  })
})

/**
 * A reversal ran the SAME matching logic as a sale: it could confirm the wrong
 * row, and its non-match fired the "charge without record" alert for money that
 * is LEAVING. It also shared the sale's eventId, so the unique index treated a
 * refund as a duplicate of its own sale.
 */
describe('Task 5 — reversals never run sale logic and get their own event id', () => {
  it('VENTA event id is unchanged (legacy-compatible)', () => {
    expect(buildBlumonEventId({ operationNumber: 21372460, reference: '20260716084615', operationType: 'VENTA' } as any)).toBe(
      'blumon-tpv-21372460-20260716084615',
    )
  })

  it('a reversal gets a distinct namespace (no collision with its sale)', () => {
    expect(buildBlumonEventId({ operationNumber: 21372460, reference: '20260716084615', operationType: 'DEVOLUCION' } as any)).toBe(
      'blumon-tpv-reversal-devolucion-21372460-20260716084615',
    )
  })

  // REVERSO was observed in production with its sale's reference and its own
  // operationNumber. The namespace keeps them apart even with the same pair.
  it('REVERSO gets the reversal namespace, distinct from its own sale', () => {
    const sale = { operationNumber: 100001, reference: '20990101000000', operationType: 'VENTA' } as any
    const reverso = buildBlumonEventId({ ...sale, operationType: 'REVERSO' })

    expect(reverso).toBe('blumon-tpv-reversal-reverso-100001-20990101000000')
    expect(reverso).not.toBe(buildBlumonEventId(sale))
  })

  it.each([['VENTA'], [undefined], ['OTRO']])('operationType %s keeps the historical sale id shape', opType => {
    expect(buildBlumonEventId({ operationNumber: 100001, reference: '20990101000000', operationType: opType } as any)).toBe(
      'blumon-tpv-100001-20990101000000',
    )
  })

  it.each([['VENTA'], [undefined], ['OTRO']])('operationType %s is NOT a reversal: runs sale matching', async opType => {
    const result = await reconcileBlumonEvent('evt_t5c', { ...ventaPayload, operationType: opType } as any, {
      scopeVenueIds: ['venue_1'],
    })

    expect(result.action).not.toBe('REVERSAL_RECEIVED')
    expect(mockedFindMany.mock.calls[0] ?? mockedFindFirst.mock.calls[0]).toBeDefined()
  })

  it.each(['DEVOLUCION', 'CANCELACION', 'REVERSO'])('%s → REVERSAL_RECEIVED, no sale search, no orphan alert', async opType => {
    const reversal = { ...ventaPayload, operationType: opType } as any
    // The real Payment write goes through $executeRaw (parcharProcessorData);
    // it is not reset in beforeEach, so clear its history here.
    ;(prisma.$executeRaw as jest.Mock).mockClear()

    const result = await reconcileBlumonEvent('evt_t5', reversal, { scopeVenueIds: ['venue_1'] })

    expect(result.action).toBe('REVERSAL_RECEIVED')
    expect(mockedFindMany).not.toHaveBeenCalled()
    expect(mockedPaymentUpdate).not.toHaveBeenCalled()
    expect(prisma.$executeRaw).not.toHaveBeenCalled()
    expect(mockedEventLogUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: 'PROCESSED', errorReason: 'REVERSAL_UNMATCHED' }),
      }),
    )
  })
})

/** hz:4583764e:D3 — el enlace aviso–pago también se escribe desde una transacción: la función usa el cliente que recibe. */
describe('escribirEnlaceDelAviso', () => {
  beforeEach(() => {
    ;(prisma.$queryRaw as jest.Mock).mockClear()
    ;(prisma.$executeRaw as jest.Mock).mockClear()
  })

  it('escribe con el cliente que recibe, no con el global', async () => {
    const db = { $queryRaw: jest.fn().mockResolvedValue([{ written: 1, op: null }]), $executeRaw: jest.fn() }

    await expect(escribirEnlaceDelAviso(db, candidate('pay_1', 100), ventaPayload, 'corr_1')).resolves.toMatchObject({
      success: true,
      action: 'MATCHED',
      paymentId: 'pay_1',
    })
    expect(db.$queryRaw).toHaveBeenCalledTimes(1)
    expect(prisma.$queryRaw).not.toHaveBeenCalled()

    const distinto = await escribirEnlaceDelAviso(db, candidate('pay_1', 90), ventaPayload, 'corr_2')
    expect(distinto.action).toBe('DISCREPANCY')
    expect(distinto.details?.difference).toBe(10)
    expect(db.$executeRaw).toHaveBeenCalledTimes(1)
    expect(prisma.$executeRaw).not.toHaveBeenCalled()
  })

  it('si la escritura truena, el emparejador sigue contestando ERROR', async () => {
    ;(prisma.$queryRaw as jest.Mock).mockRejectedValueOnce(new Error('base caída'))

    const result = await reconcileBlumonEvent('evt_enlace_error', ventaPayload, { scopeVenueIds: ['venue_1'] })

    expect(result.action).toBe('ERROR')
    expect(mockedEventLogUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ errorReason: 'PROCESSING_ERROR' }) }),
    )
  })
})

/** hz:4583764e:D3 — el aviso de una venta del motor no busca pago ni aquí ni en el barrido: lo liga la vuelta de 30 s, por su folio. */
describe('aviso de una venta del motor', () => {
  const folio = '0123456789abcdef0123456789abcdef'
  const delMotor = { ...ventaPayload, reference: folio, serialNumber: '2800000001' }

  it('ni el barrido ni el receptor buscan pago', async () => {
    mockedTerminalFindUnique.mockResolvedValue({ id: 'term_1', venueId: 'venue_1', serialNumber: 'AVQD-2800000001' })

    const barrido = await reconcileBlumonEvent('evt_motor', delMotor, { scopeVenueIds: ['venue_1'] })
    const receptor = await processBlumonPaymentWebhook(delMotor)

    expect(barrido).toMatchObject({ success: true, action: 'PENDING' })
    expect(receptor).toMatchObject({ success: true, action: 'PENDING', eventLogId: 'evt_row' })
    expect(receptor.paymentId).toBeUndefined()
    expect(mockedFindMany).not.toHaveBeenCalled()
    expect(mockedEventLogUpdate).not.toHaveBeenCalled()
  })

  it.each([
    ['en mayúsculas', folio.toUpperCase()],
    ['con guiones', '01234567-89ab-cdef-0123-456789abcdef'],
    ['de 31 caracteres', folio.slice(1)],
  ])('una referencia %s no es del motor: sí busca', async (_, reference) => {
    await reconcileBlumonEvent('evt_no_motor', { ...delMotor, reference }, { scopeVenueIds: ['venue_1'] })

    expect(mockedFindMany).toHaveBeenCalled()
  })
})
