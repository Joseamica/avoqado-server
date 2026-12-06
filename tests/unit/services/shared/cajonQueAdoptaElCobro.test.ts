/**
 * Task 7 (hz:de3ca3e4:D1): la red de seguridad. ¿A qué sesión de caja va el efectivo de un cobro?
 *   · regla 1 (la de hoy): la sesión cuya ventana cubre la LLEGADA del pago, salvo que el aparato diga que cobró ANTES de que abriera;
 *   · regla 2: lo cobrado antes de abrir, el mismo día de negocio (corte 4:00 en la zona de la sucursal) y después del último cierre
 *     de esa caja, va a la sesión que se abrió después, con la nota «Antes de abrir la caja · HH:mm».
 * Reloj fijo y zona de la sucursal (México, UTC−6 todo el año).
 */
import { Prisma } from '@prisma/client'
import { cajonQueAdoptaElCobro, notaAntesDeAbrir, NOTA_ANTES_DE_ABRIR } from '@/services/shared/cashDrawerPosting'
import type { Caja } from '@/services/shared/cajaDelAparato'
import { pagoParaElCajon, type UnpostedCashPayment } from '@/jobs/cash-drawer-reconciler.job'

const TZ = 'America/Mexico_City'
/** Hora de pared en México → instante real. */
const mx = (diaHora: string) => new Date(`${diaHora}:00.000-06:00`)

type Sesion = { id: string; openedAt: Date; closedAt: Date | null; cashRegisterId: string | null }

function db(sesiones: Sesion[], extra: { archivada?: boolean; conocidas?: string[] } = {}) {
  return {
    venue: { findUnique: jest.fn().mockResolvedValue({ timezone: TZ }) },
    cashRegister: { findFirst: jest.fn().mockResolvedValue({ archivedAt: extra.archivada ? new Date() : null }) },
    cashDrawerSession: {
      // El falso devuelve TODAS las de la caja: la decisión tiene que ser correcta aunque la consulta traiga de más.
      findMany: jest.fn(async ({ where }: { where: { cashRegisterId: string | null } }) =>
        sesiones.filter(s => s.cashRegisterId === where.cashRegisterId),
      ),
      findFirst: jest.fn(async ({ where }: { where: { id: string } }) =>
        [...sesiones.map(s => s.id), ...(extra.conocidas ?? [])].includes(where.id) ? { id: where.id } : null,
      ),
    },
  } as unknown as Prisma.TransactionClient
}

const BARRA: Caja = { tipo: 'EXTRA', id: 'barra' }
const sesion = (id: string, abre: string, cierra: string | null = null, cashRegisterId: string | null = 'barra'): Sesion => ({
  id,
  openedAt: mx(abre),
  closedAt: cierra ? mx(cierra) : null,
  cashRegisterId,
})
const pago = (hora: string | null, llega: string, extra: Partial<Parameters<typeof cajonQueAdoptaElCobro>[1]> = {}) => ({
  venueId: 'v1',
  caja: BARRA,
  llegada: mx(llega),
  horaDelCobro: hora ? mx(hora) : null,
  ...extra,
})

describe('cajonQueAdoptaElCobro · regla 2: lo cobrado antes de abrir', () => {
  it('cobro 9:11 en Barra, Barra abre 10:06 (abierta) → esa sesión, antes de abrir', async () => {
    const r = await cajonQueAdoptaElCobro(db([sesion('s10', '2026-12-05T10:06')]), pago('2026-12-05T09:11', '2026-12-05T09:11'))
    expect(r).toEqual({ sesionId: 's10', antesDeAbrir: true })
  })

  it('cobro dentro de la ventana de una sesión → esa, no antes de abrir', async () => {
    const r = await cajonQueAdoptaElCobro(db([sesion('s10', '2026-12-05T10:06')]), pago('2026-12-05T10:30', '2026-12-05T10:30'))
    expect(r).toEqual({ sesionId: 's10', antesDeAbrir: false })
  })

  it('la sesión siguiente ya CERRÓ (y el pago llegó después) → null', async () => {
    const r = await cajonQueAdoptaElCobro(
      db([sesion('s10', '2026-12-05T10:06', '2026-12-05T18:00')]),
      pago('2026-12-05T09:11', '2026-12-05T19:00'),
    )
    expect(r).toBeNull()
  })

  it('llegó con la sesión abierta y ya cerró → esa sesión (el conciliador recalcula su corte)', async () => {
    const r = await cajonQueAdoptaElCobro(
      db([sesion('s10', '2026-12-05T10:06', '2026-12-05T18:00')]),
      pago('2026-12-05T09:40', '2026-12-05T17:59'),
    )
    expect(r).toEqual({ sesionId: 's10', antesDeAbrir: true })
  })

  it('la sesión siguiente abrió al día de negocio siguiente (después de las 4:00) → null', async () => {
    const r = await cajonQueAdoptaElCobro(db([sesion('s8', '2026-12-06T08:00')]), pago('2026-12-05T22:00', '2026-12-05T22:00'))
    expect(r).toBeNull()
  })

  it('cobro 3:30 y apertura 3:50 → la misma (día de negocio anterior, antes de las 4:00)', async () => {
    const r = await cajonQueAdoptaElCobro(db([sesion('s350', '2026-12-06T03:50')]), pago('2026-12-06T03:30', '2026-12-06T03:30'))
    expect(r).toEqual({ sesionId: 's350', antesDeAbrir: true })
  })

  it('NINGUNA, ventaDeTurnoCerrado y cajaDeLaVentaCerrada → null', async () => {
    const d = db([sesion('s10', '2026-12-05T10:06')])
    expect(await cajonQueAdoptaElCobro(d, pago('2026-12-05T09:11', '2026-12-05T09:11', { caja: { tipo: 'NINGUNA' } }))).toBeNull()
    expect(
      await cajonQueAdoptaElCobro(d, pago('2026-12-05T09:11', '2026-12-05T09:11', { marcas: { ventaDeTurnoCerrado: true } })),
    ).toBeNull()
    expect(
      await cajonQueAdoptaElCobro(d, pago('2026-12-05T09:11', '2026-12-05T09:11', { marcas: { cajaDeLaVentaCerrada: true } })),
    ).toBeNull()
  })

  it('«Cambio» hecho sin caja abierta o con una sesión que el SERVIDOR no conoce → como sin elección (ronda 6, regla 2)', async () => {
    const d = db([sesion('s10', '2026-12-05T10:06')])
    expect(await cajonQueAdoptaElCobro(d, pago('2026-12-05T09:11', '2026-12-05T09:11', { exchangeEleccion: null }))).toEqual({
      sesionId: 's10',
      antesDeAbrir: true,
    })
    expect(await cajonQueAdoptaElCobro(d, pago('2026-12-05T09:11', '2026-12-05T09:11', { exchangeEleccion: 'no-existe' }))).toEqual({
      sesionId: 's10',
      antesDeAbrir: true,
    })
    // Con una sesión conocida manda la elección.
    const conOtra = db([sesion('s10', '2026-12-05T10:06')], { conocidas: ['elegida'] })
    expect(await cajonQueAdoptaElCobro(conOtra, pago('2026-12-05T09:11', '2026-12-05T09:11', { exchangeEleccion: 'elegida' }))).toEqual({
      sesionId: 'elegida',
      antesDeAbrir: false,
    })
  })

  it('la hora del aparato no elige sesión, sólo aparta: 3:58 que llega 4:10 con apertura 4:05 → null; sin hora → la de las 4:05', async () => {
    const d = db([sesion('s405', '2026-12-06T04:05')])
    expect(await cajonQueAdoptaElCobro(d, pago('2026-12-06T03:58', '2026-12-06T04:10'))).toBeNull()
    expect(await cajonQueAdoptaElCobro(d, pago(null, '2026-12-06T04:10'))).toEqual({ sesionId: 's405', antesDeAbrir: false })
  })

  it('cierre sin red registrado tarde: cobro 9:11 que sube 10:10, cierre registrado 10:02, apertura 10:06 → null', async () => {
    const d = db([sesion('s7', '2026-12-05T07:00', '2026-12-05T10:02', null), sesion('s1006', '2026-12-05T10:06', null, null)])
    const r = await cajonQueAdoptaElCobro(d, pago('2026-12-05T09:11', '2026-12-05T10:10', { caja: { tipo: 'PRINCIPAL' } }))
    expect(r).toBeNull()
  })

  it('hora desconocida no se adopta: TPV vieja que reenvía 4:05 sin hora, apertura 4:30 → null; hora descartada (>24 h) → null', async () => {
    const d = db([sesion('s430', '2026-12-06T04:30')])
    expect(await cajonQueAdoptaElCobro(d, pago(null, '2026-12-06T04:05'))).toBeNull()
  })

  it('no adopta lo del panel: pago manual sin hora a las 9:11, apertura 10:06 → null', async () => {
    expect(await cajonQueAdoptaElCobro(db([sesion('s10', '2026-12-05T10:06')]), pago(null, '2026-12-05T09:11'))).toBeNull()
  })

  it('caja archivada → null', async () => {
    const r = await cajonQueAdoptaElCobro(
      db([sesion('s10', '2026-12-05T10:06')], { archivada: true }),
      pago('2026-12-05T09:11', '2026-12-05T09:11'),
    )
    expect(r).toBeNull()
  })

  it('venta y devoluciones juntas: con un reembolso sin hora (del panel o del MCP) la venta no se adopta; con hora, sí', async () => {
    const d = db([sesion('s10', '2026-12-05T10:06')])
    expect(
      await cajonQueAdoptaElCobro(d, pago('2026-12-05T09:11', '2026-12-05T09:11', { reembolsosEnEfectivo: [{ horaDelCobro: null }] })),
    ).toBeNull()
    expect(
      await cajonQueAdoptaElCobro(
        d,
        pago('2026-12-05T09:11', '2026-12-05T09:11', { reembolsosEnEfectivo: [{ horaDelCobro: mx('2026-12-05T09:30') }] }),
      ),
    ).toEqual({ sesionId: 's10', antesDeAbrir: true })
  })

  it('M-1: un reembolso hecho en un aparato «Ninguna» (no sabemos de qué cajón salió) también aparta la venta', async () => {
    const r = await cajonQueAdoptaElCobro(
      db([sesion('s10', '2026-12-05T10:06')]),
      pago('2026-12-05T09:11', '2026-12-05T09:11', { reembolsosEnEfectivo: [{ horaDelCobro: mx('2026-12-05T09:30'), sinCaja: true }] }),
    )
    expect(r).toBeNull()
  })

  it('I-1: lo cobrado por cuenta de Rappi antes de abrir queda fuera de la regla 2 (como la apertura); dentro de la ventana, regla 1', async () => {
    const d = db([sesion('s10', '2026-12-05T10:06')])
    expect(await cajonQueAdoptaElCobro(d, pago('2026-12-05T09:20', '2026-12-05T10:20', { porCuentaDeTercero: true }))).toBeNull()
    expect(await cajonQueAdoptaElCobro(d, pago('2026-12-05T10:20', '2026-12-05T10:20', { porCuentaDeTercero: true }))).toEqual({
      sesionId: 's10',
      antesDeAbrir: false,
    })
  })

  it('regresión: la principal no ve las sesiones de Barra', async () => {
    const r = await cajonQueAdoptaElCobro(
      db([sesion('s10', '2026-12-05T10:06')]),
      pago('2026-12-05T09:11', '2026-12-05T09:11', { caja: { tipo: 'PRINCIPAL' } }),
    )
    expect(r).toBeNull()
  })
})

describe('el conciliador le pasa a la decisión lo mismo que filtra su SQL (pagoParaElCajon)', () => {
  const candidato = (extra: Partial<UnpostedCashPayment> = {}): UnpostedCashPayment => ({
    id: 'p1',
    venueId: 'v1',
    orderId: 'o1',
    status: 'COMPLETED',
    type: 'REGULAR',
    method: 'CASH',
    fundsFlow: 'CASH_DRAWER',
    tenderTypeId: null,
    tenderCountsAsCash: null,
    amount: 326,
    tipAmount: 0,
    processedById: null,
    createdAt: mx('2026-12-05T10:20'),
    cashRegisterId: 'barra',
    sinCaja: false,
    horaDelCobro: mx('2026-12-05T09:11'),
    ...extra,
  })
  const d = () => db([sesion('s10', '2026-12-05T10:06')])

  it('sin nada que la aparte → la regla 2 la adopta', async () => {
    expect(await cajonQueAdoptaElCobro(d(), pagoParaElCajon(candidato()))).toEqual({ sesionId: 's10', antesDeAbrir: true })
  })

  it('I-2: la venta con un reembolso que la aparta (sin hora o de «Ninguna») → null', async () => {
    expect(await cajonQueAdoptaElCobro(d(), pagoParaElCajon(candidato({ reembolsoQueAparta: true })))).toBeNull()
  })

  it('I-1: lo cobrado por cuenta de Rappi → null', async () => {
    expect(await cajonQueAdoptaElCobro(d(), pagoParaElCajon(candidato({ thirdPartyCashAmount: 200 })))).toBeNull()
  })
})

describe('notaAntesDeAbrir', () => {
  it('la hora de pared de la sucursal, con el prefijo del contrato', () => {
    expect(notaAntesDeAbrir(mx('2026-12-05T09:11'), TZ)).toBe('Antes de abrir la caja · 09:11')
    expect(notaAntesDeAbrir(mx('2026-12-05T09:11'), TZ).startsWith(NOTA_ANTES_DE_ABRIR)).toBe(true)
  })
})
