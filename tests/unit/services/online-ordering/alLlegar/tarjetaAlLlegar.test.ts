// tests/unit/services/online-ordering/alLlegar/tarjetaAlLlegar.test.ts
// hz:be9ff982:D1 (Task 4): la regla de «¿se ofrece pagar con tarjeta al pedir con la caja apagada?». Una sola, para `/info`, el borrador y su revisión.
import { prismaMock } from '@tests/__helpers__/setup'
import { tarjetaAlLlegar } from '@/services/online-ordering/alLlegar/tarjetaAlLlegar'
import { ventanaAlLlegar } from '@/services/online-ordering/hours'
import type { AcceptingState, OnlineOrderingConfig } from '@/services/online-ordering/types'

const TZ = 'America/Mexico_City'
const dia = { enabled: true, ranges: [{ open: '09:00', close: '21:00' }] }
const HORARIO = { monday: dia, tuesday: dia, wednesday: dia, thursday: dia, friday: dia, saturday: dia, sunday: dia }
/** Miércoles 2-dic-2026 22:00 en CDMX (04:00Z del jueves): cerrado; abre mañana 09:00. */
const NOCHE = new Date('2026-12-03T04:00:00.000Z')
/** Miércoles 2-dic-2026 12:00 en CDMX: en horario, cierra a las 21:00 (03:00Z del jueves). */
const MEDIODIA = new Date('2026-12-02T18:00:00.000Z')
/** Miércoles 2-dic-2026 20:30 en CDMX: en horario, pero a la ventana de hoy le quedan 30 min. */
const CASI_CIERRE = new Date('2026-12-03T02:30:00.000Z')

const config = (o: Partial<OnlineOrderingConfig> = {}): OnlineOrderingConfig => ({
  enabled: true,
  minOrderAmount: 0,
  defaultPrepMinutes: 15,
  acceptsPayAtPickup: true,
  acceptsCardOnline: false,
  manualPause: false,
  pausedUntil: null,
  hours: HORARIO as any,
  requiresAcceptance: false,
  cardOnlineNadie: true,
  prepareOnArrival: true,
  cardAlLlegar: true,
  bebidasPorSalida: 6,
  ...o,
})
const estado = (status: AcceptingState['status'], reason: AcceptingState['reason'], c: Partial<OnlineOrderingConfig> = {}, extra = {}) =>
  ({ status, reason, config: config(c), ...extra }) as AcceptingState

const STRIPE = {
  id: 'em1',
  chargesEnabled: true,
  providerCredentials: { connectAccountId: 'acct_1' },
  provider: { code: 'STRIPE_CONNECT' },
}
const comercio = (cobra: boolean) => prismaMock.ecommerceMerchant.findMany.mockResolvedValue((cobra ? [STRIPE] : []) as any)
const telefono = (phone: string | null | undefined) => prismaMock.venue.findUnique.mockResolvedValue({ phone } as any)
/** `hayCajaCapazDePagados` es un `EXISTS` en SQL (sus casos viven en `alLlegar.cajas.integration.test.ts`); aquí sólo su respuesta. */
const conCaja = (hay: boolean) => prismaMock.$queryRaw.mockResolvedValue([{ hay }] as any)
/** La caja que avisa los pedidos pagados contestó rápido (sondeo de menos de 90 s): la tarjeta de AHORA se ofrece. */
const sondeoRapido = (fresco: boolean) =>
  prismaMock.onlineOrderingSettings.findUnique.mockResolvedValue({
    cardAlertFastPollAt: fresco ? new Date(Date.now() - 30_000) : null,
  } as any)

const llamar = (s: AcceptingState, now: Date, opts?: Parameters<typeof tarjetaAlLlegar>[5]) =>
  tarjetaAlLlegar(s, 'v1', TZ, now, prismaMock as any, opts)

beforeEach(() => {
  conCaja(true)
  comercio(true)
  telefono('5512345678')
  sondeoRapido(false)
})

describe('tarjetaAlLlegar — ¿se ofrece la tarjeta con la caja apagada? (hz:be9ff982:D1)', () => {
  it('tienda cerrada, todo prendido, caja capaz y comercio listo: permitido con la ventana de la fase 1 (abre mañana a las 9, vale hasta las 21)', async () => {
    expect(await llamar(estado('CLOSED', 'OUTSIDE_HOURS'), NOCHE)).toEqual({
      permitido: true,
      abrimos: new Date('2026-12-03T15:00:00.000Z'),
      valeHasta: new Date('2026-12-04T03:00:00.000Z'),
    })
  })

  it('OFFLINE/NO_DEVICE (en horario, sin caja viva): permitido, abrimos null y el cierre de hoy', async () => {
    expect(await llamar(estado('OFFLINE', 'NO_DEVICE'), MEDIODIA)).toEqual({
      permitido: true,
      abrimos: null,
      valeHasta: new Date('2026-12-03T03:00:00.000Z'),
    })
  })

  it('OPEN y sin sondeo rápido en 90 s (la tarjeta de ahora no se ofrece): permitido, vale hasta el cierre del día (el mismo plazo de «Pagar en caja al llegar»)', async () => {
    sondeoRapido(false)
    expect(await llamar(estado('OPEN', null), MEDIODIA)).toEqual({
      permitido: true,
      abrimos: null,
      valeHasta: new Date('2026-12-03T03:00:00.000Z'),
    })
  })

  it('OPEN con un día de dos franjas (9–14 y 18–22), caja apagada a las 12:00: vale hasta las 22:00 (cierre de la última ventana), igual que la fase 1', async () => {
    const dosFranjas = {
      enabled: true,
      ranges: [
        { open: '09:00', close: '14:00' },
        { open: '18:00', close: '22:00' },
      ],
    }
    const hours = { ...HORARIO, wednesday: dosFranjas } as any
    const r = await llamar(estado('OPEN', null, { hours }), MEDIODIA)
    expect(r).toEqual({ permitido: true, abrimos: null, valeHasta: new Date('2026-12-03T04:00:00.000Z') }) // 22:00 en CDMX
    expect(r).toMatchObject({ valeHasta: ventanaAlLlegar(hours, MEDIODIA, TZ)!.valeHasta })
  })

  it('OPEN con la franja a punto de cerrar (< 60 min): se toma como la fase 1, la siguiente apertura y su cierre', async () => {
    expect(await llamar(estado('OPEN', null), CASI_CIERRE)).toEqual({
      permitido: true,
      abrimos: new Date('2026-12-03T15:00:00.000Z'),
      valeHasta: new Date('2026-12-04T03:00:00.000Z'),
    })
  })

  it('OPEN y la tarjeta de ahora disponible (sondeo rápido y comercio listo): TARJETA_DE_AHORA, no se ofrece la de «al llegar»', async () => {
    sondeoRapido(true)
    expect(await llamar(estado('OPEN', null), MEDIODIA)).toEqual({ permitido: false, motivo: 'TARJETA_DE_AHORA' })
  })

  it('OPEN con sondeo rápido pero el comercio ya no cobra: la tarjeta de ahora tampoco se ofrece, y el motivo es SIN_COMERCIO', async () => {
    sondeoRapido(true)
    comercio(false)
    expect(await llamar(estado('OPEN', null), MEDIODIA)).toEqual({ permitido: false, motivo: 'SIN_COMERCIO' })
  })

  it('la tarjeta de ahora sólo se mira con la tienda OPEN: cerrada, aunque haya sondeo rápido, se ofrece', async () => {
    sondeoRapido(true)
    expect(await llamar(estado('CLOSED', 'OUTSIDE_HOURS'), NOCHE)).toMatchObject({ permitido: true })
  })

  it('AL CREAR (la clienta ya lo vio): OPEN con la tarjeta de ahora disponible y PAUSED/TOO_BUSY siguen siendo «al llegar»', async () => {
    sondeoRapido(true)
    const alCrear = { alCrear: true }
    expect(await llamar(estado('OPEN', null), MEDIODIA, alCrear)).toMatchObject({ permitido: true })
    expect(await llamar(estado('PAUSED', 'TOO_BUSY'), MEDIODIA, alCrear)).toMatchObject({ permitido: true })
  })

  it('AL CREAR nunca salta lo de dinero ni la pausa: pausa a mano, apagada y sin caja o comercio siguen rechazando', async () => {
    const alCrear = { alCrear: true }
    expect(await llamar(estado('PAUSED', 'MANUAL_PAUSE', { manualPause: true }), MEDIODIA, alCrear)).toEqual({
      permitido: false,
      motivo: 'PAUSA',
    })
    expect(await llamar(estado('DISABLED', 'NOT_ENABLED', { enabled: false }), MEDIODIA, alCrear)).toEqual({
      permitido: false,
      motivo: 'ESTADO',
    })
    conCaja(false)
    expect(await llamar(estado('OPEN', null), MEDIODIA, alCrear)).toEqual({ permitido: false, motivo: 'SIN_CAJA_CAPAZ' })
    conCaja(true)
    comercio(false)
    expect(await llamar(estado('OPEN', null), MEDIODIA, alCrear)).toEqual({ permitido: false, motivo: 'SIN_COMERCIO' })
  })

  it('para OFRECER, PAUSED/TOO_BUSY no cuenta (sólo al crear)', async () => {
    expect(await llamar(estado('PAUSED', 'TOO_BUSY'), MEDIODIA)).toEqual({ permitido: false, motivo: 'ESTADO' })
  })
})

describe('tarjetaAlLlegar — lo que quien llama ya leyó (`cardOnlineAhora`, `contacto`)', () => {
  const contacto = (phone: string | null) => ({ address: null, phone })

  it('cardOnlineAhora true: TARJETA_DE_AHORA sin leer el sondeo ni el comercio', async () => {
    expect(await llamar(estado('OPEN', null), MEDIODIA, { cardOnlineAhora: true })).toEqual({
      permitido: false,
      motivo: 'TARJETA_DE_AHORA',
    })
    expect(prismaMock.onlineOrderingSettings.findUnique).not.toHaveBeenCalled()
  })

  it('cardOnlineAhora false: permitido sin volver a leer el sondeo (aunque el sondeo diga que sí: manda lo que ya midió quien llama)', async () => {
    sondeoRapido(true)
    expect(await llamar(estado('OPEN', null), MEDIODIA, { cardOnlineAhora: false })).toMatchObject({ permitido: true })
    expect(prismaMock.onlineOrderingSettings.findUnique).not.toHaveBeenCalled()
  })

  it('contacto con teléfono: no lee el negocio; contacto sin teléfono o en blanco: SIN_CONTACTO', async () => {
    expect(await llamar(estado('CLOSED', 'OUTSIDE_HOURS'), NOCHE, { contacto: contacto('5512345678') })).toMatchObject({ permitido: true })
    expect(await llamar(estado('CLOSED', 'OUTSIDE_HOURS'), NOCHE, { contacto: contacto(null) })).toEqual({
      permitido: false,
      motivo: 'SIN_CONTACTO',
    })
    expect(prismaMock.venue.findUnique).not.toHaveBeenCalled()
  })

  it('SIN_VENTANA gana a TARJETA_DE_AHORA y no cuesta lectura (la ventana es pura y va antes de leer el sondeo)', async () => {
    sondeoRapido(true)
    expect(await llamar(estado('OPEN', null, { hours: null }), MEDIODIA)).toEqual({ permitido: false, motivo: 'SIN_VENTANA' })
    expect(prismaMock.onlineOrderingSettings.findUnique).not.toHaveBeenCalled()
  })
})

describe('tarjetaAlLlegar — las salidas de configuración (las mismas de `admisionAlLlegar`)', () => {
  it.each([
    ['APAGADO', 'la casilla cardAlLlegar apagada', { cardAlLlegar: false }],
    ['APAGADO', 'la tarjeta de «Nadie» apagada', { cardOnlineNadie: false }],
    ['APAGADO', 'pedir con la caja apagada apagado', { prepareOnArrival: false }],
    ['NO_NADIE', 'la tienda en «Mi equipo»', { requiresAcceptance: true }],
    ['SIN_PAGO_EN_CAJA', 'sin pagar en caja', { acceptsPayAtPickup: false }],
    ['ESTADO', 'la tienda apagada', { enabled: false }],
    ['PAUSA', 'una pausa a mano', { manualPause: true }],
    ['PAUSA', 'una pausa con hora vigente', { pausedUntil: new Date(NOCHE.getTime() + 15 * 60_000).toISOString() }],
    ['SIN_VENTANA', 'sin horario', { hours: null }],
  ])('%s con %s', async (motivo, _quien, c) => {
    expect(await llamar(estado('CLOSED', 'OUTSIDE_HOURS', c as any), NOCHE)).toEqual({ permitido: false, motivo })
  })

  it('una pausa con hora ya vencida no frena', async () => {
    const c = { pausedUntil: new Date(NOCHE.getTime() - 60_000).toISOString() }
    expect(await llamar(estado('CLOSED', 'OUTSIDE_HOURS', c), NOCHE)).toMatchObject({ permitido: true })
  })

  it('la pausa sola (autoPausedAt) frena aunque el estado diga otra cosa', async () => {
    const r = await llamar(estado('CLOSED', 'OUTSIDE_HOURS', {}, { autoPausedAt: NOCHE.toISOString() }), NOCHE)
    expect(r).toEqual({ permitido: false, motivo: 'PAUSA' })
  })

  it('lo barato va primero: apagada o pausada no consulta ni la caja, ni el comercio, ni el teléfono, ni el sondeo', async () => {
    await llamar(estado('CLOSED', 'OUTSIDE_HOURS', { cardAlLlegar: false }), NOCHE)
    await llamar(estado('PAUSED', 'MANUAL_PAUSE', { manualPause: true }), NOCHE)
    await llamar(estado('DISABLED', 'NOT_ENABLED', { enabled: false }), NOCHE)
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled()
    expect(prismaMock.ecommerceMerchant.findMany).not.toHaveBeenCalled()
    expect(prismaMock.venue.findUnique).not.toHaveBeenCalled()
    expect(prismaMock.onlineOrderingSettings.findUnique).not.toHaveBeenCalled()
  })
})

describe('tarjetaAlLlegar — contacto, caja y comercio (lo que consulta la base)', () => {
  it.each([
    ['sin teléfono (null)', null],
    ['teléfono vacío', ''],
    ['teléfono en blanco', '   '],
    ['sin el campo', undefined],
  ])('%s: SIN_CONTACTO (la clienta lo necesita para pedir su devolución)', async (_caso, phone) => {
    telefono(phone as any)
    expect(await llamar(estado('CLOSED', 'OUTSIDE_HOURS'), NOCHE)).toEqual({ permitido: false, motivo: 'SIN_CONTACTO' })
  })

  it('un negocio que no se encuentra tampoco tiene contacto: SIN_CONTACTO', async () => {
    prismaMock.venue.findUnique.mockResolvedValue(null as any)
    expect(await llamar(estado('CLOSED', 'OUTSIDE_HOURS'), NOCHE)).toEqual({ permitido: false, motivo: 'SIN_CONTACTO' })
  })

  it('lee el teléfono de ESTE negocio y sólo esa columna', async () => {
    await llamar(estado('CLOSED', 'OUTSIDE_HOURS'), NOCHE)
    expect(prismaMock.venue.findUnique).toHaveBeenCalledWith({ where: { id: 'v1' }, select: { phone: true } })
  })

  it('sin caja capaz de pagados (la única pareja de hace 8 días, o ya «sin permiso»): SIN_CAJA_CAPAZ', async () => {
    conCaja(false)
    expect(await llamar(estado('CLOSED', 'OUTSIDE_HOURS'), NOCHE)).toEqual({ permitido: false, motivo: 'SIN_CAJA_CAPAZ' })
  })

  it('la caja capaz es la de PAGADOS de ESTA sucursal (`hayCajaCapazDePagados`), no la de la fase 1', async () => {
    await llamar(estado('CLOSED', 'OUTSIDE_HOURS'), NOCHE)
    expect(prismaMock.$queryRaw).toHaveBeenCalledTimes(1)
    const [plantilla, ...valores] = prismaMock.$queryRaw.mock.calls[0] as any[]
    expect(plantilla.join('?')).toContain('ultimaCapazPagadosAt')
    expect(plantilla.join('?')).toContain('SELECT EXISTS')
    expect(valores[0]).toBe('v1')
  })

  it('sin un comercio Stripe que hoy cobre: SIN_COMERCIO', async () => {
    comercio(false)
    expect(await llamar(estado('CLOSED', 'OUTSIDE_HOURS'), NOCHE)).toEqual({ permitido: false, motivo: 'SIN_COMERCIO' })
  })

  it('un comercio que ya no puede cobrar (chargesEnabled apagado) tampoco sirve: SIN_COMERCIO', async () => {
    prismaMock.ecommerceMerchant.findMany.mockResolvedValue([{ ...STRIPE, chargesEnabled: false }] as any)
    expect(await llamar(estado('CLOSED', 'OUTSIDE_HOURS'), NOCHE)).toEqual({ permitido: false, motivo: 'SIN_COMERCIO' })
  })

  it('el primero que falla da el motivo: sin contacto gana a sin caja y sin comercio; sin caja gana a sin comercio', async () => {
    telefono(null)
    conCaja(false)
    comercio(false)
    expect(await llamar(estado('CLOSED', 'OUTSIDE_HOURS'), NOCHE)).toEqual({ permitido: false, motivo: 'SIN_CONTACTO' })
    telefono('5512345678')
    expect(await llamar(estado('CLOSED', 'OUTSIDE_HOURS'), NOCHE)).toEqual({ permitido: false, motivo: 'SIN_CAJA_CAPAZ' })
  })

  it('con el contacto en falta ni siquiera consulta la caja ni el comercio (lo barato antes de lo caro)', async () => {
    telefono(null)
    await llamar(estado('CLOSED', 'OUTSIDE_HOURS'), NOCHE)
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled()
    expect(prismaMock.ecommerceMerchant.findMany).not.toHaveBeenCalled()
  })

  it('lee todo con el `db` que recibe (la transacción de quien llama), nunca con el cliente global', async () => {
    const tx = {
      $queryRaw: jest.fn().mockResolvedValue([{ hay: true }]),
      venue: { findUnique: jest.fn().mockResolvedValue({ phone: '5512345678' }) },
      ecommerceMerchant: { findMany: jest.fn().mockResolvedValue([STRIPE]) },
      onlineOrderingSettings: { findUnique: jest.fn().mockResolvedValue({ cardAlertFastPollAt: null }) },
    }
    const r = await tarjetaAlLlegar(estado('OPEN', null), 'v1', TZ, MEDIODIA, tx as any)
    expect(r).toMatchObject({ permitido: true })
    expect(tx.$queryRaw).toHaveBeenCalled()
    expect(tx.venue.findUnique).toHaveBeenCalled()
    expect(tx.ecommerceMerchant.findMany).toHaveBeenCalled()
    expect(tx.onlineOrderingSettings.findUnique).toHaveBeenCalled()
    expect(prismaMock.$queryRaw).not.toHaveBeenCalled()
    expect(prismaMock.venue.findUnique).not.toHaveBeenCalled()
    expect(prismaMock.ecommerceMerchant.findMany).not.toHaveBeenCalled()
  })
})
