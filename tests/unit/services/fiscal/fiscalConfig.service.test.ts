// tests/unit/services/fiscal/fiscalConfig.service.test.ts

import {
  upsertEmisor,
  upsertMerchantFiscalConfig,
  getFiscalConfig,
  FiscalConfigDeps,
  quitarComercio,
  COMERCIO_YA_QUITADO,
  MOTIVO_GLOBAL_VARIOS_RFC,
  MOTIVO_SIN_COMERCIO_VARIOS_RFC,
  QUITAR_COMERCIO_VARIOS_RFC,
} from '../../../../src/services/fiscal/fiscalConfig.service'
import { prismaMock } from '@tests/__helpers__/setup'
import { BadRequestError, ConflictError } from '../../../../src/errors/AppError'
import { MOTIVO_BIMESTRAL_SOLO_621 } from '../../../../src/services/fiscal/globalPeriod'

function deps(over: Partial<FiscalConfigDeps> = {}): FiscalConfigDeps {
  return {
    upsertEmisorRow: jest.fn().mockImplementation(async d => ({ id: 'e1', ...d })),
    findEmisor: jest.fn().mockResolvedValue({ id: 'e1', venueId: 'v1' }),
    // New signature: (venueId, merchantAccountId?, ecommerceMerchantId?) → venueId | null
    findMerchantVenue: jest.fn().mockResolvedValue('v1'),
    upsertMerchantConfigRow: jest.fn().mockImplementation(async d => ({ id: 'mc1', ...d })),
    listEmisores: jest.fn().mockResolvedValue([{ id: 'e1', rfc: 'EKU9003173C9', csdStatus: 'NONE' }]),
    listMerchantConfigs: jest.fn().mockResolvedValue([{ id: 'mc1', merchantAccountId: 'ma1', facturacionEnabled: true }]),
    listComerciosSinLigar: jest.fn().mockResolvedValue([]),
    contextoDelRfc: jest.fn().mockResolvedValue({ otrosRfc: 0, comercios: 0 }),
    ...over,
  }
}

// `conLaGlobalAlDia` lee antes y después de cada guardado qué ventas entran a la global (las reglas, con la base real, en
// tests/integration/fiscal/comercioHeredaFactura.integration.test.ts).
beforeEach(() => {
  prismaMock.fiscalEmisor.findMany.mockResolvedValue([])
  prismaMock.merchantFiscalConfig.findMany.mockResolvedValue([])
})

// ==========================================
// upsertEmisor
// ==========================================

describe('upsertEmisor', () => {
  it('creates an emisor scoped to the venue (csdStatus stays NONE until provisioned)', async () => {
    const d = deps()
    const r = await upsertEmisor({ venueId: 'v1', rfc: 'EKU9003173C9', legalName: 'X', regimenFiscal: '601', lugarExpedicion: '64000' }, d)
    expect(r.id).toBe('e1')
    expect((d.upsertEmisorRow as jest.Mock).mock.calls[0][0].venueId).toBe('v1')
  })

  it('does NOT call findEmisor when creating (no emisorId)', async () => {
    const d = deps()
    await upsertEmisor({ venueId: 'v1', rfc: 'EKU9003173C9', legalName: 'X', regimenFiscal: '601', lugarExpedicion: '64000' }, d)
    expect(d.findEmisor).not.toHaveBeenCalled()
  })

  it('tenant guard on update: throws when the emisor belongs to another venue', async () => {
    const d = deps({ findEmisor: jest.fn().mockResolvedValue({ id: 'e1', venueId: 'OTHER' }) })
    await expect(
      upsertEmisor(
        { venueId: 'v1', emisorId: 'e1', rfc: 'EKU9003173C9', legalName: 'X', regimenFiscal: '601', lugarExpedicion: '64000' },
        d,
      ),
    ).rejects.toThrow(/not found/)
  })

  it('tenant guard on update: throws when the emisor is not found', async () => {
    const d = deps({ findEmisor: jest.fn().mockResolvedValue(null) })
    await expect(
      upsertEmisor(
        { venueId: 'v1', emisorId: 'e1', rfc: 'EKU9003173C9', legalName: 'X', regimenFiscal: '601', lugarExpedicion: '64000' },
        d,
      ),
    ).rejects.toThrow(/not found/)
  })

  it('calls upsertEmisorRow with the emisorId on update', async () => {
    const d = deps()
    await upsertEmisor(
      { venueId: 'v1', emisorId: 'e1', rfc: 'EKU9003173C9', legalName: 'X', regimenFiscal: '601', lugarExpedicion: '64000' },
      d,
    )
    const [_data, emisorId] = (d.upsertEmisorRow as jest.Mock).mock.calls[0]
    expect(emisorId).toBe('e1')
  })

  it('defaults defaultUsoCfdi to G03 when not provided', async () => {
    const d = deps()
    await upsertEmisor({ venueId: 'v1', rfc: 'EKU9003173C9', legalName: 'X', regimenFiscal: '601', lugarExpedicion: '64000' }, d)
    expect((d.upsertEmisorRow as jest.Mock).mock.calls[0][0].defaultUsoCfdi).toBe('G03')
  })

  it('defaults globalPeriodicity to MENSUAL when not provided', async () => {
    const d = deps()
    await upsertEmisor({ venueId: 'v1', rfc: 'EKU9003173C9', legalName: 'X', regimenFiscal: '601', lugarExpedicion: '64000' }, d)
    expect((d.upsertEmisorRow as jest.Mock).mock.calls[0][0].globalPeriodicity).toBe('MENSUAL')
  })

  // ── C1 · Tarea 9 (Codex C1-4): la bimestral sólo con el régimen 621; la configuración la rechaza antes de escribir ──
  describe('C1 · bimestral sólo con régimen 621', () => {
    const base = { venueId: 'v1', rfc: 'EKU9003173C9', legalName: 'X', lugarExpedicion: '64000' }
    it('🔴 alta BIMESTRAL con régimen 601 ⇒ BadRequestError con el motivo, sin escribir', async () => {
      const d = deps()
      const r = upsertEmisor({ ...base, regimenFiscal: '601', globalPeriodicity: 'BIMESTRAL' }, d)
      await expect(r).rejects.toBeInstanceOf(BadRequestError)
      await expect(r).rejects.toThrow(MOTIVO_BIMESTRAL_SOLO_621)
      expect(d.upsertEmisorRow).not.toHaveBeenCalled()
    })
    it('🔴 cambio de un emisor existente a BIMESTRAL con régimen 601 ⇒ BadRequestError (400, nunca «not found»), sin escribir', async () => {
      const d = deps()
      const r = upsertEmisor({ ...base, emisorId: 'e1', regimenFiscal: '601', globalPeriodicity: 'BIMESTRAL' }, d)
      await expect(r).rejects.toMatchObject({ statusCode: 400, message: MOTIVO_BIMESTRAL_SOLO_621 })
      expect(d.upsertEmisorRow).not.toHaveBeenCalled()
    })
    it('🔴 un emisor BIMESTRAL que cambia su régimen a 612 (sin tocar la periodicidad) ⇒ rechazado, sin escribir', async () => {
      const d = deps()
      // El dashboard manda la periodicidad que tiene guardada junto con el régimen nuevo.
      await expect(upsertEmisor({ ...base, emisorId: 'e1', regimenFiscal: '612', globalPeriodicity: 'BIMESTRAL' }, d)).rejects.toThrow(
        MOTIVO_BIMESTRAL_SOLO_621,
      )
      expect(d.upsertEmisorRow).not.toHaveBeenCalled()
    })
    it('control — BIMESTRAL con régimen 621 ⇒ escribe', async () => {
      const d = deps()
      await upsertEmisor({ ...base, regimenFiscal: '621', globalPeriodicity: 'BIMESTRAL' }, d)
      expect((d.upsertEmisorRow as jest.Mock).mock.calls[0][0]).toMatchObject({ regimenFiscal: '621', globalPeriodicity: 'BIMESTRAL' })
    })
    it('control — MENSUAL (o sin periodicidad) con régimen 601 ⇒ escribe', async () => {
      const d = deps()
      await upsertEmisor({ ...base, regimenFiscal: '601', globalPeriodicity: 'MENSUAL' }, d)
      await upsertEmisor({ ...base, emisorId: 'e1', regimenFiscal: '601' }, d)
      expect(d.upsertEmisorRow).toHaveBeenCalledTimes(2)
    })
  })

  // Ajuste del founder (7-oct): «Incluir en la factura global las ventas cobradas fuera de la terminal», por RFC, apagado de fábrica.
  describe('C1 · includeOffTerminalSalesInGlobal (la configuración del dueño manda)', () => {
    const base = { venueId: 'v1', rfc: 'EKU9003173C9', legalName: 'X', regimenFiscal: '601', lugarExpedicion: '64000' }
    it('🔴 al encenderlo (alta o cambio) se escribe tal cual', async () => {
      const d = deps()
      await upsertEmisor({ ...base, includeOffTerminalSalesInGlobal: true }, d)
      await upsertEmisor({ ...base, emisorId: 'e1', includeOffTerminalSalesInGlobal: false }, d)
      const llamadas = (d.upsertEmisorRow as jest.Mock).mock.calls
      expect(llamadas[0][0]).toMatchObject({ includeOffTerminalSalesInGlobal: true })
      expect(llamadas[1][0]).toMatchObject({ includeOffTerminalSalesInGlobal: false })
    })
    it('control — si no viene, no se escribe: el alta toma el default false de la base y un cambio no lo resetea', async () => {
      const d = deps()
      await upsertEmisor(base, d)
      await upsertEmisor({ ...base, emisorId: 'e1' }, d)
      for (const [data] of (d.upsertEmisorRow as jest.Mock).mock.calls) expect(data).not.toHaveProperty('includeOffTerminalSalesInGlobal')
    })
  })

  // hz:b0c28cec:D3 (3-dic) y hz:9d7aece9:D2 (30-dic): «Que el cliente se facture solo con el QR del ticket» es el interruptor del NEGOCIO.
  describe('autofacturaDelNegocio (el interruptor del negocio)', () => {
    const base = { venueId: 'v1', rfc: 'EKU9003173C9', legalName: 'X', regimenFiscal: '601', lugarExpedicion: '64000' }
    const conRfc = (otrosRfc: number, comercios: number) => deps({ contextoDelRfc: jest.fn().mockResolvedValue({ otrosRfc, comercios }) })
    const guardado = (d: FiscalConfigDeps) => (d.upsertEmisorRow as jest.Mock).mock.calls[0][0]

    it.each([
      [true, 0],
      [false, 0],
      [true, 2],
      [false, 2],
    ])('🔴 %s se guarda tal cual, también con %i comercios agregados', async (autofacturaDelNegocio, comercios) => {
      const d = conRfc(0, comercios)
      await upsertEmisor({ ...base, emisorId: 'e1', autofacturaDelNegocio }, d)
      expect(guardado(d)).toMatchObject({ autofacturaSinComercio: autofacturaDelNegocio })
    })
    it('control — si no viene, no se escribe: el alta toma el default false de la base y un cambio no lo resetea', async () => {
      const d = deps()
      await upsertEmisor(base, d)
      await upsertEmisor({ ...base, emisorId: 'e1' }, d)
      for (const [data] of (d.upsertEmisorRow as jest.Mock).mock.calls) expect(data).not.toHaveProperty('autofacturaSinComercio')
      expect(d.contextoDelRfc).not.toHaveBeenCalled()
    })
    it('🔴 un panel de antes, con comercios, manda `false` en CADA guardado sin que nadie lo tocara ⇒ no lo apaga', async () => {
      const d = conRfc(0, 1)
      await upsertEmisor({ ...base, emisorId: 'e1', autofacturaSinComercio: false }, d)
      expect(guardado(d)).not.toHaveProperty('autofacturaSinComercio')
    })
    it('un panel de antes, sin comercios, sigue pudiendo prenderlo y apagarlo', async () => {
      for (const autofacturaSinComercio of [true, false]) {
        const d = conRfc(0, 0)
        await upsertEmisor({ ...base, emisorId: 'e1', autofacturaSinComercio }, d)
        expect(guardado(d)).toMatchObject({ autofacturaSinComercio })
      }
    })
    it('🔴 prenderlo con otro RFC en el negocio (alta del segundo o cambio) ⇒ 400 con el motivo, sin escribir', async () => {
      const d = conRfc(1, 0)
      await expect(upsertEmisor({ ...base, autofacturaDelNegocio: true }, d)).rejects.toThrow(
        new BadRequestError(MOTIVO_SIN_COMERCIO_VARIOS_RFC),
      )
      expect(d.contextoDelRfc).toHaveBeenCalledWith('v1', undefined)
      expect(d.upsertEmisorRow).not.toHaveBeenCalled()
    })
    it('control — apagarlo nunca se rechaza, aunque haya varios RFC', async () => {
      const d = conRfc(3, 2)
      await upsertEmisor({ ...base, emisorId: 'e1', autofacturaDelNegocio: false }, d)
      expect(guardado(d)).toMatchObject({ autofacturaSinComercio: false })
    })
    it('dependencias reales: cuenta los OTROS RFC del negocio y los comercios de ESTE RFC', async () => {
      prismaMock.fiscalEmisor.findUnique.mockResolvedValue({ id: 'e1', venueId: 'v1' })
      prismaMock.fiscalEmisor.count.mockResolvedValue(0)
      prismaMock.merchantFiscalConfig.count.mockResolvedValue(1)
      prismaMock.fiscalEmisor.update.mockResolvedValue({ id: 'e1' })
      await upsertEmisor({ ...base, emisorId: 'e1', autofacturaDelNegocio: true })
      expect(prismaMock.fiscalEmisor.count).toHaveBeenCalledWith({ where: { venueId: 'v1', id: { not: 'e1' } } })
      expect(prismaMock.merchantFiscalConfig.count).toHaveBeenCalledWith({ where: { fiscalEmisorId: 'e1' } })
      expect(prismaMock.fiscalEmisor.update).toHaveBeenCalledWith({
        where: { id: 'e1' },
        data: expect.objectContaining({ autofacturaSinComercio: true }),
      })
    })
    it('dependencias reales, alta del primer RFC ⇒ se guarda prendido', async () => {
      prismaMock.fiscalEmisor.count.mockResolvedValue(0)
      prismaMock.fiscalEmisor.create.mockResolvedValue({ id: 'e9' })
      await upsertEmisor({ ...base, autofacturaDelNegocio: true })
      expect(prismaMock.fiscalEmisor.count).toHaveBeenCalledWith({ where: { venueId: 'v1' } })
      expect(prismaMock.merchantFiscalConfig.count).not.toHaveBeenCalled()
      expect(prismaMock.fiscalEmisor.create).toHaveBeenCalledWith({ data: expect.objectContaining({ autofacturaSinComercio: true }) })
    })
  })
})

describe('hz:9d7aece9:D3 · globalDelNegocio (los comercios que nadie ha agregado también entran a la factura global)', () => {
  const base = { venueId: 'v1', rfc: 'EKU9003173C9', legalName: 'X', regimenFiscal: '601', lugarExpedicion: '64000' }
  const conRfc = (otrosRfc: number) => deps({ contextoDelRfc: jest.fn().mockResolvedValue({ otrosRfc, comercios: 1 }) })
  const guardado = (d: FiscalConfigDeps) => (d.upsertEmisorRow as jest.Mock).mock.calls[0][0]

  it.each([true, false])('🔴 %s se guarda tal cual, y no toca el del QR', async globalDelNegocio => {
    const d = conRfc(0)
    await upsertEmisor({ ...base, emisorId: 'e1', globalDelNegocio }, d)
    expect(guardado(d)).toMatchObject({ globalDelNegocio })
    expect(guardado(d)).not.toHaveProperty('autofacturaSinComercio')
  })
  it('control — un panel de antes no lo manda: no se escribe', async () => {
    const d = conRfc(0)
    await upsertEmisor({ ...base, emisorId: 'e1', autofacturaDelNegocio: true }, d)
    expect(guardado(d)).not.toHaveProperty('globalDelNegocio')
  })
  it('🔴 prenderlo con varios RFC ⇒ 400 con el motivo, sin escribir; apagarlo sí se puede', async () => {
    const d = conRfc(1)
    await expect(upsertEmisor({ ...base, emisorId: 'e1', globalDelNegocio: true }, d)).rejects.toThrow(
      new BadRequestError(MOTIVO_GLOBAL_VARIOS_RFC),
    )
    expect(d.upsertEmisorRow).not.toHaveBeenCalled()
    await upsertEmisor({ ...base, emisorId: 'e1', globalDelNegocio: false }, d)
    expect(guardado(d)).toMatchObject({ globalDelNegocio: false })
  })
})

describe('hz:eebc2dd4:D2 · globalPorFormaDePago (una factura global por forma de pago)', () => {
  const base = { venueId: 'v1', rfc: 'EKU9003173C9', legalName: 'X', regimenFiscal: '601', lugarExpedicion: '64000', emisorId: 'e1' }
  const guardado = (d: FiscalConfigDeps) => (d.upsertEmisorRow as jest.Mock).mock.calls[0][0]

  it.each([true, false])('🔴 %s se guarda tal cual, también con varios RFC', async globalPorFormaDePago => {
    const d = deps({ contextoDelRfc: jest.fn().mockResolvedValue({ otrosRfc: 1, comercios: 1 }) })
    await upsertEmisor({ ...base, globalPorFormaDePago }, d)
    expect(guardado(d)).toMatchObject({ globalPorFormaDePago })
  })
  it('control — un panel de antes no lo manda: no se escribe', async () => {
    const d = deps()
    await upsertEmisor(base, d)
    expect(guardado(d)).not.toHaveProperty('globalPorFormaDePago')
  })
})

// ==========================================
// upsertMerchantFiscalConfig
// ==========================================

describe('upsertMerchantFiscalConfig', () => {
  const base = {
    venueId: 'v1',
    fiscalEmisorId: 'e1',
    facturacionEnabled: true,
    autofacturaEnabled: true,
    includeInGlobal: true,
  }

  // hz:9d7aece9:D2: lo que se le ponga a un comercio es sólo de ese comercio, y sólo en esta sucursal.
  it('🔴 agregar un comercio no toca el interruptor del negocio, y la fila es de ESTA sucursal', async () => {
    prismaMock.merchantFiscalConfig.count.mockResolvedValue(1)
    prismaMock.fiscalEmisor.findUnique.mockResolvedValue({ id: 'e1', venueId: 'v1' })
    prismaMock.merchantFiscalConfig.upsert.mockResolvedValue({ id: 'mc1' })
    await expect(upsertMerchantFiscalConfig({ ...base, merchantAccountId: 'ma1' })).resolves.toEqual({ id: 'mc1' })
    expect(prismaMock.fiscalEmisor.updateMany).not.toHaveBeenCalled()
    expect(prismaMock.fiscalEmisor.update).not.toHaveBeenCalled()
    expect(prismaMock.merchantFiscalConfig.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { venueId_merchantAccountId: { venueId: 'v1', merchantAccountId: 'ma1' } },
        create: expect.objectContaining({ venueId: 'v1', merchantAccountId: 'ma1', fiscalEmisorId: 'e1' }),
      }),
    )
  })

  it('🔴 editar una fila que alguien ya quitó ⇒ 409, y no la vuelve a crear', async () => {
    prismaMock.merchantFiscalConfig.count.mockResolvedValue(1)
    prismaMock.fiscalEmisor.findUnique.mockResolvedValue({ id: 'e1', venueId: 'v1' })
    prismaMock.merchantFiscalConfig.updateManyAndReturn.mockResolvedValue([])
    await expect(upsertMerchantFiscalConfig({ ...base, merchantAccountId: 'ma1', configId: 'mc1' })).rejects.toThrow(
      new ConflictError(COMERCIO_YA_QUITADO),
    )
    expect(prismaMock.merchantFiscalConfig.updateManyAndReturn).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'mc1', venueId: 'v1' } }),
    )
    expect(prismaMock.merchantFiscalConfig.upsert).not.toHaveBeenCalled()
  })

  it('upserts a merchant config when merchant + emisor both belong to the venue', async () => {
    const d = deps()
    const r = await upsertMerchantFiscalConfig({ ...base, merchantAccountId: 'ma1' }, d)
    expect(r.id).toBe('mc1')
  })

  it('passes venueId as first arg to findMerchantVenue (scoped query fix)', async () => {
    const d = deps()
    await upsertMerchantFiscalConfig({ ...base, merchantAccountId: 'ma1' }, d)
    // Guard: venueId must be the first arg so shared merchants can't leak across venues
    expect((d.findMerchantVenue as jest.Mock).mock.calls[0][0]).toBe('v1')
    expect((d.findMerchantVenue as jest.Mock).mock.calls[0][1]).toBe('ma1')
  })

  it('upserts with ecommerceMerchantId when provided instead', async () => {
    const d = deps()
    const r = await upsertMerchantFiscalConfig({ ...base, ecommerceMerchantId: 'em1' }, d)
    expect(r.id).toBe('mc1')
    // New signature: (venueId, merchantAccountId?, ecommerceMerchantId?)
    expect((d.findMerchantVenue as jest.Mock).mock.calls[0][0]).toBe('v1') // venueId
    expect((d.findMerchantVenue as jest.Mock).mock.calls[0][1]).toBeUndefined() // merchantAccountId
    expect((d.findMerchantVenue as jest.Mock).mock.calls[0][2]).toBe('em1') // ecommerceMerchantId
  })

  it('rejects when neither merchant FK is set (XOR — neither)', async () => {
    const d = deps()
    await expect(upsertMerchantFiscalConfig({ ...base }, d)).rejects.toThrow(/merchant/i)
  })

  it('rejects when both merchant FKs are set (XOR — both)', async () => {
    const d = deps()
    await expect(upsertMerchantFiscalConfig({ ...base, merchantAccountId: 'ma1', ecommerceMerchantId: 'em1' }, d)).rejects.toThrow(
      /merchant/i,
    )
  })

  it('tenant guard: rejects a merchant that belongs to another venue', async () => {
    const d = deps({ findMerchantVenue: jest.fn().mockResolvedValue('OTHER') })
    await expect(upsertMerchantFiscalConfig({ ...base, merchantAccountId: 'ma1' }, d)).rejects.toThrow(/not found/)
  })

  it('tenant guard: rejects when findMerchantVenue returns null', async () => {
    const d = deps({ findMerchantVenue: jest.fn().mockResolvedValue(null) })
    await expect(upsertMerchantFiscalConfig({ ...base, merchantAccountId: 'ma1' }, d)).rejects.toThrow(/not found/)
  })

  it('tenant guard: rejects when the fiscalEmisor belongs to another venue', async () => {
    const d = deps({ findEmisor: jest.fn().mockResolvedValue({ id: 'e1', venueId: 'OTHER' }) })
    await expect(upsertMerchantFiscalConfig({ ...base, merchantAccountId: 'ma1' }, d)).rejects.toThrow(/not found/)
  })

  it('tenant guard: rejects when the fiscalEmisor is not found', async () => {
    const d = deps({ findEmisor: jest.fn().mockResolvedValue(null) })
    await expect(upsertMerchantFiscalConfig({ ...base, merchantAccountId: 'ma1' }, d)).rejects.toThrow(/not found/)
  })
})

// ==========================================
// quitarComercio («Igual que tu negocio»)
// ==========================================

describe('quitarComercio', () => {
  const fila = { id: 'mc1', venueId: 'v1', merchantAccountId: 'ma1' }
  it('la quita y contesta la que quitó, buscándola sólo en esta sucursal', async () => {
    prismaMock.merchantFiscalConfig.findFirst.mockResolvedValue(fila)
    prismaMock.fiscalEmisor.count.mockResolvedValue(1)
    prismaMock.merchantFiscalConfig.deleteMany.mockResolvedValue({ count: 1 })
    await expect(quitarComercio({ venueId: 'v1', configId: 'mc1' })).resolves.toEqual(fila)
    expect(prismaMock.merchantFiscalConfig.findFirst).toHaveBeenCalledWith({ where: { id: 'mc1', venueId: 'v1' } })
    expect(prismaMock.merchantFiscalConfig.deleteMany).toHaveBeenCalledWith({ where: { id: 'mc1', venueId: 'v1' } })
  })
  it('🔴 si ya no estaba (o la quitó otra persona en ese segundo) ⇒ null, no un error', async () => {
    prismaMock.merchantFiscalConfig.findFirst.mockResolvedValueOnce(null)
    await expect(quitarComercio({ venueId: 'v1', configId: 'mc1' })).resolves.toBeNull()
    expect(prismaMock.merchantFiscalConfig.deleteMany).not.toHaveBeenCalled()
    prismaMock.merchantFiscalConfig.findFirst.mockResolvedValueOnce(fila)
    prismaMock.fiscalEmisor.count.mockResolvedValue(1)
    prismaMock.merchantFiscalConfig.deleteMany.mockResolvedValue({ count: 0 })
    await expect(quitarComercio({ venueId: 'v1', configId: 'mc1' })).resolves.toBeNull()
  })
  it('🔴 con varios RFC ⇒ 400 con el motivo, sin borrar', async () => {
    prismaMock.merchantFiscalConfig.findFirst.mockResolvedValue(fila)
    prismaMock.fiscalEmisor.count.mockResolvedValue(2)
    await expect(quitarComercio({ venueId: 'v1', configId: 'mc1' })).rejects.toThrow(new BadRequestError(QUITAR_COMERCIO_VARIOS_RFC))
    expect(prismaMock.merchantFiscalConfig.deleteMany).not.toHaveBeenCalled()
  })
})

// ==========================================
// getFiscalConfig
// ==========================================

describe('getFiscalConfig', () => {
  it('returns emisores + merchant configs for the venue', async () => {
    const r = await getFiscalConfig({ venueId: 'v1' }, deps())
    expect(r.emisores).toHaveLength(1)
    expect(r.merchantConfigs).toHaveLength(1)
  })

  it('calls listEmisores and listMerchantConfigs with the venueId', async () => {
    const d = deps()
    await getFiscalConfig({ venueId: 'v1' }, d)
    expect(d.listEmisores).toHaveBeenCalledWith('v1')
    expect(d.listMerchantConfigs).toHaveBeenCalledWith('v1')
  })

  it('returns empty arrays when the venue has no fiscal config', async () => {
    const d = deps({
      listEmisores: jest.fn().mockResolvedValue([]),
      listMerchantConfigs: jest.fn().mockResolvedValue([]),
    })
    const r = await getFiscalConfig({ venueId: 'v1' }, d)
    expect(r.emisores).toHaveLength(0)
    expect(r.merchantConfigs).toHaveLength(0)
  })

  // hz:0e700fcf:D1: el panel enseña los comercios que nadie ha agregado.
  describe('comerciosSinLigar', () => {
    it('dependencias reales: lo que cobra el negocio (también lo asignado a una terminal) y no se ha agregado AQUÍ, y nada secreto', async () => {
      const cuenta = (id: string, o = {}) => ({ id, displayName: id, alias: null, externalMerchantId: 'x', active: true, ...o })
      prismaMock.fiscalEmisor.findMany.mockResolvedValue([])
      prismaMock.merchantFiscalConfig.findMany.mockResolvedValue([])
      prismaMock.terminal.findMany.mockResolvedValue([{ assignedMerchantIds: ['de-la-terminal'] }])
      prismaMock.venuePaymentConfig.findUnique.mockResolvedValue({
        primaryAccountId: 'agregada',
        secondaryAccountId: 'nueva',
        tertiaryAccountId: null,
        primaryAccount: { credentialsEncrypted: 'SECRETO' },
      })
      prismaMock.merchantAccount.findMany.mockResolvedValue([
        cuenta('nueva', { displayName: null, alias: 'Caja 2' }),
        cuenta('de-la-terminal', { displayName: null }),
        cuenta('cobro-antes'),
      ])
      prismaMock.ecommerceMerchant.findMany.mockResolvedValue([{ id: 'web', channelName: 'Web Principal', active: true }])
      prismaMock.payment.groupBy.mockResolvedValue([
        { merchantAccountId: 'cobro-antes', ecommerceMerchantId: null },
        { merchantAccountId: null, ecommerceMerchantId: 'web-vieja' },
        { merchantAccountId: null, ecommerceMerchantId: null },
      ])
      const r = await getFiscalConfig({ venueId: 'v1' })
      expect(r.comerciosSinLigar).toEqual([
        { kind: 'merchantAccount', id: 'nueva', nombre: 'Caja 2', seAgrega: true, enUso: true },
        { kind: 'merchantAccount', id: 'de-la-terminal', nombre: 'x', seAgrega: true, enUso: true },
        { kind: 'merchantAccount', id: 'cobro-antes', nombre: 'cobro-antes', seAgrega: true, enUso: false },
        { kind: 'ecommerceMerchant', id: 'web', nombre: 'Web Principal', seAgrega: true, enUso: true },
      ])
      const sinFilaAqui = { fiscalConfigs: { none: { venueId: 'v1' } } }
      expect(prismaMock.merchantAccount.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            ...sinFilaAqui,
            OR: [{ id: { in: ['agregada', 'nueva', 'de-la-terminal'] }, active: true }, { id: { in: ['cobro-antes'] } }],
          },
        }),
      )
      expect(JSON.stringify(r)).not.toContain('SECRETO')
      expect(prismaMock.ecommerceMerchant.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { venueId: 'v1', ...sinFilaAqui, OR: [{ active: true }, { id: { in: ['web-vieja'] } }] } }),
      )
    })
  })
})
