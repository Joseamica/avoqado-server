/**
 * S-motor-2: «el banco aprobó un cobro del motor y Avoqado no lo tiene» — el aviso al dueño y a los gerentes.
 *
 * Cubre las piezas puras (qué regla vence, qué sucursal, qué texto) y el servicio con el cliente de Prisma simulado: el
 * marcador y las notificaciones van juntos y lo que sale por socket y push va DESPUÉS. El SQL real (candidatos, pagos, reversos,
 * el `LIMIT 50` y su plan), la reversión de la transacción y la convivencia con el job real viven en la prueba de integración.
 */
import { NotificationPriority, NotificationType, Prisma } from '@prisma/client'
import { prismaMock } from '../../../__helpers__/setup'
import logger from '../../../../src/config/logger'

jest.mock('../../../../src/services/tpv/blumon-webhook.service', () => ({
  // La constante es el contrato del `eventId` de un reverso (`buildBlumonEventId`): se usa la real.
  REVERSAL_OPERATION_TYPES: jest.requireActual('../../../../src/services/tpv/blumon-webhook.service').REVERSAL_OPERATION_TYPES,
  resolveBlumonScope: jest.fn(),
}))
jest.mock('../../../../src/services/superadmin/sdkPropioDeTerminal.service', () => ({ afiliacionesQueEntregaConfig: jest.fn() }))
jest.mock('../../../../src/services/mobile/push.mobile.service', () => ({ sendPushToStaff: jest.fn() }))
jest.mock('../../../../src/communication/sockets', () => {
  const sm = { getBroadcastingService: jest.fn() }
  return { __esModule: true, default: sm }
})

import socketManager from '../../../../src/communication/sockets'
import { resolveBlumonScope } from '../../../../src/services/tpv/blumon-webhook.service'
import { afiliacionesQueEntregaConfig } from '../../../../src/services/superadmin/sdkPropioDeTerminal.service'
import { sendPushToStaff } from '../../../../src/services/mobile/push.mobile.service'
import {
  avisarAprobadosDelMotorSinPago,
  candidatosDelAvisoSql,
  reglaDelAviso,
  sucursalDelAviso,
  textoDeLaCorreccion,
  textoDelAviso,
} from '../../../../src/services/tpv/avisoDelMotor'

const FOLIO = '0123456789abcdef0123456789abcdef'
const VENUE = 'venue-1'
const TERMINAL = 'cm1terminal0001'
const CUENTA = 'cm1caja0001'
const AHORA = new Date('2026-12-01T18:00:00.000Z')
const hace = (ms: number) => new Date(AHORA.getTime() - ms)
const MIN = 60_000

const COMO_DEVOLVERLO =
  'Para devolverlo: hazle un reembolso desde la terminal con la tarjeta del cliente; si no se puede, devuélvelo en efectivo.'

const candidato = (over: Record<string, unknown> = {}) => ({
  id: 'cm1aviso00001',
  eventId: `blumon-tpv-777-${FOLIO}`,
  avisoVenueId: VENUE,
  avisoTerminalId: TERMINAL,
  // 17:29 UTC = 11:29 en la Ciudad de México.
  avisoEn: hace(31 * MIN),
  reference: FOLIO,
  amount: '150.00',
  codeResponse: '00',
  serialNumber: '1234567890',
  operationNumber: '777',
  reporteVenueId: null,
  reporteTerminalId: null,
  estadoDelReporte: null,
  terminalNombre: 'Caja 1',
  ultimoLatido: null,
  ...over,
})

const marcadorEmitido = (over: Record<string, unknown> = {}) => ({
  id: 'cm1marcador001',
  venueId: VENUE,
  terminalId: TERMINAL,
  payload: {
    reference: FOLIO,
    avisoEventId: `blumon-tpv-777-${FOLIO}`,
    operationNumber: '777',
    amount: '150.00',
    terminalNombre: 'Caja 1',
    hora: '11:29',
  },
  hayReverso: false,
  ...over,
})

const broadcast = jest.fn()
const sqlDe = (llamada: unknown[]) => (llamada[0] as Prisma.Sql).sql

/** Cada vuelta hace dos lecturas: los candidatos y después las correcciones. */
function lecturas(candidatos: unknown[], correcciones: unknown[] = []) {
  prismaMock.$queryRaw.mockReset()
  prismaMock.$queryRaw.mockImplementation((sql: Prisma.Sql) =>
    Promise.resolve(sql.sql.includes(`'AVISO_AL_DUENO'`) && sql.sql.includes('aviso-motor-correccion-') ? correcciones : candidatos),
  )
}

beforeEach(() => {
  ;(prismaMock as any).$transaction = jest.fn().mockImplementation(async (fn: any) => fn(prismaMock))
  lecturas([])
  ;(resolveBlumonScope as jest.Mock).mockResolvedValue({ venueIds: [VENUE], merchantAccountId: CUENTA })
  ;(afiliacionesQueEntregaConfig as jest.Mock).mockResolvedValue([{ id: CUENTA, provider: { code: 'BLUMON' } }])
  prismaMock.terminal.findUnique.mockResolvedValue({ venueId: VENUE, brand: 'PAX', assignedMerchantIds: [CUENTA] })
  prismaMock.venue.findUnique.mockResolvedValue({ timezone: 'America/Mexico_City' })
  prismaMock.staffVenue.findMany.mockResolvedValue([
    { staffId: 'cm1dueno0001', staff: { email: null } },
    { staffId: 'cm1gerente001', staff: { email: null } },
  ])
  prismaMock.staffOrganization.findMany.mockResolvedValue([])
  prismaMock.providerEventLog.create.mockResolvedValue({ id: 'cm1marcador001' })
  prismaMock.notification.create.mockImplementation(async ({ data }: any) => ({ id: `notif-${data.recipientId}`, ...data }))
  broadcast.mockReset()
  ;(socketManager.getBroadcastingService as jest.Mock).mockReturnValue({ broadcastNewNotification: broadcast })
  ;(sendPushToStaff as jest.Mock).mockResolvedValue({ success: true, successCount: 1, failureCount: 0, failedTokens: [] })
})

describe('reglaDelAviso — cada regla sólo con su condición', () => {
  const base = { avisoEn: hace(0), estadoDelReporte: null as string | null, ultimoLatido: null as Date | null }

  it('(a) reverso sin confirmar o fallido ⇒ a los 90 s, no antes', () => {
    for (const estado of ['reverse_unconfirmed', 'reverse_failed']) {
      expect(reglaDelAviso({ ...base, avisoEn: hace(90_000), estadoDelReporte: estado }, AHORA)).toBe('a')
      expect(reglaDelAviso({ ...base, avisoEn: hace(89_999), estadoDelReporte: estado }, AHORA)).toBeNull()
    }
  })

  it('(b) a los 10 min, con latido de la terminal al menos 3 min después del aviso', () => {
    const avisoEn = hace(10 * MIN)
    expect(reglaDelAviso({ ...base, avisoEn, ultimoLatido: new Date(avisoEn.getTime() + 3 * MIN) }, AHORA)).toBe('b')
    expect(reglaDelAviso({ ...base, avisoEn, ultimoLatido: new Date(avisoEn.getTime() + 3 * MIN - 1) }, AHORA)).toBeNull()
    const temprano = hace(10 * MIN - 1)
    expect(reglaDelAviso({ ...base, avisoEn: temprano, ultimoLatido: AHORA }, AHORA)).toBeNull()
  })

  it('(c) a los 30 min aunque la terminal no haya vuelto', () => {
    expect(reglaDelAviso({ ...base, avisoEn: hace(30 * MIN) }, AHORA)).toBe('c')
    expect(reglaDelAviso({ ...base, avisoEn: hace(30 * MIN - 1) }, AHORA)).toBeNull()
  })

  it('(a) gana sobre (b) y (c): su texto no pide devolver a ciegas', () => {
    expect(reglaDelAviso({ avisoEn: hace(40 * MIN), estadoDelReporte: 'reverse_failed', ultimoLatido: AHORA }, AHORA)).toBe('a')
  })

  it('un reverso confirmado nunca avisa', () => {
    expect(reglaDelAviso({ avisoEn: hace(60 * MIN), estadoDelReporte: 'reversed', ultimoLatido: AHORA }, AHORA)).toBeNull()
  })
})

describe('sucursalDelAviso — el reporte, el aviso y, al final, la cuenta si trae una sola', () => {
  it('la del reporte del motor manda', () =>
    expect(sucursalDelAviso({ reporteVenueId: 'venue-r', avisoVenueId: 'venue-a', venueIdsDeLaCuenta: ['venue-c'] })).toBe('venue-r'))
  it('sin reporte, la del aviso', () =>
    expect(sucursalDelAviso({ reporteVenueId: null, avisoVenueId: 'venue-a', venueIdsDeLaCuenta: ['x', 'y'] })).toBe('venue-a'))
  it('sin las dos, la cuenta sólo si trae exactamente una', () => {
    expect(sucursalDelAviso({ reporteVenueId: null, avisoVenueId: null, venueIdsDeLaCuenta: ['venue-c'] })).toBe('venue-c')
    expect(sucursalDelAviso({ reporteVenueId: null, avisoVenueId: null, venueIdsDeLaCuenta: ['x', 'y'] })).toBeNull()
    expect(sucursalDelAviso({ reporteVenueId: null, avisoVenueId: null, venueIdsDeLaCuenta: [] })).toBeNull()
  })
})

describe('textoDelAviso', () => {
  const e = { monto: '$150.00', terminal: 'Caja 1', hora: '11:29', parcial: false }

  it('(b) y (c): aprobado, no registrado y cómo devolverlo', () => {
    for (const regla of ['b', 'c'] as const) {
      expect(textoDelAviso({ ...e, regla }).message).toBe(
        'El banco aprobó $150.00 en la terminal Caja 1 a las 11:29 y no está registrado en Avoqado. ' +
          'Si la terminal dijo «No se cobró» y el cliente pagó otra vez, devuélvele $150.00. ' +
          COMO_DEVOLVERLO,
      )
    }
  })

  it('(a) pide revisar el portal de Blumon antes de devolver', () => {
    expect(textoDelAviso({ ...e, regla: 'a' }).message).toBe(
      'El banco aprobó $150.00 en la terminal Caja 1 a las 11:29 y no está registrado en Avoqado. ' +
        'La terminal intentó devolverlo y no recibió confirmación: antes de devolverle al cliente, revisa en el portal de Blumon si ya aparece la devolución. ' +
        'Si la terminal dijo «No se cobró» y el cliente pagó otra vez, devuélvele $150.00. ' +
        COMO_DEVOLVERLO,
    )
  })

  it('un aprobado parcial («10») dice que fue una parte', () => {
    expect(textoDelAviso({ ...e, regla: 'c', parcial: true }).message).toMatch(
      /^El banco aprobó una parte \(\$150\.00\) de un cobro en la terminal Caja 1 a las 11:29 y no está registrada en Avoqado\./,
    )
  })

  it('sin nombre de terminal dice «en una terminal»', () => {
    expect(textoDelAviso({ ...e, terminal: null, regla: 'c' }).message).toMatch(/^El banco aprobó \$150\.00 en una terminal a las/)
  })
})

describe('textoDeLaCorreccion', () => {
  it('si se devolvió, que no devuelva nada', () =>
    expect(textoDeLaCorreccion({ motivo: 'REVERSO', monto: '$150.00', terminal: 'Caja 1', hora: '11:29' }).message).toBe(
      'Corrección: el cobro de $150.00 de las 11:29 en la terminal Caja 1 se canceló y el dinero regresó a la tarjeta del cliente. No le devuelvas nada por ese cobro.',
    ))
  it('si se registró, que ya está en Avoqado', () =>
    expect(textoDeLaCorreccion({ motivo: 'PAGO', monto: '$150.00', terminal: 'Caja 1', hora: '11:29' }).message).toMatch(
      /^Actualización: el cobro de \$150\.00 de las 11:29 en la terminal Caja 1 ya quedó registrado en Avoqado\./,
    ))
})

describe('candidatosDelAvisoSql — las ventanas salen del mismo «ahora»', () => {
  it('ordena, limita a 50 y ata las cuatro ventanas al reloj del job', () => {
    const sql = candidatosDelAvisoSql(AHORA)
    expect(sql.sql).toMatch(/ORDER BY e\."createdAt", e\."id"\s+LIMIT 50\s*$/)
    expect(sql.sql).toContain(`'^[0-9a-f]{32}$'`)
    const fechas = sql.values.filter((v): v is Date => v instanceof Date).map(d => AHORA.getTime() - d.getTime())
    expect(fechas.sort((x, y) => x - y)).toEqual([90_000, 10 * MIN, 30 * MIN, 24 * 60 * MIN])
  })
})

describe('avisarAprobadosDelMotorSinPago', () => {
  it('(c) crea el marcador y una notificación por destinatario en UNA transacción, y emite después', async () => {
    lecturas([candidato()])

    expect(await avisarAprobadosDelMotorSinPago(AHORA)).toEqual({ avisados: 1, corregidos: 0, sinSucursal: 0 })

    expect(prismaMock.providerEventLog.create).toHaveBeenCalledTimes(1)
    expect(prismaMock.providerEventLog.create.mock.calls[0][0].data).toMatchObject({
      provider: 'PAYMENT_PROCESSOR',
      eventId: `aviso-motor-${FOLIO}`,
      type: 'AVISO_AL_DUENO',
      status: 'PROCESSED',
      venueId: VENUE,
      payload: expect.objectContaining({ reference: FOLIO, regla: 'c', parcial: false, hora: '11:29' }),
    })
    expect(prismaMock.providerEventLog.create.mock.calls[0][0].data.errorReason).toBeUndefined()
    expect(prismaMock.notification.create).toHaveBeenCalledTimes(2)
    for (const [{ data }] of prismaMock.notification.create.mock.calls) {
      expect(data).toMatchObject({
        venueId: VENUE,
        type: NotificationType.PAYMENT_RECEIVED,
        priority: NotificationPriority.HIGH,
        message: expect.stringMatching(/^El banco aprobó \$150\.00 en la terminal Caja 1 a las 11:29/),
      })
    }
    expect(broadcast).toHaveBeenCalledTimes(2)
    expect(sendPushToStaff).toHaveBeenCalledTimes(2)
    // Lo que sale del servidor va DESPUÉS de la transacción.
    const finDeLaTransaccion = Math.max(...prismaMock.notification.create.mock.invocationCallOrder)
    expect(Math.min(...broadcast.mock.invocationCallOrder)).toBeGreaterThan(finDeLaTransaccion)
    expect(Math.min(...(sendPushToStaff as jest.Mock).mock.invocationCallOrder)).toBeGreaterThan(finDeLaTransaccion)
    // Del folio, al log sólo sus 4 últimos.
    expect(JSON.stringify((logger.warn as jest.Mock).mock.calls)).not.toContain(FOLIO)
  })

  it('(a) usa el texto que pide revisar el portal', async () => {
    lecturas([
      candidato({ avisoEn: hace(2 * MIN), estadoDelReporte: 'reverse_unconfirmed', reporteVenueId: VENUE, reporteTerminalId: TERMINAL }),
    ])
    await avisarAprobadosDelMotorSinPago(AHORA)
    expect(prismaMock.notification.create.mock.calls[0][0].data.message).toContain('revisa en el portal de Blumon')
  })

  it('un «10» guardado como rechazo avisa con el texto del parcial', async () => {
    lecturas([candidato({ codeResponse: '10' })])
    await avisarAprobadosDelMotorSinPago(AHORA)
    expect(prismaMock.notification.create.mock.calls[0][0].data.message).toMatch(/^El banco aprobó una parte \(\$150\.00\)/)
  })

  it('sin sucursal única: ninguna notificación, el error para BetterStack y el marcador SIN_SUCURSAL', async () => {
    lecturas([candidato({ avisoVenueId: null, avisoTerminalId: null })])
    ;(resolveBlumonScope as jest.Mock).mockResolvedValue({ venueIds: ['venue-1', 'venue-2'], merchantAccountId: CUENTA })

    expect(await avisarAprobadosDelMotorSinPago(AHORA)).toEqual({ avisados: 0, corregidos: 0, sinSucursal: 1 })

    expect(prismaMock.notification.create).not.toHaveBeenCalled()
    expect(logger.error).toHaveBeenCalledWith('🚨 [Motor] aviso sin sucursal única', {
      eventLogId: 'cm1aviso00001',
      reference: `…${FOLIO.slice(-4)}`,
      venueIds: ['venue-1', 'venue-2'],
    })
    expect(prismaMock.providerEventLog.create.mock.calls[0][0].data).toMatchObject({
      eventId: `aviso-motor-${FOLIO}`,
      type: 'AVISO_AL_DUENO',
      errorReason: 'SIN_SUCURSAL',
    })
    expect(broadcast).not.toHaveBeenCalled()
  })

  it('la cuenta del aviso no es la del motor de esa sucursal: nadie recibe nada y queda el marcador', async () => {
    lecturas([candidato()])
    ;(afiliacionesQueEntregaConfig as jest.Mock).mockResolvedValue([{ id: 'cm1otra000001', provider: { code: 'BLUMON' } }])

    expect(await avisarAprobadosDelMotorSinPago(AHORA)).toEqual({ avisados: 0, corregidos: 0, sinSucursal: 0 })
    expect(prismaMock.notification.create).not.toHaveBeenCalled()
    expect(prismaMock.providerEventLog.create.mock.calls[0][0].data).toMatchObject({ errorReason: 'CUENTA_AJENA' })
    expect(logger.error).toHaveBeenCalled()
  })

  describe('hz:4583764e:D1 · la caja puesta sólo en una terminal (serie virtual, sin reporte ni terminal en el aviso)', () => {
    beforeEach(() => {
      lecturas([candidato({ avisoVenueId: null, avisoTerminalId: null, serialNumber: '28415484179' })])
      // La sucursal salió de la terminal que trae la cuenta; la configuración de la sucursal NO la trae.
      ;(afiliacionesQueEntregaConfig as jest.Mock).mockImplementation(async (_db: unknown, t: { assignedMerchantIds: string[] }) =>
        t.assignedMerchantIds.includes(CUENTA) ? [{ id: CUENTA, provider: { code: 'BLUMON' } }] : [],
      )
    })

    it('avisa al dueño con la terminal de la sucursal que trae la cuenta (antes: CUENTA_AJENA)', async () => {
      prismaMock.terminal.findFirst.mockResolvedValue({ venueId: VENUE, brand: 'PAX', assignedMerchantIds: [CUENTA] })

      expect(await avisarAprobadosDelMotorSinPago(AHORA)).toEqual({ avisados: 1, corregidos: 0, sinSucursal: 0 })

      expect(prismaMock.terminal.findFirst).toHaveBeenCalledWith({
        where: { venueId: VENUE, assignedMerchantIds: { has: CUENTA }, status: { not: 'RETIRED' } },
        select: { venueId: true, brand: true, assignedMerchantIds: true },
      })
      expect(prismaMock.providerEventLog.create.mock.calls[0][0].data).not.toHaveProperty('errorReason')
      expect(prismaMock.notification.create).toHaveBeenCalled()
    })

    it('si ninguna terminal de la sucursal la trae, sigue siendo CUENTA_AJENA', async () => {
      prismaMock.terminal.findFirst.mockResolvedValue(null)

      expect(await avisarAprobadosDelMotorSinPago(AHORA)).toEqual({ avisados: 0, corregidos: 0, sinSucursal: 0 })
      expect(prismaMock.providerEventLog.create.mock.calls[0][0].data).toMatchObject({ errorReason: 'CUENTA_AJENA' })
    })
  })

  it('con la terminal del aviso en la sucursal, no busca otra (camino de siempre)', async () => {
    lecturas([candidato()])

    expect(await avisarAprobadosDelMotorSinPago(AHORA)).toEqual({ avisados: 1, corregidos: 0, sinSucursal: 0 })
    expect(prismaMock.terminal.findFirst).not.toHaveBeenCalled()
  })

  it('la SEGUNDA notificación falla: no se emite nada y la vuelta siguiente avisa una vez', async () => {
    lecturas([candidato()])
    prismaMock.notification.create
      .mockImplementationOnce(async ({ data }: any) => ({ id: 'notif-1', ...data }))
      .mockRejectedValueOnce(new Error('se cayó la base'))

    expect(await avisarAprobadosDelMotorSinPago(AHORA)).toEqual({ avisados: 0, corregidos: 0, sinSucursal: 0 })
    expect(broadcast).not.toHaveBeenCalled()
    expect(sendPushToStaff).not.toHaveBeenCalled()
    expect(logger.error).toHaveBeenCalled()

    expect(await avisarAprobadosDelMotorSinPago(AHORA)).toEqual({ avisados: 1, corregidos: 0, sinSucursal: 0 })
    expect(broadcast).toHaveBeenCalledTimes(2)
  })

  it('el socket o el push fallan después del commit: el aviso queda en el buzón y cuenta como avisado', async () => {
    lecturas([candidato()])
    broadcast.mockImplementation(() => {
      throw new Error('socket caído')
    })
    ;(sendPushToStaff as jest.Mock).mockRejectedValue(new Error('push caído'))

    expect(await avisarAprobadosDelMotorSinPago(AHORA)).toEqual({ avisados: 1, corregidos: 0, sinSucursal: 0 })
    expect(prismaMock.notification.create).toHaveBeenCalledTimes(2)
    expect(logger.warn).toHaveBeenCalled()
  })

  it('otro ya creó el marcador (P2002): no emite nada', async () => {
    lecturas([candidato()])
    prismaMock.providerEventLog.create.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: 'test' }),
    )
    expect(await avisarAprobadosDelMotorSinPago(AHORA)).toEqual({ avisados: 0, corregidos: 0, sinSucursal: 0 })
    expect(broadcast).not.toHaveBeenCalled()
  })

  it('sin dueño ni gerente a quién avisar: el error y el marcador, sin notificaciones', async () => {
    lecturas([candidato()])
    prismaMock.staffVenue.findMany.mockResolvedValue([])
    expect(await avisarAprobadosDelMotorSinPago(AHORA)).toEqual({ avisados: 0, corregidos: 0, sinSucursal: 0 })
    expect(prismaMock.providerEventLog.create.mock.calls[0][0].data).toMatchObject({ errorReason: 'SIN_DESTINATARIOS' })
    expect(logger.error).toHaveBeenCalled()
  })

  it('una lectura sin filas (o sin respuesta) no truena', async () => {
    prismaMock.$queryRaw.mockReset()
    prismaMock.$queryRaw.mockReturnValue(undefined)
    expect(await avisarAprobadosDelMotorSinPago(AHORA)).toEqual({ avisados: 0, corregidos: 0, sinSucursal: 0 })
  })

  it('un candidato que truena no detiene a los demás', async () => {
    lecturas([candidato({ id: 'cm1aviso00001', reference: 'a'.repeat(32) }), candidato({ id: 'cm1aviso00002' })])
    ;(resolveBlumonScope as jest.Mock).mockRejectedValueOnce(new Error('falla momentánea'))
    expect(await avisarAprobadosDelMotorSinPago(AHORA)).toEqual({ avisados: 1, corregidos: 0, sinSucursal: 0 })
  })

  describe('corrección', () => {
    it('un pago que llegó después ⇒ una corrección «ya quedó registrado»', async () => {
      lecturas([], [marcadorEmitido()])
      expect(await avisarAprobadosDelMotorSinPago(AHORA)).toEqual({ avisados: 0, corregidos: 1, sinSucursal: 0 })
      expect(prismaMock.providerEventLog.create.mock.calls[0][0].data).toMatchObject({
        eventId: `aviso-motor-correccion-${FOLIO}`,
        type: 'CORRECCION_AL_DUENO',
        status: 'PROCESSED',
        venueId: VENUE,
      })
      expect(prismaMock.notification.create.mock.calls[0][0].data.message).toMatch(/^Actualización: el cobro de \$150\.00 de las 11:29/)
      expect(broadcast).toHaveBeenCalledTimes(2)
    })

    it('un reverso confirmado después ⇒ «no le devuelvas nada»', async () => {
      lecturas([], [marcadorEmitido({ hayReverso: true })])
      await avisarAprobadosDelMotorSinPago(AHORA)
      expect(prismaMock.notification.create.mock.calls[0][0].data.message).toMatch(/^Corrección: .*No le devuelvas nada por ese cobro\.$/)
    })

    it('la lectura de correcciones parte de los marcadores emitidos, no de los avisos de Blumon', () => {
      const llamadas: unknown[][] = []
      prismaMock.$queryRaw.mockReset()
      prismaMock.$queryRaw.mockImplementation((sql: Prisma.Sql) => {
        llamadas.push([sql])
        return Promise.resolve([])
      })
      return avisarAprobadosDelMotorSinPago(AHORA).then(() => {
        const correcciones = llamadas.map(sqlDe).find(s => s.includes('aviso-motor-correccion-'))
        expect(correcciones).toContain(`m."type" = 'AVISO_AL_DUENO'`)
        expect(correcciones).toContain(`m."errorReason" IS NULL`)
        expect(correcciones).not.toContain(`'PENDING'`)
      })
    })
  })
})
