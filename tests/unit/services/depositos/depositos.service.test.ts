/**
 * Planes libres C2: la entrada de un SPEI (abonos y salidas) y las piezas del registro que no necesitan la base. Lo que la base
 * respalda (CHECK, triggers, dos conexiones) está en tests/integration/depositos/.
 */
const entorno: { SPEI_BANCO_DE_AVOQADO?: string } = {}
jest.mock('@/config/env', () => ({ env: entorno }))
jest.mock('@/services/moneyCases/abrirCasos', () => ({ abrirCasos: jest.fn().mockResolvedValue(1) }))
jest.mock('@/services/activityAudit.service', () => ({ writeLegacyActivityAuditTx: jest.fn().mockResolvedValue(undefined) }))
jest.mock('@/services/privateStorage.service', () => ({ buildPrivateFilePath: jest.fn(), savePrivateFileAtPath: jest.fn() }))
jest.mock('@/services/email.service', () => ({ __esModule: true, default: { sendTransferenciaDevueltaEmail: jest.fn() } }))
jest.mock('@/services/access/planNotification.service', () => ({ resolvePlanNotificationTarget: jest.fn() }))
// Codex C r3 #2 y #3 (Astra): el estreno espera la corrección de capturas. Prendida en esta suite salvo donde una prueba la apaga.
const mockCorregirCapturas = { listo: true }
jest.mock('@/services/billing/planesLibresListos', () => ({
  ...jest.requireActual('@/services/billing/planesLibresListos'),
  get CORREGIR_CAPTURAS_SPEI_LISTO() {
    return mockCorregirCapturas.listo
  },
}))

import { Prisma } from '@prisma/client'
import { prismaMock } from '@tests/__helpers__/setup'
import { readFileSync } from 'fs'
import { join } from 'path'
import { abrirCasos } from '@/services/moneyCases/abrirCasos'
import { resolvePlanNotificationTarget } from '@/services/access/planNotification.service'
import emailService from '@/services/email.service'
import { writeLegacyActivityAuditTx } from '@/services/activityAudit.service'
import logger from '@/config/logger'
import {
  bajarLoAplicado,
  bancoDeAvoqado,
  ConflictoConCaso,
  corregirAbono,
  darDestino,
  depositoSchema,
  devolverDeposito,
  estrenarRegistroDeDepositos,
  fechaCorta,
  normalizarDeposito,
  porQueNoSePuede,
  registrarAbono,
  registrarSalida,
} from '@/services/depositos/depositos.service'

const valido = { bancoEmisor: '40012', fechaOperacion: '2026-12-14', clave: 'ABC123', montoCents: 54900 }

describe('depositoSchema y normalizarDeposito (r16 #2)', () => {
  it('«2001» (BANXICO) y «90601» (GBM) pasan sin confirmar', () => {
    expect(depositoSchema.safeParse({ ...valido, bancoEmisor: '2001' }).success).toBe(true)
    expect(depositoSchema.safeParse({ ...valido, bancoEmisor: '90601' }).success).toBe(true)
  })

  it('«600» y «Banorte» dan 400 con texto en español', () => {
    for (const bancoEmisor of ['600', 'Banorte']) {
      expect(() => normalizarDeposito({ ...valido, bancoEmisor })).toThrow(
        expect.objectContaining({
          statusCode: 400,
          code: 'DEPOSITO_INVALIDO',
          message: 'El banco emisor es el código del CEP: 4 o 5 dígitos.',
        }),
      )
    }
  })

  it('un código de 5 dígitos fuera de la lista da 400 BANCO_POR_CONFIRMAR sin confirmar y pasa con bancoNuevoConfirmado', () => {
    expect(() => normalizarDeposito({ ...valido, bancoEmisor: '99999' })).toThrow(
      expect.objectContaining({
        statusCode: 400,
        code: 'BANCO_POR_CONFIRMAR',
        message: 'Ese banco no está en nuestra lista: confirma que el CEP dice 99999',
      }),
    )
    expect(normalizarDeposito({ ...valido, bancoEmisor: '99999', bancoNuevoConfirmado: true }).bancoEmisor).toBe('99999')
  })

  it('« ab 12 » y «AB12» dan la misma clave; el día queda a medianoche UTC', () => {
    const a = normalizarDeposito({ ...valido, clave: ' ab 12 ' })
    const b = normalizarDeposito({ ...valido, clave: 'AB12' })
    expect(a.clave).toBe('AB12')
    expect(b.clave).toBe('AB12')
    expect(a.fechaOperacion.toISOString()).toBe('2026-12-14T00:00:00.000Z')
  })

  it('rechaza una clave con guiones o de más de 30, un día que no existe, un importe en cero, con decimales o negativo', () => {
    for (const malo of [
      { clave: 'AB-12' },
      { clave: 'A'.repeat(31) },
      { fechaOperacion: '2026-02-30' },
      { fechaOperacion: '2026-12-14T10:00' },
      { montoCents: 0 },
      { montoCents: 10.5 },
      { montoCents: -100 },
    ])
      expect(depositoSchema.safeParse({ ...valido, ...malo }).success).toBe(false)
  })
})

describe('bancoDeAvoqado (r13 #3)', () => {
  afterEach(() => delete entorno.SPEI_BANCO_DE_AVOQADO)
  it('un código del CEP vale; vacío o «BBVA» cuenta como faltante (no tumba el arranque)', () => {
    entorno.SPEI_BANCO_DE_AVOQADO = ' 40012 '
    expect(bancoDeAvoqado()).toBe('40012')
    entorno.SPEI_BANCO_DE_AVOQADO = 'BBVA'
    expect(bancoDeAvoqado()).toBeNull()
    delete entorno.SPEI_BANCO_DE_AVOQADO
    expect(bancoDeAvoqado()).toBeNull()
  })
})

describe('fechaCorta', () => {
  beforeEach(() => jest.useFakeTimers({ now: new Date('2026-12-22T18:00:00Z') }))
  afterEach(() => jest.useRealTimers())

  it('el día en la zona del negocio: las 01:00 UTC del 5 son el 4-dic en México', () => {
    expect(fechaCorta(new Date('2026-12-05T01:00:00Z'), 'America/Mexico_City')).toBe('4-dic')
    expect(fechaCorta(new Date('2026-01-04T18:00:00Z'), null)).toBe('4-ene')
  })

  it('a más de 6 meses lleva su año: con 12 meses pagados por adelantado, «el 6-nov» parece el noviembre que viene', () => {
    expect(fechaCorta(new Date('2027-11-06T18:00:00Z'), null)).toBe('6-nov-2027')
    expect(fechaCorta(new Date('2027-06-23T18:00:00Z'), null)).toBe('23-jun-2027')
  })

  it('a menos de 6 meses no lo lleva, aunque caiga en el año que viene', () => {
    expect(fechaCorta(new Date('2027-06-21T18:00:00Z'), null)).toBe('21-jun')
    expect(fechaCorta(new Date('2027-01-04T18:00:00Z'), null)).toBe('4-ene')
  })

  it('una fecha pasada nunca lo lleva, por vieja que sea', () => {
    expect(fechaCorta(new Date('2026-03-04T18:00:00Z'), null)).toBe('4-mar')
    expect(fechaCorta(new Date('2024-11-06T18:00:00Z'), null)).toBe('6-nov')
  })

  it('el año también es el de la zona: las 05:30 UTC del 1-ene-2028 son el 31-dic-2027 en México', () => {
    expect(fechaCorta(new Date('2028-01-01T05:30:00Z'), 'America/Mexico_City')).toBe('31-dic-2027')
    expect(fechaCorta(new Date('2028-01-01T05:30:00Z'), 'UTC')).toBe('1-ene-2028')
  })
})

const txFalsa = (marca: unknown = { estrenadoEn: new Date() }) => ({
  estrenoDelRegistroSpei: { findUnique: jest.fn().mockResolvedValue(marca) },
  depositoRecibido: {
    createMany: jest.fn(),
    findUnique: jest.fn(),
    findUniqueOrThrow: jest.fn(),
    updateMany: jest.fn(),
  },
  terminalOrder: { count: jest.fn() },
  moneyAnomaly: { findMany: jest.fn().mockResolvedValue([]), updateMany: jest.fn() },
  venue: { findUnique: jest.fn() },
  salidaBancaria: { findUnique: jest.fn().mockResolvedValue(null) },
  $queryRaw: jest.fn().mockResolvedValue([]),
  $executeRawUnsafe: jest.fn(),
  $executeRaw: jest.fn(),
})

/** La salida SAL1 de $549 que ya cerró la devolución `dep_ligado` (negocio vA). */
const salidaExistente = {
  id: 'sal_1',
  depositoId: 'dep_ligado',
  bancoEmisor: '40012',
  fechaOperacion: new Date('2026-12-14T00:00:00.000Z'),
  clave: 'ABC123',
  montoCents: 54900,
  devueltoCents: 54900,
}

describe('la llave de un SPEI es de un abono o de una salida, nunca de los dos (Codex C r1 #3)', () => {
  beforeEach(() => jest.clearAllMocks())
  /** El texto con que `registrarAbono` y `registrarSalida` toman el candado de la llave. */
  const llaveDelCandado = (q: jest.Mock) =>
    q.mock.calls.find(([partes]) => (partes as string[]).join('?').includes('pg_advisory_xact_lock'))?.[1]

  it('(Codex C r3 #3) registrarAbono con la llave de una salida ya registrada: 409 ABONO_ES_UNA_SALIDA con su caso, sin escribir, con el candado de la llave tomado antes de leer', async () => {
    const tx = txFalsa()
    tx.salidaBancaria.findUnique.mockResolvedValue({ ...salidaExistente })
    tx.depositoRecibido.findUnique.mockResolvedValue({ venueId: 'vA' })
    await expect(registrarAbono(tx as any, normalizarDeposito(valido), { venueId: 'v', staffId: 's' })).rejects.toMatchObject({
      statusCode: 409,
      code: 'ABONO_ES_UNA_SALIDA',
      message:
        'Esa clave es de una transferencia que salió de Avoqado (una devolución), no de un depósito recibido. Quedó un caso en «Casos de dinero» para revisarlo',
      caso: expect.objectContaining({ category: 'SPEI_SENTIDO_EN_CONFLICTO', venueId: 'v' }),
    })
    expect(llaveDelCandado(tx.$queryRaw)).toBe('spei-llave:40012:2026-12-14:ABC123')
    expect(tx.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(tx.salidaBancaria.findUnique.mock.invocationCallOrder[0])
    expect(tx.depositoRecibido.createMany).not.toHaveBeenCalled()
  })

  it('(Codex C r2 #2) corregirAbono a la llave de una salida ya registrada: 400 ABONO_ES_UNA_SALIDA, con el candado de la llave NUEVA tomado antes de leer la salida y sin leer ni escribir la fila del depósito', async () => {
    const tx = txFalsa()
    tx.salidaBancaria.findUnique.mockResolvedValue({ id: 'sal_1' })
    prismaMock.$transaction.mockImplementationOnce((cb: any) => cb(tx))
    const nueva = normalizarDeposito({ ...valido, clave: 'SAL1', fechaOperacion: '2026-12-15' })
    await expect(corregirAbono('dep_1', 's', 1, nueva, 'El CEP decía otra clave')).rejects.toMatchObject({
      statusCode: 400,
      code: 'ABONO_ES_UNA_SALIDA',
      message: 'Esa clave es de una transferencia que salió de Avoqado (una devolución), no de un depósito recibido',
    })
    expect(llaveDelCandado(tx.$queryRaw)).toBe('spei-llave:40012:2026-12-15:SAL1')
    expect(tx.salidaBancaria.findUnique).toHaveBeenCalledWith({
      where: { bancoEmisor_fechaOperacion_clave: { bancoEmisor: '40012', fechaOperacion: nueva.fechaOperacion, clave: 'SAL1' } },
      select: { id: true },
    })
    expect(tx.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(tx.salidaBancaria.findUnique.mock.invocationCallOrder[0])
    expect(tx.depositoRecibido.findUnique).not.toHaveBeenCalled()
    expect(tx.depositoRecibido.updateMany).not.toHaveBeenCalled()
  })

  it('registrarSalida toma el candado de la llave de la salida ANTES del FOR UPDATE del depósito', async () => {
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([]),
      depositoRecibido: { findUniqueOrThrow: jest.fn() },
      salidaBancaria: { findUnique: jest.fn() },
    }
    prismaMock.$transaction.mockImplementationOnce((cb: any) => cb(tx))
    await expect(
      registrarSalida('dep_1', 's', { deposito: { ...valido, clave: 'SAL1', fechaOperacion: '2026-12-15', montoCents: 1000 } }),
    ).rejects.toMatchObject({ statusCode: 404 })
    const sql = tx.$queryRaw.mock.calls.map(([partes]) => (partes as string[]).join('?'))
    expect(sql[0]).toContain('pg_advisory_xact_lock')
    expect(sql[1]).toContain('FOR UPDATE')
    expect(llaveDelCandado(tx.$queryRaw)).toBe('spei-llave:40012:2026-12-15:SAL1')
  })
})

describe('sin estreno (r10 #3)', () => {
  it('registrarAbono y darDestino dan 409 REGISTRO_SIN_ESTRENO sin escribir', async () => {
    const tx = txFalsa(null)
    const quien = { venueId: 'v', staffId: 's' }
    await expect(registrarAbono(tx as any, normalizarDeposito(valido), quien)).rejects.toMatchObject({
      statusCode: 409,
      code: 'REGISTRO_SIN_ESTRENO',
      message: 'Esto se abre al publicar la primera oferta v2',
    })
    await expect(darDestino(tx as any, 'd', 1, quien, { destino: 'PEDIDO_TERMINAL', terminalOrderId: 'p' })).rejects.toMatchObject({
      code: 'REGISTRO_SIN_ESTRENO',
    })
    expect(tx.depositoRecibido.createMany).not.toHaveBeenCalled()
    expect(tx.depositoRecibido.updateMany).not.toHaveBeenCalled()
  })
})

describe('darDestino DEVOLUCION sin la cuenta de Avoqado (r13 #3)', () => {
  it('(Codex C r7 #2) un abono SIN_APLICAR de este negocio: 503 FALTA_BANCO_DE_AVOQADO después de leerlo, sin escribir', async () => {
    const tx = txFalsa()
    tx.depositoRecibido.findUnique.mockResolvedValue({ id: 'd', venueId: 'v', destino: 'SIN_APLICAR', revision: 1, montoCents: 1000 })
    await expect(
      darDestino(tx as any, 'd', 1, { venueId: 'v', staffId: 's' }, { destino: 'DEVOLUCION', motivo: 'No era para nosotros' }),
    ).rejects.toMatchObject({ statusCode: 503, code: 'FALTA_BANCO_DE_AVOQADO' })
    expect(tx.depositoRecibido.updateMany).not.toHaveBeenCalled()
  })
})

describe('darDestino con una revisión vieja (revisión final, Menor 2)', () => {
  it('revisión vieja y lo aplicado fuera de rango: 409 ABONO_CAMBIO (recarga), no 400 APLICADO_FUERA_DE_RANGO, y no escribe', async () => {
    const tx = txFalsa()
    tx.depositoRecibido.findUnique.mockResolvedValue({ id: 'd', venueId: 'v', destino: 'SIN_APLICAR', revision: 2, montoCents: 1000 })
    await expect(
      darDestino(tx as any, 'd', 1, { venueId: 'v', staffId: 's' }, { destino: 'PLAN', intentoId: 'i', aplicadoCents: 5000 }),
    ).rejects.toMatchObject({ statusCode: 409, code: 'ABONO_CAMBIO' })
    expect(tx.depositoRecibido.updateMany).not.toHaveBeenCalled()
  })

  it('regresión: con la revisión al día, lo aplicado fuera de rango sigue dando 400 APLICADO_FUERA_DE_RANGO', async () => {
    const tx = txFalsa()
    tx.depositoRecibido.findUnique.mockResolvedValue({ id: 'd', venueId: 'v', destino: 'SIN_APLICAR', revision: 1, montoCents: 1000 })
    await expect(
      darDestino(tx as any, 'd', 1, { venueId: 'v', staffId: 's' }, { destino: 'PLAN', intentoId: 'i', aplicadoCents: 5000 }),
    ).rejects.toMatchObject({ statusCode: 400, code: 'APLICADO_FUERA_DE_RANGO' })
    expect(tx.depositoRecibido.updateMany).not.toHaveBeenCalled()
  })
})

describe('estrenarRegistroDeDepositos (Astra 4)', () => {
  it('con la marca puesta no toma el candado ni cuenta', async () => {
    const tx = txFalsa()
    await estrenarRegistroDeDepositos(tx as any, 'staff')
    expect(tx.$executeRawUnsafe).not.toHaveBeenCalled()
    expect(tx.terminalOrder.count).not.toHaveBeenCalled()
  })

  it('con pedidos SPEI da 409 PEDIDOS_SPEI_ANTES_DEL_ESTRENO con el número, después del candado y sin marca', async () => {
    const tx = txFalsa(null)
    tx.terminalOrder.count.mockResolvedValue(2)
    await expect(estrenarRegistroDeDepositos(tx as any, 'staff')).rejects.toMatchObject({
      statusCode: 409,
      code: 'PEDIDOS_SPEI_ANTES_DEL_ESTRENO',
      message: 'Hay 2 pedidos de terminal por transferencia: el estreno espera su migración',
    })
    expect(tx.$executeRawUnsafe).toHaveBeenCalledWith('LOCK TABLE "TerminalOrder" IN SHARE ROW EXCLUSIVE MODE')
    expect(tx.terminalOrder.count).toHaveBeenCalledWith({ where: { paymentMethod: 'SPEI' } })
    expect(tx.$executeRaw).not.toHaveBeenCalled()
  })

  describe('sin la corrección de capturas (Codex C r3 #2 y #3, Astra)', () => {
    beforeEach(() => (mockCorregirCapturas.listo = false))
    afterEach(() => (mockCorregirCapturas.listo = true))

    it('el interruptor de verdad nace apagado', () => {
      expect(jest.requireActual('@/services/billing/planesLibresListos').CORREGIR_CAPTURAS_SPEI_LISTO).toBe(false)
    })

    it('apagada y sin estreno: 409 FALTA_CORREGIR_CAPTURAS sin tomar el candado, sin contar y sin dejar la marca', async () => {
      const tx = txFalsa(null)
      tx.terminalOrder.count.mockResolvedValue(0)
      await expect(estrenarRegistroDeDepositos(tx as any, 'staff')).rejects.toMatchObject({
        statusCode: 409,
        code: 'FALTA_CORREGIR_CAPTURAS',
        message: 'El registro de depósitos no se estrena hasta que exista la corrección de capturas y la conciliación contra el banco',
      })
      expect(tx.$executeRawUnsafe).not.toHaveBeenCalled()
      expect(tx.terminalOrder.count).not.toHaveBeenCalled()
      expect(tx.$executeRaw).not.toHaveBeenCalled()
    })

    it('apagada con el registro ya estrenado: no hace nada (como hoy)', async () => {
      const tx = txFalsa()
      await expect(estrenarRegistroDeDepositos(tx as any, 'staff')).resolves.toBeUndefined()
      expect(tx.$executeRawUnsafe).not.toHaveBeenCalled()
      expect(tx.terminalOrder.count).not.toHaveBeenCalled()
      expect(tx.$executeRaw).not.toHaveBeenCalled()
    })
  })

  it('sin pedidos SPEI deja la marca (ON CONFLICT DO NOTHING)', async () => {
    const tx = txFalsa(null)
    tx.terminalOrder.count.mockResolvedValue(0)
    await estrenarRegistroDeDepositos(tx as any, 'staff')
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1)
    expect(String((tx.$executeRaw.mock.calls[0][0] as TemplateStringsArray).join('?'))).toContain('ON CONFLICT ("id") DO NOTHING')
  })
})

describe('bajarLoAplicado (Fallo #3): el único que baja lo aplicado', () => {
  const instante = new Date('2026-12-16T18:00:00.000Z')

  it('CAS sobre un PLAN sin devuelto, explicado ni toma; abre UN SPEI_SOBRANTE por esta corrección con lo que bajó', async () => {
    const tx = txFalsa()
    tx.depositoRecibido.updateMany.mockResolvedValue({ count: 1 })
    tx.depositoRecibido.findUniqueOrThrow.mockResolvedValue({
      id: 'dep',
      venueId: 'v',
      bancoEmisor: '40012',
      clave: 'ABC',
      fechaOperacion: new Date('2026-12-14T00:00:00Z'),
      aplicadoCents: 30000,
      montoCents: 54900,
    })

    await bajarLoAplicado(tx as any, 'dep', { bajaCents: 24900, staffId: 's', instante })

    expect(tx.depositoRecibido.updateMany).toHaveBeenCalledWith({
      where: { id: 'dep', destino: 'PLAN', devueltoCents: 0, explicadoCents: 0, devolucionTomadaPor: null, aplicadoCents: { gte: 24900 } },
      data: { aplicadoCents: { decrement: 24900 }, revision: { increment: 1 } },
    })
    expect(abrirCasos).toHaveBeenCalledWith(tx, [
      expect.objectContaining({ category: 'SPEI_SOBRANTE', key: 'sobrante:dep:2026-12-16T18:00:00.000Z', venueId: 'v', amount: '249.00' }),
    ])
    // Nunca cambia el importe de un caso abierto.
    expect(tx.moneyAnomaly.updateMany).not.toHaveBeenCalled()
    expect(writeLegacyActivityAuditTx).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({ action: 'DEPOSITO_SPEI_APLICADO_BAJO', entityId: 'dep' }),
    )
  })

  it('si su sobrante ya se devuelve o ya se resolvió: 409 PAGO_CON_SOBRANTE_EN_CURSO y no abre caso', async () => {
    const tx = txFalsa()
    tx.depositoRecibido.updateMany.mockResolvedValue({ count: 0 })
    ;(abrirCasos as jest.Mock).mockClear()
    await expect(bajarLoAplicado(tx as any, 'dep', { bajaCents: 100, staffId: 's', instante })).rejects.toMatchObject({
      statusCode: 409,
      code: 'PAGO_CON_SOBRANTE_EN_CURSO',
    })
    expect(abrirCasos).not.toHaveBeenCalled()
  })

  it('lo que se acorta va en centavos enteros mayores que cero', async () => {
    const tx = txFalsa()
    await expect(bajarLoAplicado(tx as any, 'dep', { bajaCents: 0, staffId: 's', instante })).rejects.toMatchObject({ statusCode: 400 })
    expect(tx.depositoRecibido.updateMany).not.toHaveBeenCalled()
  })
})

describe('revisión C2: el rastro del registro y la deuda que baja', () => {
  const dia = new Date('2026-12-14T00:00:00.000Z')
  beforeEach(() => jest.clearAllMocks())
  afterEach(() => {
    delete entorno.SPEI_BANCO_DE_AVOQADO
  })

  it('registrarAbono: la primera vez escribe DEPOSITO_SPEI_REGISTRADO en su transacción; la misma llave otra vez, no', async () => {
    const tx = txFalsa()
    const d = normalizarDeposito(valido)
    const fila = {
      id: 'dep_1',
      ...d,
      venueId: 'v',
      destino: 'SIN_APLICAR',
      revision: 1,
      registradoEnIntentoId: null,
      registradoEnPedidoId: 'ped_1',
    }
    tx.depositoRecibido.createMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 })
    tx.depositoRecibido.findUniqueOrThrow.mockResolvedValue(fila)
    const quien = { venueId: 'v', staffId: 's', registradoEnPedidoId: 'ped_1' }

    await registrarAbono(tx as any, d, quien)
    expect(writeLegacyActivityAuditTx).toHaveBeenCalledWith(tx, {
      staffId: 's',
      venueId: 'v',
      action: 'DEPOSITO_SPEI_REGISTRADO',
      entity: 'DepositoRecibido',
      entityId: 'dep_1',
      data: {
        bancoEmisor: '40012',
        fechaOperacion: '2026-12-14',
        clave: 'ABC123',
        montoCents: 54900,
        registradoEnIntentoId: null,
        registradoEnPedidoId: 'ped_1',
      },
    })
    await registrarAbono(tx as any, d, quien)
    expect(writeLegacyActivityAuditTx).toHaveBeenCalledTimes(1)
  })

  it('(Codex C r1 #6) registrarAbono que liga un abono ya registrado a un aviso escribe DEPOSITO_SPEI_LIGADO en su transacción; si otro lo ligó antes, no', async () => {
    const tx = txFalsa()
    const d = normalizarDeposito(valido)
    const suelto = {
      id: 'dep_1',
      ...d,
      venueId: 'v',
      destino: 'SIN_APLICAR',
      revision: 3,
      registradoEnIntentoId: null,
      registradoEnPedidoId: null,
    }
    tx.depositoRecibido.createMany.mockResolvedValue({ count: 0 })
    tx.depositoRecibido.findUniqueOrThrow
      .mockResolvedValueOnce(suelto)
      .mockResolvedValueOnce({ ...suelto, revision: 4, registradoEnIntentoId: 'int_1' })
    tx.depositoRecibido.updateMany.mockResolvedValueOnce({ count: 1 })
    const quien = { venueId: 'v', staffId: 's', registradoEnIntentoId: 'int_1' }

    expect(await registrarAbono(tx as any, d, quien)).toMatchObject({ registradoEnIntentoId: 'int_1', revision: 4 })
    expect(writeLegacyActivityAuditTx).toHaveBeenCalledTimes(1)
    expect(writeLegacyActivityAuditTx).toHaveBeenCalledWith(tx, {
      staffId: 's',
      venueId: 'v',
      action: 'DEPOSITO_SPEI_LIGADO',
      entity: 'DepositoRecibido',
      entityId: 'dep_1',
      data: {
        bancoEmisor: '40012',
        fechaOperacion: '2026-12-14',
        clave: 'ABC123',
        montoCents: 54900,
        registradoEnIntentoId: 'int_1',
        registradoEnPedidoId: null,
        revision: 4,
      },
    })

    // Otra captura lo ligó entre la lectura y el cambio: no se liga ni se escribe nada.
    tx.depositoRecibido.findUniqueOrThrow.mockResolvedValueOnce(suelto)
    tx.depositoRecibido.updateMany.mockResolvedValueOnce({ count: 0 })
    await registrarAbono(tx as any, d, quien)
    expect(writeLegacyActivityAuditTx).toHaveBeenCalledTimes(1)
  })

  it('darDestino a un pedido: DEPOSITO_SPEI_APLICADO lleva el terminalOrderId', async () => {
    const tx = txFalsa()
    const fila = {
      id: 'dep_1',
      venueId: 'v',
      bancoEmisor: '40012',
      clave: 'ABC123',
      fechaOperacion: dia,
      montoCents: 54900,
      aplicadoCents: 0,
      devueltoCents: 0,
      explicadoCents: 0,
      destino: 'SIN_APLICAR',
      revision: 1,
    }
    tx.depositoRecibido.findUnique.mockResolvedValue(fila)
    tx.depositoRecibido.updateMany.mockResolvedValue({ count: 1 })
    tx.depositoRecibido.findUniqueOrThrow.mockResolvedValue({
      ...fila,
      destino: 'PEDIDO_TERMINAL',
      terminalOrderId: 'ped_1',
      aplicadoCents: 54900,
      revision: 2,
    })
    await darDestino(tx as any, 'dep_1', 1, { venueId: 'v', staffId: 's' }, { destino: 'PEDIDO_TERMINAL', terminalOrderId: 'ped_1' })
    expect(writeLegacyActivityAuditTx).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        action: 'DEPOSITO_SPEI_APLICADO',
        entityId: 'dep_1',
        data: expect.objectContaining({ destino: 'PEDIDO_TERMINAL', terminalOrderId: 'ped_1' }),
      }),
    )
  })

  it('registrarSalida que cubre una deuda en parte baja su caso SÓLO si sigue abierto (updateMany con resolvedAt: null)', async () => {
    entorno.SPEI_BANCO_DE_AVOQADO = '40012'
    const deuda = {
      id: 'dep_1',
      venueId: 'v',
      destino: 'DEVOLUCION',
      montoCents: 5000,
      aplicadoCents: 0,
      devueltoCents: 0,
      explicadoCents: 0,
      devolucionTomadaPor: 's',
      revision: 2,
    }
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([{ id: 'dep_1' }]),
      depositoRecibido: {
        findUniqueOrThrow: jest
          .fn()
          .mockResolvedValueOnce(deuda)
          .mockResolvedValueOnce({ ...deuda, devueltoCents: 1000, revision: 3 }),
        findUnique: jest.fn().mockResolvedValue(null),
        update: jest.fn(),
      },
      salidaBancaria: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({
          id: 'sal_1',
          bancoEmisor: '40012',
          clave: 'SAL1',
          fechaOperacion: new Date('2026-12-15T00:00:00.000Z'),
          montoCents: 1000,
          devueltoCents: 1000,
        }),
      },
      moneyAnomaly: {
        findMany: jest
          .fn()
          .mockResolvedValue([{ id: 'caso_1', amount: new Prisma.Decimal('50.00'), stripeEventId: 'spei-devolucion:dep_1' }]),
        update: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    }
    prismaMock.$transaction.mockImplementationOnce((cb: any) => cb(tx))

    await registrarSalida('dep_1', 's', { deposito: { ...valido, clave: 'SAL1', fechaOperacion: '2026-12-15', montoCents: 1000 } })

    expect(tx.moneyAnomaly.update).not.toHaveBeenCalled()
    expect(tx.moneyAnomaly.updateMany).toHaveBeenCalledWith({
      where: { id: 'caso_1', resolvedAt: null },
      data: { amount: expect.anything() },
    })
  })
})

describe('el mismo SPEI con otro importe (Codex C r1 #1)', () => {
  beforeEach(() => jest.clearAllMocks())
  const existente = {
    id: 'dep_1',
    venueId: 'vA',
    bancoEmisor: '40012',
    fechaOperacion: new Date('2026-12-14T00:00:00.000Z'),
    clave: 'ABC123',
    montoCents: 54900,
    destino: 'SIN_APLICAR',
    revision: 1,
  }
  const devolver = () =>
    devolverDeposito({ deposito: normalizarDeposito({ ...valido, montoCents: 55000 }), venueId: 'vB', motivo: 'No era' }, 's')
  function conAbonoExistente() {
    const tx = txFalsa()
    tx.depositoRecibido.createMany.mockResolvedValue({ count: 0 })
    tx.depositoRecibido.findUniqueOrThrow.mockResolvedValue(existente)
    prismaMock.$transaction.mockImplementationOnce((cb: any) => cb(tx))
    return tx
  }

  it('abre UN caso SPEI_IMPORTE_DISTINTO fuera de la transacción, en el negocio del abono y por la diferencia, y responde el 409 con «Quedó un caso…»', async () => {
    conAbonoExistente()
    await expect(devolver()).rejects.toMatchObject({
      statusCode: 409,
      code: 'DEPOSITO_IMPORTE_DISTINTO',
      message:
        'Revisa los datos del SPEI: este depósito ya está registrado con otro importe. Quedó un caso en «Casos de dinero» para revisarlo',
    })
    expect(abrirCasos).toHaveBeenCalledTimes(1)
    expect(abrirCasos).toHaveBeenCalledWith(prismaMock, [
      {
        category: 'SPEI_IMPORTE_DISTINTO',
        key: 'spei-importe-distinto:abono:dep_1:55000',
        venueId: 'vA',
        amount: '1.00',
        expectedState: {
          depositoId: 'dep_1',
          venueId: 'vA',
          motivo:
            'Se capturó el mismo SPEI con otro importe: coteja el estado de cuenta y corrige lo que falte (devolver, cobrar o explicar)',
        },
        observedState: {
          tipo: 'abono',
          bancoEmisor: '40012',
          banco: expect.any(String),
          fechaOperacion: '2026-12-14',
          clave: 'ABC123',
          guardado: '549.00',
          capturado: '550.00',
        },
      },
    ])
  })

  it('(Codex C r3 #4) si el caso no se guarda: logger.error y 503 CASO_NO_GUARDADO para reintentar, nunca el 409 sin caso', async () => {
    conAbonoExistente()
    ;(abrirCasos as jest.Mock).mockRejectedValueOnce(new Error('base caída'))
    const error = await devolver().catch(e => e)
    expect(error).toMatchObject({
      statusCode: 503,
      code: 'CASO_NO_GUARDADO',
      message: 'No pudimos guardar el caso de este SPEI en «Casos de dinero». Intenta otra vez.',
    })
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('no se pudo abrir su caso'),
      expect.objectContaining({ key: 'spei-importe-distinto:abono:dep_1:55000' }),
    )
  })

  it('(Codex C r3 #4) al reintentar, la misma captura vuelve a chocar y guarda el caso con la MISMA llave: sale el 409 con «Quedó un caso…»', async () => {
    conAbonoExistente()
    ;(abrirCasos as jest.Mock).mockRejectedValueOnce(new Error('base caída'))
    await expect(devolver()).rejects.toMatchObject({ statusCode: 503, code: 'CASO_NO_GUARDADO' })

    conAbonoExistente()
    await expect(devolver()).rejects.toMatchObject({
      statusCode: 409,
      code: 'DEPOSITO_IMPORTE_DISTINTO',
      message:
        'Revisa los datos del SPEI: este depósito ya está registrado con otro importe. Quedó un caso en «Casos de dinero» para revisarlo',
    })
    expect(abrirCasos).toHaveBeenCalledTimes(2)
    const llaves = (abrirCasos as jest.Mock).mock.calls.map(([, casos]) => casos[0].key)
    expect(llaves).toEqual(['spei-importe-distinto:abono:dep_1:55000', 'spei-importe-distinto:abono:dep_1:55000'])
  })
})

describe('una salida capturada en OTRA devolución (Codex C r2 #1)', () => {
  beforeEach(() => jest.clearAllMocks())
  /** La salida SAL1 de $500 ya cerró la devolución `dep_ligado` (negocio vA); ahora la capturan por $400 en `dep_intentado` (vB). */
  function conSalidaEnOtraDevolucion() {
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([{ id: 'dep_intentado' }]),
      depositoRecibido: {
        findUniqueOrThrow: jest.fn().mockResolvedValue({ id: 'dep_intentado', venueId: 'vB', destino: 'DEVOLUCION' }),
        findUnique: jest.fn().mockResolvedValue({ venueId: 'vA' }),
      },
      salidaBancaria: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'sal_1',
          depositoId: 'dep_ligado',
          bancoEmisor: '40012',
          clave: 'SAL1',
          fechaOperacion: new Date('2026-12-15T00:00:00.000Z'),
          montoCents: 50000,
          devueltoCents: 50000,
        }),
      },
    }
    prismaMock.$transaction.mockImplementationOnce((cb: any) => cb(tx))
    return tx
  }
  const capturar = () =>
    registrarSalida('dep_intentado', 's', { deposito: { ...valido, clave: 'SAL1', fechaOperacion: '2026-12-15', montoCents: 40000 } })

  it('409 SALIDA_YA_USADA con UN caso SPEI_SALIDA_EN_OTRA_DEVOLUCION, abierto fuera de la transacción, en el negocio del depósito ya ligado y por lo capturado', async () => {
    const tx = conSalidaEnOtraDevolucion()
    await expect(capturar()).rejects.toMatchObject({
      statusCode: 409,
      code: 'SALIDA_YA_USADA',
      message: 'Esa transferencia de salida ya cerró otra devolución. Quedó un caso en «Casos de dinero» para revisarlo',
    })
    expect(tx.depositoRecibido.findUnique).toHaveBeenCalledWith({ where: { id: 'dep_ligado' }, select: { venueId: true } })
    expect(abrirCasos).toHaveBeenCalledTimes(1)
    expect(abrirCasos).toHaveBeenCalledWith(prismaMock, [
      {
        category: 'SPEI_SALIDA_EN_OTRA_DEVOLUCION',
        key: 'spei-salida-en-otra:sal_1:dep_intentado:40000',
        venueId: 'vA',
        amount: '400.00',
        expectedState: {
          salidaId: 'sal_1',
          depositoId: 'dep_ligado',
          venueId: 'vA',
          motivo:
            'La misma transferencia de salida se capturó para dos devoluciones: coteja el estado de cuenta; si la primera captura fue un error, corrige esa devolución',
        },
        observedState: {
          salidaId: 'sal_1',
          bancoEmisor: '40012',
          banco: expect.any(String),
          fechaOperacion: '2026-12-15',
          clave: 'SAL1',
          depositoLigado: 'dep_ligado',
          depositoIntentado: 'dep_intentado',
          guardado: '500.00',
          capturado: '400.00',
        },
      },
    ])
  })

  it('(Codex C r3 #4) si el caso no se guarda: logger.error y 503 CASO_NO_GUARDADO para reintentar, nunca el 409 sin caso', async () => {
    conSalidaEnOtraDevolucion()
    ;(abrirCasos as jest.Mock).mockRejectedValueOnce(new Error('base caída'))
    const error = await capturar().catch(e => e)
    expect(error).toMatchObject({
      statusCode: 503,
      code: 'CASO_NO_GUARDADO',
      message: 'No pudimos guardar el caso de este SPEI en «Casos de dinero». Intenta otra vez.',
    })
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('no se pudo abrir su caso'),
      expect.objectContaining({ key: 'spei-salida-en-otra:sal_1:dep_intentado:40000', venueId: 'vA' }),
    )
  })
})

describe('la llave SPEI en el otro sentido abre su caso (Codex C r3 #3)', () => {
  beforeEach(() => jest.clearAllMocks())
  const motivo =
    'La misma clave SPEI se capturó como depósito recibido y como devolución: coteja en el banco a qué cuenta llegó (CEP) y corrige la captura equivocada'

  /** El abono ABC123 de $549 ya existe en vA, aplicado a un pedido; ahora capturan esa llave como la salida de la devolución `dep_dev` (vB). */
  function conAbonoDeLaLlave() {
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([{ id: 'dep_dev' }]),
      depositoRecibido: {
        findUniqueOrThrow: jest.fn().mockResolvedValue({ id: 'dep_dev', venueId: 'vB', destino: 'DEVOLUCION' }),
        findUnique: jest.fn().mockResolvedValue({
          id: 'dep_1',
          venueId: 'vA',
          bancoEmisor: '40012',
          fechaOperacion: new Date('2026-12-14T00:00:00.000Z'),
          clave: 'ABC123',
          montoCents: 54900,
          destino: 'PEDIDO_TERMINAL',
          aplicadoCents: 54900,
        }),
      },
      salidaBancaria: { findUnique: jest.fn().mockResolvedValue(null), create: jest.fn() },
    }
    prismaMock.$transaction.mockImplementationOnce((cb: any) => cb(tx))
    return tx
  }
  const salir = () => registrarSalida('dep_dev', 's', { deposito: { ...valido, montoCents: 50000 } })

  it('registrarSalida con la llave de un abono: 409 SALIDA_ES_UN_ABONO y UN caso SPEI_SENTIDO_EN_CONFLICTO en el negocio del abono, por lo capturado y con las dos versiones; no escribe la salida', async () => {
    const tx = conAbonoDeLaLlave()
    await expect(salir()).rejects.toMatchObject({
      statusCode: 409,
      code: 'SALIDA_ES_UN_ABONO',
      message:
        'Esa clave es de un depósito que recibimos, no de la transferencia de salida. Quedó un caso en «Casos de dinero» para revisarlo',
    })
    expect(tx.salidaBancaria.create).not.toHaveBeenCalled()
    expect(abrirCasos).toHaveBeenCalledTimes(1)
    expect(abrirCasos).toHaveBeenCalledWith(prismaMock, [
      {
        category: 'SPEI_SENTIDO_EN_CONFLICTO',
        key: 'spei-sentido-en-conflicto:abono:dep_1:dep_dev:50000',
        venueId: 'vA',
        amount: '500.00',
        expectedState: {
          existente: {
            id: 'dep_1',
            tipo: 'abono',
            venueId: 'vA',
            importe: '549.00',
            destino: 'PEDIDO_TERMINAL',
            aplicadoCents: 54900,
          },
          venueId: 'vA',
          motivo,
        },
        observedState: {
          intentado: { tipo: 'salida', importe: '500.00', depositoId: 'dep_dev' },
          bancoEmisor: '40012',
          banco: expect.any(String),
          fechaOperacion: '2026-12-14',
          clave: 'ABC123',
        },
      },
    ])
  })

  /** La salida ABC123 de $549 ya cerró la devolución `dep_ligado` (vA); ahora la capturan como depósito recibido. */
  function conSalidaDeLaLlave() {
    const tx = txFalsa()
    tx.salidaBancaria.findUnique.mockResolvedValue({ ...salidaExistente })
    tx.depositoRecibido.findUnique.mockResolvedValue({ venueId: 'vA' })
    prismaMock.$transaction.mockImplementationOnce((cb: any) => cb(tx))
    return tx
  }
  const devolver = (extra: { pedidoDeLaDevolucionId?: string } = {}) =>
    devolverDeposito({ deposito: normalizarDeposito({ ...valido, montoCents: 55000 }), venueId: 'vB', motivo: 'No era', ...extra }, 's')

  it('un abono (por un llamador de verdad: devolverDeposito) con la llave de una salida: 409 ABONO_ES_UNA_SALIDA y UN caso en el negocio de esta captura, con las dos versiones; no escribe el abono', async () => {
    const tx = conSalidaDeLaLlave()
    await expect(devolver()).rejects.toMatchObject({
      statusCode: 409,
      code: 'ABONO_ES_UNA_SALIDA',
      message:
        'Esa clave es de una transferencia que salió de Avoqado (una devolución), no de un depósito recibido. Quedó un caso en «Casos de dinero» para revisarlo',
    })
    expect(tx.depositoRecibido.findUnique).toHaveBeenCalledWith({ where: { id: 'dep_ligado' }, select: { venueId: true } })
    expect(tx.depositoRecibido.createMany).not.toHaveBeenCalled()
    expect(abrirCasos).toHaveBeenCalledWith(prismaMock, [
      {
        category: 'SPEI_SENTIDO_EN_CONFLICTO',
        key: 'spei-sentido-en-conflicto:salida:sal_1:vB:55000',
        venueId: 'vB',
        amount: '550.00',
        expectedState: {
          existente: { id: 'sal_1', tipo: 'salida', venueId: 'vA', importe: '549.00', depositoId: 'dep_ligado' },
          venueId: 'vB',
          motivo,
        },
        observedState: {
          intentado: { tipo: 'abono', importe: '550.00', venueId: 'vB', registradoEnIntentoId: null, registradoEnPedidoId: null },
          bancoEmisor: '40012',
          banco: expect.any(String),
          fechaOperacion: '2026-12-14',
          clave: 'ABC123',
        },
      },
    ])
  })

  it('la llave lleva lo intentado: el aviso si lo hay, si no el pedido, si no el negocio', async () => {
    const quien = { venueId: 'vB', staffId: 's' }
    const llave = async (r: Parameters<typeof registrarAbono>[2]) => {
      const tx = txFalsa()
      tx.salidaBancaria.findUnique.mockResolvedValue({ ...salidaExistente })
      tx.depositoRecibido.findUnique.mockResolvedValue({ venueId: 'vA' })
      const e = await registrarAbono(tx as any, normalizarDeposito(valido), r).catch(x => x)
      return e.caso.key
    }
    expect(await llave({ ...quien, registradoEnIntentoId: 'int_1', registradoEnPedidoId: 'ped_1' })).toBe(
      'spei-sentido-en-conflicto:salida:sal_1:int_1:54900',
    )
    expect(await llave({ ...quien, registradoEnPedidoId: 'ped_1' })).toBe('spei-sentido-en-conflicto:salida:sal_1:ped_1:54900')
    expect(await llave(quien)).toBe('spei-sentido-en-conflicto:salida:sal_1:vB:54900')
  })

  it('al reintentar, la misma captura vuelve a chocar con la MISMA llave (un solo caso en la base), y si el caso no se guarda es 503 CASO_NO_GUARDADO', async () => {
    conSalidaDeLaLlave()
    ;(abrirCasos as jest.Mock).mockRejectedValueOnce(new Error('base caída'))
    await expect(devolver()).rejects.toMatchObject({ statusCode: 503, code: 'CASO_NO_GUARDADO' })
    conSalidaDeLaLlave()
    await expect(devolver()).rejects.toMatchObject({ statusCode: 409, code: 'ABONO_ES_UNA_SALIDA' })
    conAbonoDeLaLlave()
    await expect(salir()).rejects.toMatchObject({ statusCode: 409, code: 'SALIDA_ES_UN_ABONO' })
    conAbonoDeLaLlave()
    await expect(salir()).rejects.toMatchObject({ statusCode: 409, code: 'SALIDA_ES_UN_ABONO' })
    expect((abrirCasos as jest.Mock).mock.calls.map(([, casos]) => casos[0].key)).toEqual([
      'spei-sentido-en-conflicto:salida:sal_1:vB:55000',
      'spei-sentido-en-conflicto:salida:sal_1:vB:55000',
      'spei-sentido-en-conflicto:abono:dep_1:dep_dev:50000',
      'spei-sentido-en-conflicto:abono:dep_1:dep_dev:50000',
    ])
  })
})

describe('el abono que ya tiene destino y se quiere usar para OTRO abre su caso (Codex C r4 #1)', () => {
  beforeEach(() => jest.clearAllMocks())
  afterEach(() => delete entorno.SPEI_BANCO_DE_AVOQADO)
  const motivo =
    'El mismo depósito se quiso usar para dos cosas: coteja en el banco de quién es la transferencia y, si la primera fue un error, corrige la captura'
  /** El abono ABC123 de $549 de vA, aplicado el 14-dic al pedido `ped_A`. */
  const alPedido = {
    id: 'dep_1',
    venueId: 'vA',
    bancoEmisor: '40012',
    fechaOperacion: new Date('2026-12-14T00:00:00.000Z'),
    clave: 'ABC123',
    montoCents: 54900,
    aplicadoCents: 54900,
    devueltoCents: 0,
    explicadoCents: 0,
    destino: 'PEDIDO_TERMINAL',
    terminalOrderId: 'ped_A',
    intentoId: null,
    pedidoDeLaDevolucionId: null,
    revision: 2,
    aplicadoEn: new Date('2026-12-14T18:00:00.000Z'),
    updatedAt: new Date('2026-12-14T18:00:00.000Z'),
  }
  const enDevolucion = { ...alPedido, destino: 'DEVOLUCION', terminalOrderId: null, intentoId: 'int_A', aplicadoCents: 0 }
  function conAbono(abono: object) {
    const tx = txFalsa()
    tx.depositoRecibido.findUnique.mockResolvedValue(abono)
    tx.venue.findUnique.mockResolvedValue({ name: 'Sucursal A', timezone: 'America/Mexico_City' })
    return tx
  }
  const enB = { venueId: 'vB', staffId: 's' }
  const alAvisoDeB = (tx: unknown) => darDestino(tx as any, 'dep_1', 1, enB, { destino: 'PLAN', intentoId: 'int_B', aplicadoCents: 54900 })

  it('darDestino PLAN del aviso de B con el abono ya aplicado al pedido de A: 409 DEPOSITO_YA_APLICADO con su caso SPEI_DESTINO_EN_CONFLICTO en A, con las dos versiones; no escribe', async () => {
    const tx = conAbono(alPedido)
    const e = await alAvisoDeB(tx).catch(x => x)
    expect(e).toBeInstanceOf(ConflictoConCaso)
    expect(e).toMatchObject({
      statusCode: 409,
      code: 'DEPOSITO_YA_APLICADO',
      message: 'Este depósito ya se aplicó a Sucursal A el 14-dic. Quedó un caso en «Casos de dinero» para revisarlo',
    })
    expect(e.caso).toEqual({
      category: 'SPEI_DESTINO_EN_CONFLICTO',
      key: 'spei-destino-en-conflicto:dep_1:int_B',
      venueId: 'vA',
      amount: '549.00',
      expectedState: {
        abono: { id: 'dep_1', destino: 'PEDIDO_TERMINAL', ligadoA: 'ped_A', venueId: 'vA', importe: '549.00', aplicadoCents: 54900 },
        venueId: 'vA',
        motivo,
      },
      observedState: {
        intentado: { tipo: 'PLAN', id: 'int_B', venueId: 'vB' },
        bancoEmisor: '40012',
        banco: expect.any(String),
        fechaOperacion: '2026-12-14',
        clave: 'ABC123',
      },
    })
    expect(tx.depositoRecibido.updateMany).not.toHaveBeenCalled()
  })

  it('en devolución o ya devuelto: el 409 de siempre (DEPOSITO_EN_DEVOLUCION / DEPOSITO_DEVUELTO) con su caso; una devolución sin aviso ni pedido lleva el negocio en la llave', async () => {
    const aPedidoDeB = (tx: unknown) =>
      darDestino(tx as any, 'dep_1', 1, enB, { destino: 'PEDIDO_TERMINAL', terminalOrderId: 'ped_B' }).catch(x => x)
    const reservado = await aPedidoDeB(conAbono(enDevolucion))
    expect(reservado).toMatchObject({
      code: 'DEPOSITO_EN_DEVOLUCION',
      message: 'Este depósito se está devolviendo. Quedó un caso en «Casos de dinero» para revisarlo',
      caso: {
        key: 'spei-destino-en-conflicto:dep_1:ped_B',
        venueId: 'vA',
        expectedState: { abono: { destino: 'DEVOLUCION', ligadoA: 'int_A', aplicadoCents: 0 } },
        observedState: { intentado: { tipo: 'PEDIDO_TERMINAL', id: 'ped_B', venueId: 'vB' } },
      },
    })
    const devuelto = await aPedidoDeB(conAbono({ ...enDevolucion, devueltoCents: 54900 }))
    expect(devuelto).toMatchObject({ code: 'DEPOSITO_DEVUELTO', caso: { category: 'SPEI_DESTINO_EN_CONFLICTO' } })

    entorno.SPEI_BANCO_DE_AVOQADO = '40012'
    const devolverEnB = await darDestino(conAbono(alPedido) as any, 'dep_1', 1, enB, { destino: 'DEVOLUCION', motivo: 'No era' }).catch(
      x => x,
    )
    expect(devolverEnB.caso).toMatchObject({
      key: 'spei-destino-en-conflicto:dep_1:vB',
      observedState: { intentado: { tipo: 'DEVOLUCION', id: null, venueId: 'vB' } },
    })
  })

  it('el MISMO destino (respuesta perdida o doble clic, del pedido o del aviso) nunca abre caso: el 409 de siempre', async () => {
    const delPedido = await darDestino(
      conAbono(alPedido) as any,
      'dep_1',
      1,
      { venueId: 'vA', staffId: 's' },
      {
        destino: 'PEDIDO_TERMINAL',
        terminalOrderId: 'ped_A',
      },
    ).catch(x => x)
    expect(delPedido).toMatchObject({ code: 'DEPOSITO_YA_APLICADO', message: 'Este depósito ya se aplicó a Sucursal A el 14-dic' })
    expect(delPedido).not.toBeInstanceOf(ConflictoConCaso)

    const alPlan = { ...alPedido, destino: 'PLAN', terminalOrderId: null, intentoId: 'int_A' }
    const delAviso = await porQueNoSePuede(conAbono(alPlan) as any, 'dep_1', 'vA', { tipo: 'PLAN', id: 'int_A', venueId: 'vA' })
    expect(delAviso).toMatchObject({ code: 'DEPOSITO_YA_APLICADO' })
    expect(delAviso).not.toBeInstanceOf(ConflictoConCaso)
    const otroAviso = await porQueNoSePuede(conAbono(alPlan) as any, 'dep_1', 'vA', { tipo: 'PLAN', id: 'int_A2', venueId: 'vA' })
    expect(otroAviso).toBeInstanceOf(ConflictoConCaso)
  })

  it('(ajuste de r7) el MISMO aviso o pedido con OTRO tipo (Devolver y luego Confirmar, o al revés) tampoco abre caso; otro aviso o pedido sí', async () => {
    const mismo = [
      [enDevolucion, { tipo: 'PLAN', id: 'int_A' }, 'DEPOSITO_EN_DEVOLUCION'],
      [
        { ...alPedido, destino: 'PLAN', terminalOrderId: null, intentoId: 'int_A' },
        { tipo: 'DEVOLUCION', id: 'int_A' },
        'DEPOSITO_YA_APLICADO',
      ],
      [alPedido, { tipo: 'DEVOLUCION', id: 'ped_A' }, 'DEPOSITO_YA_APLICADO'],
      [
        { ...enDevolucion, intentoId: null, pedidoDeLaDevolucionId: 'ped_A' },
        { tipo: 'PEDIDO_TERMINAL', id: 'ped_A' },
        'DEPOSITO_EN_DEVOLUCION',
      ],
    ] as const
    for (const [abono, i, code] of mismo) {
      const e = await porQueNoSePuede(conAbono(abono) as any, 'dep_1', 'vA', { ...i, venueId: 'vA' })
      expect(e).toMatchObject({ statusCode: 409, code })
      expect(e).not.toBeInstanceOf(ConflictoConCaso)
    }
    // Regresión: otro aviso u otro pedido sigue abriendo su caso.
    expect(
      await porQueNoSePuede(conAbono(enDevolucion) as any, 'dep_1', 'vA', { tipo: 'PLAN', id: 'int_A2', venueId: 'vA' }),
    ).toBeInstanceOf(ConflictoConCaso)
    expect(
      await porQueNoSePuede(conAbono(alPedido) as any, 'dep_1', 'vA', { tipo: 'DEVOLUCION', id: 'ped_A2', venueId: 'vA' }),
    ).toBeInstanceOf(ConflictoConCaso)
  })

  it('sin lo intentado (corregirAbono): el 409 de siempre, sin caso', async () => {
    const e = await porQueNoSePuede(conAbono(alPedido) as any, 'dep_1')
    expect(e).toMatchObject({ code: 'DEPOSITO_YA_APLICADO', message: 'Este depósito ya se aplicó a Sucursal A el 14-dic' })
    expect(e).not.toBeInstanceOf(ConflictoConCaso)
  })

  it('devolverDeposito (un llamador de verdad) abre el caso con la transacción ya revertida y vuelve a lanzar el 409', async () => {
    entorno.SPEI_BANCO_DE_AVOQADO = '40012'
    const tx = conAbono(alPedido)
    tx.depositoRecibido.createMany.mockResolvedValue({ count: 0 })
    tx.depositoRecibido.findUniqueOrThrow.mockResolvedValue(alPedido)
    // Dos transacciones: registrar el abono (ya existe) y darle destino.
    prismaMock.$transaction.mockImplementationOnce((cb: any) => cb(tx)).mockImplementationOnce((cb: any) => cb(tx))
    await expect(devolverDeposito({ deposito: normalizarDeposito(valido), venueId: 'vB', motivo: 'No era' }, 's')).rejects.toMatchObject({
      statusCode: 409,
      code: 'DEPOSITO_YA_APLICADO',
    })
    expect(abrirCasos).toHaveBeenCalledWith(prismaMock, [
      expect.objectContaining({ category: 'SPEI_DESTINO_EN_CONFLICTO', key: 'spei-destino-en-conflicto:dep_1:vB', venueId: 'vA' }),
    ])
  })

  describe('(Codex C r7 #2) el destino se revisa antes que la cuenta de salida y el motivo', () => {
    const devolverEnB = (tx: unknown, a: object = { motivo: 'No era' }) =>
      darDestino(tx as any, 'dep_1', 1, enB, { destino: 'DEVOLUCION', ...a } as any).catch(x => x)

    it('sin la cuenta de salida, «Devolver» un abono ya aplicado a OTRO negocio: 409 DEPOSITO_YA_APLICADO con su caso, no el 503, y no escribe', async () => {
      const tx = conAbono(alPedido)
      const e = await devolverEnB(tx)
      expect(e).toBeInstanceOf(ConflictoConCaso)
      expect(e).toMatchObject({ statusCode: 409, code: 'DEPOSITO_YA_APLICADO' })
      expect(e.caso).toMatchObject({
        category: 'SPEI_DESTINO_EN_CONFLICTO',
        key: 'spei-destino-en-conflicto:dep_1:vB',
        venueId: 'vA',
        observedState: { intentado: { tipo: 'DEVOLUCION', id: null, venueId: 'vB' } },
      })
      expect(tx.depositoRecibido.updateMany).not.toHaveBeenCalled()
    })

    it('sin motivo, o de un aviso y un pedido a la vez, sobre un abono ya aplicado a OTRO negocio: también el 409 con su caso', async () => {
      entorno.SPEI_BANCO_DE_AVOQADO = '40012'
      for (const a of [{ motivo: '  ' }, { motivo: 'No era', intentoId: 'int_B', pedidoDeLaDevolucionId: 'ped_B' }]) {
        const tx = conAbono(alPedido)
        const e = await devolverEnB(tx, a)
        expect(e).toBeInstanceOf(ConflictoConCaso)
        expect(e).toMatchObject({ code: 'DEPOSITO_YA_APLICADO' })
        expect(tx.depositoRecibido.updateMany).not.toHaveBeenCalled()
      }
    })

    it('regresión: con el abono libre, sin motivo sigue siendo 400 MOTIVO_REQUERIDO y de los dos 400 DEVOLUCION_DE_DOS; nunca escribe', async () => {
      entorno.SPEI_BANCO_DE_AVOQADO = '40012'
      const libre = { ...alPedido, venueId: 'vB', destino: 'SIN_APLICAR', terminalOrderId: null, aplicadoCents: 0, revision: 1 }
      const sinMotivo = conAbono(libre)
      expect(await devolverEnB(sinMotivo, { motivo: '  ' })).toMatchObject({ statusCode: 400, code: 'MOTIVO_REQUERIDO' })
      const deLosDos = conAbono(libre)
      expect(await devolverEnB(deLosDos, { motivo: 'No era', intentoId: 'int_B', pedidoDeLaDevolucionId: 'ped_B' })).toMatchObject({
        statusCode: 400,
        code: 'DEVOLUCION_DE_DOS',
      })
      expect(sinMotivo.depositoRecibido.updateMany).not.toHaveBeenCalled()
      expect(deLosDos.depositoRecibido.updateMany).not.toHaveBeenCalled()
    })

    it('devolverDeposito (un llamador de verdad) sin la cuenta y sin motivo: registra el abono, abre el caso del destino y lanza el 409', async () => {
      const tx = conAbono(alPedido)
      tx.depositoRecibido.createMany.mockResolvedValue({ count: 0 })
      tx.depositoRecibido.findUniqueOrThrow.mockResolvedValue(alPedido)
      prismaMock.$transaction.mockImplementationOnce((cb: any) => cb(tx)).mockImplementationOnce((cb: any) => cb(tx))
      await expect(devolverDeposito({ deposito: normalizarDeposito(valido), venueId: 'vB', motivo: '  ' }, 's')).rejects.toMatchObject({
        statusCode: 409,
        code: 'DEPOSITO_YA_APLICADO',
      })
      expect(abrirCasos).toHaveBeenCalledWith(prismaMock, [
        expect.objectContaining({ category: 'SPEI_DESTINO_EN_CONFLICTO', key: 'spei-destino-en-conflicto:dep_1:vB', venueId: 'vA' }),
      ])
      expect(tx.depositoRecibido.updateMany).not.toHaveBeenCalled()
    })
  })
})

// ─── C6-2 · la devolución de un aviso termina en DEVUELTO (Fallo #5) ─────────────────────────────────────────────────────

describe('registrarSalida · el aviso en devolución pasa a DEVUELTO (Fallo #5)', () => {
  const sal = (montoCents: number) => ({
    deposito: { ...valido, clave: 'SAL1', fechaOperacion: '2026-12-15', montoCents },
  })
  /** Un abono DEVOLUCION de `intentoId` por $50; la salida de `salidaCents` lo deja con lo devuelto que diga. */
  function txDeDevolucion(o: { salidaCents: number; destino?: string; intentoId?: string | null; casCount?: number }) {
    const deuda = {
      id: 'dep_1',
      venueId: 'v',
      destino: o.destino ?? 'DEVOLUCION',
      intentoId: o.intentoId === undefined ? 'int_1' : o.intentoId,
      montoCents: 5000,
      aplicadoCents: o.destino === 'PLAN' ? 4000 : 0,
      devueltoCents: 0,
      explicadoCents: 0,
      devolucionTomadaPor: 's',
      revision: 2,
    }
    const cubierto = Math.min(o.salidaCents, deuda.montoCents - deuda.aplicadoCents)
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([{ id: 'dep_1' }]),
      depositoRecibido: {
        findUniqueOrThrow: jest
          .fn()
          .mockResolvedValueOnce(deuda)
          .mockResolvedValueOnce({ ...deuda, devueltoCents: cubierto, revision: 3 }),
        findUnique: jest.fn().mockResolvedValue(null),
        update: jest.fn(),
      },
      salidaBancaria: {
        findUnique: jest.fn().mockResolvedValue(null),
        create: jest.fn().mockResolvedValue({
          id: 'sal_1',
          bancoEmisor: '40012',
          clave: 'SAL1',
          fechaOperacion: new Date('2026-12-15T00:00:00.000Z'),
          montoCents: o.salidaCents,
          devueltoCents: cubierto,
        }),
      },
      moneyAnomaly: { findMany: jest.fn().mockResolvedValue([]), updateMany: jest.fn().mockResolvedValue({ count: 0 }) },
      intentoDePago: {
        updateMany: jest.fn().mockResolvedValue({ count: o.casCount ?? 1 }),
        findUnique: jest.fn().mockResolvedValue({ id: 'int_1', venueId: 'v', folio: 'AVQ-7K2M9Q' }),
      },
    }
    prismaMock.$transaction.mockImplementationOnce((cb: any) => cb(tx))
    return tx
  }

  beforeEach(() => {
    jest.clearAllMocks()
    entorno.SPEI_BANCO_DE_AVOQADO = '40012'
    ;(resolvePlanNotificationTarget as jest.Mock).mockResolvedValue({ email: 'duena@example.com', venueName: 'Tienda Centro' })
    ;(emailService.sendTransferenciaDevueltaEmail as jest.Mock).mockResolvedValue(true)
    prismaMock.venue.findUnique.mockResolvedValue({ slug: 'tienda-centro' })
  })
  afterEach(() => {
    delete entorno.SPEI_BANCO_DE_AVOQADO
  })

  it('la salida cubre todo lo pendiente: CAS de EN_DEVOLUCION a DEVUELTO en la misma transacción, su bitácora y, después del commit, «Te devolvimos…»', async () => {
    const tx = txDeDevolucion({ salidaCents: 5000 })
    await registrarSalida('dep_1', 's', sal(5000))
    expect(tx.intentoDePago.updateMany).toHaveBeenCalledWith({
      where: { id: 'int_1', estado: 'EN_DEVOLUCION' },
      data: { estado: 'DEVUELTO', revision: { increment: 1 } },
    })
    expect(writeLegacyActivityAuditTx).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({ action: 'PLAN_AVISO_DEVUELTO', entity: 'IntentoDePago', entityId: 'int_1', venueId: 'v', staffId: 's' }),
    )
    expect(resolvePlanNotificationTarget).toHaveBeenCalledWith('v')
    expect(emailService.sendTransferenciaDevueltaEmail).toHaveBeenCalledWith('duena@example.com', {
      venueName: 'Tienda Centro',
      billingUrl: expect.stringContaining('/venues/tienda-centro/settings/billing/subscriptions'),
      idempotencyKey: 'devuelto-int_1',
    })
    expect((emailService.sendTransferenciaDevueltaEmail as jest.Mock).mock.invocationCallOrder[0]).toBeGreaterThan(
      tx.intentoDePago.updateMany.mock.invocationCallOrder[0],
    )
  })

  it('una salida que no cubre todo, el sobrante de un PLAN o una devolución sin aviso: no toca el intento ni manda correo', async () => {
    for (const o of [{ salidaCents: 1000 }, { salidaCents: 1000, destino: 'PLAN' }, { salidaCents: 5000, intentoId: null }]) {
      const tx = txDeDevolucion(o)
      await registrarSalida('dep_1', 's', sal(o.salidaCents))
      expect(tx.intentoDePago.updateMany).not.toHaveBeenCalled()
    }
    expect(emailService.sendTransferenciaDevueltaEmail).not.toHaveBeenCalled()
  })

  it('el intento ya no estaba EN_DEVOLUCION (otra salida lo cerró): sin bitácora del aviso ni correo', async () => {
    txDeDevolucion({ salidaCents: 5000, casCount: 0 })
    await registrarSalida('dep_1', 's', sal(5000))
    expect(writeLegacyActivityAuditTx).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'PLAN_AVISO_DEVUELTO' }),
    )
    expect(emailService.sendTransferenciaDevueltaEmail).not.toHaveBeenCalled()
  })

  it('si el correo falla (false o truena), la salida ya quedó: responde igual', async () => {
    ;(emailService.sendTransferenciaDevueltaEmail as jest.Mock).mockResolvedValueOnce(false)
    txDeDevolucion({ salidaCents: 5000 })
    await expect(registrarSalida('dep_1', 's', sal(5000))).resolves.toMatchObject({ yaEstaba: false })
    ;(emailService.sendTransferenciaDevueltaEmail as jest.Mock).mockRejectedValueOnce(new Error('resend caído'))
    txDeDevolucion({ salidaCents: 5000 })
    await expect(registrarSalida('dep_1', 's', sal(5000))).resolves.toMatchObject({ yaEstaba: false })
  })

  it('Fallo #5: depositos.service.ts no importa servicios de planes', () => {
    const importaDe = (ruta: string) =>
      [...readFileSync(join(__dirname, '../../../../src', ruta), 'utf8').matchAll(/from '([^']+)'/g)].map(m => m[1])
    // Codex C r3 #2 y #3: sólo el interruptor `CORREGIR_CAPTURAS_SPEI_LISTO`, de un módulo de constantes que no importa nada.
    const interruptor = '@/services/billing/planesLibresListos'
    const importa = importaDe('services/depositos/depositos.service.ts').filter(r => r !== interruptor)
    expect(importa.filter(r => /planesLibres|billing\/planOffer|cortesia|contratoLocal/.test(r))).toEqual([])
    expect(importaDe('services/billing/planesLibresListos.ts')).toEqual([])
  })
})
