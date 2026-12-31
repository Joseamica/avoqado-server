// tests/unit/services/fiscal/fiscalConfig.service.test.ts

import {
  upsertEmisor,
  upsertMerchantFiscalConfig,
  getFiscalConfig,
  FiscalConfigDeps,
  MOTIVO_SIN_COMERCIO_CON_COMERCIOS,
  MOTIVO_SIN_COMERCIO_VARIOS_RFC,
} from '../../../../src/services/fiscal/fiscalConfig.service'
import { prismaMock } from '@tests/__helpers__/setup'
import { BadRequestError } from '../../../../src/errors/AppError'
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
    conCandadoDelNegocio: jest.fn((_venueId: string, fn: (db: any) => Promise<any>) => fn('tx')) as any,
    ...over,
  }
}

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

  // hz:b0c28cec:D3 (3-dic): «Que el cliente se facture solo con el QR del ticket», por RFC sin comercios, apagado de fábrica.
  describe('D3 · autofacturaSinComercio (autofactura de un RFC sin comercios)', () => {
    const base = { venueId: 'v1', rfc: 'EKU9003173C9', legalName: 'X', regimenFiscal: '601', lugarExpedicion: '64000' }
    it('🔴 al prenderlo o apagarlo (alta o cambio) se escribe tal cual', async () => {
      const d = deps()
      await upsertEmisor({ ...base, autofacturaSinComercio: true }, d)
      await upsertEmisor({ ...base, emisorId: 'e1', autofacturaSinComercio: false }, d)
      const llamadas = (d.upsertEmisorRow as jest.Mock).mock.calls
      expect(llamadas[0][0]).toMatchObject({ autofacturaSinComercio: true })
      expect(llamadas[1][0]).toMatchObject({ autofacturaSinComercio: false })
    })
    it('control — si no viene, no se escribe: el alta toma el default false de la base y un cambio no lo resetea', async () => {
      const d = deps()
      await upsertEmisor(base, d)
      await upsertEmisor({ ...base, emisorId: 'e1' }, d)
      for (const [data] of (d.upsertEmisorRow as jest.Mock).mock.calls) expect(data).not.toHaveProperty('autofacturaSinComercio')
      expect(d.contextoDelRfc).not.toHaveBeenCalled()
    })
    // Codex r1 #1: el SERVIDOR vuelve a decidir (una pestaña vieja o una carga fallida del panel pueden mandar `true`).
    it('🔴 prenderlo en un RFC con comercios ligados ⇒ 400 con el motivo, sin escribir', async () => {
      const d = deps({ contextoDelRfc: jest.fn().mockResolvedValue({ otrosRfc: 0, comercios: 1 }) })
      await expect(upsertEmisor({ ...base, emisorId: 'e1', autofacturaSinComercio: true }, d)).rejects.toThrow(
        new BadRequestError(MOTIVO_SIN_COMERCIO_CON_COMERCIOS),
      )
      expect(d.contextoDelRfc).toHaveBeenCalledWith('v1', 'e1', 'tx')
      expect(d.upsertEmisorRow).not.toHaveBeenCalled()
    })
    it('🔴 prenderlo con otro RFC en el negocio (alta del segundo o cambio) ⇒ 400 con el motivo, sin escribir', async () => {
      const d = deps({ contextoDelRfc: jest.fn().mockResolvedValue({ otrosRfc: 1, comercios: 0 }) })
      await expect(upsertEmisor({ ...base, autofacturaSinComercio: true }, d)).rejects.toThrow(
        new BadRequestError(MOTIVO_SIN_COMERCIO_VARIOS_RFC),
      )
      expect(d.contextoDelRfc).toHaveBeenCalledWith('v1', undefined, 'tx')
      expect(d.upsertEmisorRow).not.toHaveBeenCalled()
    })
    // Codex r2 #1: contar y escribir van dentro del candado del negocio (el mismo de ligar un comercio), en la misma transacción.
    it('🔴 prenderlo cuenta y escribe dentro del candado del negocio, con la transacción del candado', async () => {
      const d = deps()
      await upsertEmisor({ ...base, emisorId: 'e1', autofacturaSinComercio: true }, d)
      expect(d.conCandadoDelNegocio).toHaveBeenCalledWith('v1', expect.any(Function))
      expect(d.contextoDelRfc).toHaveBeenCalledWith('v1', 'e1', 'tx')
      expect(d.upsertEmisorRow).toHaveBeenCalledWith(expect.objectContaining({ autofacturaSinComercio: true }), 'e1', 'tx')
    })
    it('control — sin prenderlo no toma el candado', async () => {
      const d = deps()
      await upsertEmisor({ ...base, emisorId: 'e1', autofacturaSinComercio: false }, d)
      await upsertEmisor({ ...base, emisorId: 'e1' }, d)
      expect(d.conCandadoDelNegocio).not.toHaveBeenCalled()
    })
    it('control — apagarlo nunca pregunta ni se rechaza, aunque haya comercios o varios RFC', async () => {
      const d = deps({ contextoDelRfc: jest.fn().mockResolvedValue({ otrosRfc: 3, comercios: 2 }) })
      await upsertEmisor({ ...base, emisorId: 'e1', autofacturaSinComercio: false }, d)
      expect(d.contextoDelRfc).not.toHaveBeenCalled()
      expect((d.upsertEmisorRow as jest.Mock).mock.calls[0][0]).toMatchObject({ autofacturaSinComercio: false })
    })
  })

  // Codex r1 #1: con la base real (mock global de Prisma), el cálculo del contexto.
  describe('D3 · contexto del RFC (dependencias reales)', () => {
    const base = { venueId: 'v1', rfc: 'EKU9003173C9', legalName: 'X', regimenFiscal: '601', lugarExpedicion: '64000' }
    it('🔴 cambio: cuenta los OTROS RFC del negocio y los comercios de ESTE RFC', async () => {
      prismaMock.fiscalEmisor.findUnique.mockResolvedValue({ id: 'e1', venueId: 'v1' })
      prismaMock.fiscalEmisor.count.mockResolvedValue(0)
      prismaMock.merchantFiscalConfig.count.mockResolvedValue(1)
      await expect(upsertEmisor({ ...base, emisorId: 'e1', autofacturaSinComercio: true })).rejects.toThrow(
        MOTIVO_SIN_COMERCIO_CON_COMERCIOS,
      )
      expect(prismaMock.fiscalEmisor.count).toHaveBeenCalledWith({ where: { venueId: 'v1', id: { not: 'e1' } } })
      expect(prismaMock.merchantFiscalConfig.count).toHaveBeenCalledWith({ where: { fiscalEmisorId: 'e1' } })
    })
    it('🔴 r2 #1: el candado del negocio se toma ANTES de contar, dentro de una transacción', async () => {
      prismaMock.fiscalEmisor.findUnique.mockResolvedValue({ id: 'e1', venueId: 'v1' })
      prismaMock.fiscalEmisor.count.mockResolvedValue(0)
      prismaMock.merchantFiscalConfig.count.mockResolvedValue(0)
      prismaMock.fiscalEmisor.update.mockResolvedValue({ id: 'e1' })
      await upsertEmisor({ ...base, emisorId: 'e1', autofacturaSinComercio: true })
      expect(prismaMock.$transaction).toHaveBeenCalled()
      const llamada = (prismaMock.$queryRaw as jest.Mock).mock.calls.findIndex(
        ([sql, ...vals]: any[]) =>
          String(sql?.join?.('?') ?? sql).includes('pg_advisory_xact_lock') && vals.includes('autofactura-sin-comercio:v1'),
      )
      expect(llamada).toBeGreaterThanOrEqual(0)
      const ordenCandado = (prismaMock.$queryRaw as jest.Mock).mock.invocationCallOrder[llamada]
      expect(ordenCandado).toBeLessThan((prismaMock.fiscalEmisor.count as jest.Mock).mock.invocationCallOrder[0])
      expect(ordenCandado).toBeLessThan((prismaMock.fiscalEmisor.update as jest.Mock).mock.invocationCallOrder[0])
    })
    it('control — alta del primer RFC sin comercios ⇒ se guarda prendido', async () => {
      prismaMock.fiscalEmisor.count.mockResolvedValue(0)
      prismaMock.fiscalEmisor.create.mockResolvedValue({ id: 'e9' })
      await upsertEmisor({ ...base, autofacturaSinComercio: true })
      expect(prismaMock.fiscalEmisor.count).toHaveBeenCalledWith({ where: { venueId: 'v1' } })
      expect(prismaMock.merchantFiscalConfig.count).not.toHaveBeenCalled()
      expect(prismaMock.fiscalEmisor.create).toHaveBeenCalledWith({ data: expect.objectContaining({ autofacturaSinComercio: true }) })
    })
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

  // Codex r1 #1: ligar un comercio apaga la autofactura sin comercio del RFC en la MISMA transacción, para que no reviva sola si
  // después el comercio se borra o se mueve a otro RFC (antes de D3, quitar el último comercio dejaba la autofactura apagada).
  it('🔴 D3 · ligar un comercio apaga `autofacturaSinComercio` de ese RFC dentro de la misma transacción', async () => {
    prismaMock.venuePaymentConfig.findFirst.mockResolvedValue({ venueId: 'v1' })
    prismaMock.merchantFiscalConfig.findUnique.mockResolvedValue(null)
    prismaMock.fiscalEmisor.findUnique.mockResolvedValue({ id: 'e1', venueId: 'v1' })
    prismaMock.merchantFiscalConfig.upsert.mockResolvedValue({ id: 'mc1' })
    prismaMock.fiscalEmisor.updateMany.mockResolvedValue({ count: 1 })
    const fila = await upsertMerchantFiscalConfig({ ...base, merchantAccountId: 'ma1' })
    expect(fila).toEqual({ id: 'mc1' })
    expect(prismaMock.$transaction).toHaveBeenCalled()
    expect(prismaMock.fiscalEmisor.updateMany).toHaveBeenCalledWith({
      where: { id: 'e1', autofacturaSinComercio: true },
      data: { autofacturaSinComercio: false },
    })
    // Codex r2 #1: el mismo candado del negocio que prender el interruptor, antes de escribir el vínculo.
    const llamada = (prismaMock.$queryRaw as jest.Mock).mock.calls.findIndex(
      ([sql, ...vals]: any[]) =>
        String(sql?.join?.('?') ?? sql).includes('pg_advisory_xact_lock') && vals.includes('autofactura-sin-comercio:v1'),
    )
    expect(llamada).toBeGreaterThanOrEqual(0)
    expect((prismaMock.$queryRaw as jest.Mock).mock.invocationCallOrder[llamada]).toBeLessThan(
      (prismaMock.merchantFiscalConfig.upsert as jest.Mock).mock.invocationCallOrder[0],
    )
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

  // hz:0e700fcf:D1: el panel enseña los comercios que nadie ha agregado y qué usan hoy sus ventas (lo mismo que decide el cargador).
  describe('comerciosSinLigar', () => {
    const nueva = { kind: 'merchantAccount' as const, id: 'ma-nueva', nombre: 'PAX barra', seAgrega: true }
    const rfc = (autofacturaSinComercio = false, o = {}) => ({
      id: 'e1',
      autofacturaSinComercio,
      csdStatus: 'ACTIVE',
      csdExpiresAt: null,
      ...o,
    })
    const conQr = { facturacionEnabled: true, autofacturaEnabled: true }

    it.each([
      ['🔴 RFC sin comercios y el QR prendido', [rfc(true)], [], { autofactura: true, motivo: null }],
      ['RFC sin comercios y el QR apagado', [rfc(false)], [], { autofactura: false, motivo: null }],
      ['los demás comercios con QR', [rfc()], [conQr], { autofactura: true, motivo: null }],
      ['uno con el QR apagado', [rfc()], [conQr, { ...conQr, autofacturaEnabled: false }], { autofactura: false, motivo: null }],
      [
        'todos apagados',
        [rfc()],
        [{ facturacionEnabled: false, autofacturaEnabled: true }],
        { autofactura: false, motivo: 'FACTURACION_APAGADA' },
      ],
      ['sin RFC', [], [], { autofactura: false, motivo: 'SIN_RFC' }],
      [
        '🔴 el sello del RFC ya venció',
        [rfc(true, { csdExpiresAt: new Date('2020-01-01') })],
        [],
        { autofactura: false, motivo: 'SIN_CSD' },
      ],
      ['🔴 el RFC todavía sin sello', [rfc(true, { csdStatus: 'NONE' })], [conQr], { autofactura: false, motivo: 'SIN_CSD' }],
      ['varios RFC', [rfc(true), { ...rfc(true), id: 'e2' }], [conQr], { autofactura: false, motivo: 'VARIOS_RFC' }],
    ])('%s', async (_n, emisores, merchantConfigs, esperado) => {
      const d = deps({
        listEmisores: jest.fn().mockResolvedValue(emisores),
        listMerchantConfigs: jest.fn().mockResolvedValue(merchantConfigs),
        listComerciosSinLigar: jest.fn().mockResolvedValue([nueva]),
      })
      const r = await getFiscalConfig({ venueId: 'v1' }, d)
      expect(d.listComerciosSinLigar).toHaveBeenCalledWith('v1')
      expect(r.comerciosSinLigar).toEqual({ comercios: [nueva], ...esperado })
    })

    it('dependencias reales: lo que cobra el negocio (también lo asignado a una terminal), cuál se puede agregar, y nada secreto', async () => {
      prismaMock.fiscalEmisor.findMany.mockResolvedValue([])
      prismaMock.venue.findUnique.mockResolvedValue({ id: 'v1' })
      prismaMock.terminal.findMany.mockResolvedValue([{ assignedMerchantIds: ['de-la-terminal'] }])
      prismaMock.venuePaymentConfig.findUnique.mockResolvedValue({
        primaryAccountId: 'ligada',
        secondaryAccountId: 'nueva',
        tertiaryAccountId: 'ajena',
      })
      prismaMock.merchantAccount.findMany.mockResolvedValue(
        ['ligada', 'nueva', 'ajena', 'de-la-terminal'].map(id => ({
          id,
          displayName: id,
          credentialsEncrypted: 'SECRETO',
          provider: { code: 'BLUMON' },
        })),
      )
      prismaMock.ecommerceMerchant.findMany.mockResolvedValue([{ id: 'web', channelName: 'Web Principal' }])
      prismaMock.merchantFiscalConfig.findMany.mockImplementation(async (q: any) =>
        q.where.merchantAccountId
          ? [
              { merchantAccountId: 'ligada', fiscalEmisor: { venueId: 'v1' } },
              { merchantAccountId: 'ajena', fiscalEmisor: { venueId: 'v2' } },
            ]
          : [],
      )
      const r = await getFiscalConfig({ venueId: 'v1' })
      expect(r.comerciosSinLigar.comercios).toEqual([
        { kind: 'merchantAccount', id: 'nueva', nombre: 'nueva', seAgrega: true },
        { kind: 'merchantAccount', id: 'ajena', nombre: 'ajena', seAgrega: false },
        { kind: 'merchantAccount', id: 'de-la-terminal', nombre: 'de-la-terminal', seAgrega: false },
        { kind: 'ecommerceMerchant', id: 'web', nombre: 'Web Principal', seAgrega: true },
      ])
      expect(prismaMock.merchantAccount.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: expect.objectContaining({ active: true }) }),
      )
      expect(JSON.stringify(r)).not.toContain('SECRETO')
      expect(prismaMock.ecommerceMerchant.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { venueId: 'v1', active: true, fiscalConfig: null } }),
      )
    })
  })
})
