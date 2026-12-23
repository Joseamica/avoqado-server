/**
 * Tarjeta de sellos, fase 1 (hz:ca384958:D2, D1b): qué cajas del negocio todavía NO aplican «qué da sello» ni el premio de un producto o
 * de una categoría. Una caja anterior regala lo más caro de la cuenta: el DASHBOARD las lista junto al selector.
 */
import {
  COMBO_MIN_APP_VERSION,
  cajaAplicaElCombo,
  cajasQueNoAplicanElCombo,
  hayCajaQueNoAplicaElCombo,
  TARJETA_DE_SELLOS_MIN_APP_VERSION,
  cajaAplicaLaTarjetaDeSellos,
  cajasQueNoAplicanLaTarjeta,
} from '@/services/loyalty/cajasDeLaTarjetaDeSellos'
import { prismaMock } from '../../../__helpers__/setup'

describe('cajaAplicaLaTarjetaDeSellos', () => {
  it('ANDROID y WINDOWS desde la 2.25.70 (la que trae la caja nueva); iOS todavía no', () => {
    expect(TARJETA_DE_SELLOS_MIN_APP_VERSION).toEqual({ POS_ANDROID: '2.25.70', POS_IOS: null, POS_DESKTOP: '2.25.70' })
    expect(cajaAplicaLaTarjetaDeSellos('POS_ANDROID', '2.25.70')).toBe(true)
    expect(cajaAplicaLaTarjetaDeSellos('POS_ANDROID', '2.25.71-dev')).toBe(true)
    expect(cajaAplicaLaTarjetaDeSellos('POS_ANDROID', '2.25.69')).toBe(false)
    expect(cajaAplicaLaTarjetaDeSellos('POS_DESKTOP', '2.25.70-escritorio')).toBe(true)
    expect(cajaAplicaLaTarjetaDeSellos('POS_DESKTOP', '2.25.9')).toBe(false) // número por número, no como texto
    expect(cajaAplicaLaTarjetaDeSellos('POS_IOS', '9.9.9')).toBe(false)
  })

  it('sin versión o sin prefijo numérico no se adivina: no la aplica', () => {
    expect(cajaAplicaLaTarjetaDeSellos('POS_ANDROID', null)).toBe(false)
    expect(cajaAplicaLaTarjetaDeSellos('POS_ANDROID', '')).toBe(false)
    expect(cajaAplicaLaTarjetaDeSellos('POS_ANDROID', 'v2.25.70')).toBe(false)
  })
})

describe('cajasQueNoAplicanLaTarjeta', () => {
  beforeEach(() => prismaMock.terminal.findMany.mockReset())

  it('🔴 lista sólo las cajas viejas, con su nombre, su app y su versión', async () => {
    prismaMock.terminal.findMany.mockResolvedValue([
      { name: 'Barra', type: 'POS_ANDROID', version: '2.25.69' },
      { name: 'Caja 1', type: 'POS_ANDROID', version: '2.25.70' },
      { name: 'iPad', type: 'POS_IOS', version: '1.15.12' },
      { name: 'PC', type: 'POS_DESKTOP', version: null },
    ])

    await expect(cajasQueNoAplicanLaTarjeta('v1')).resolves.toEqual([
      { name: 'Barra', platform: 'POS_ANDROID', appVersion: '2.25.69' },
      { name: 'iPad', platform: 'POS_IOS', appVersion: '1.15.12' },
      { name: 'PC', platform: 'POS_DESKTOP', appVersion: null },
    ])
  })

  it('🔴 la caja de WINDOWS registrada como Android («-escritorio») se lista como Windows', async () => {
    // Medido en producción el 5-dic: las 18 cajas de WINDOWS llegan como POS_ANDROID con la versión «…-escritorio».
    prismaMock.terminal.findMany.mockResolvedValue([
      { name: 'PC Caja', type: 'POS_ANDROID', version: '2.25.41-escritorio' },
      { name: 'PC nueva', type: 'POS_ANDROID', version: '2.25.70-escritorio' },
    ])

    await expect(cajasQueNoAplicanLaTarjeta('v1')).resolves.toEqual([
      { name: 'PC Caja', platform: 'POS_DESKTOP', appVersion: '2.25.41-escritorio' },
    ])
  })

  it('pregunta sólo por las cajas de ESTE negocio, no retiradas, vistas en 30 días y con tope', async () => {
    prismaMock.terminal.findMany.mockResolvedValue([])
    const ahora = new Date('2026-12-05T12:00:00.000Z')

    await cajasQueNoAplicanLaTarjeta('v1', ahora)

    const args = prismaMock.terminal.findMany.mock.calls[0][0]
    expect(args.where).toEqual({
      venueId: 'v1',
      type: { in: ['POS_ANDROID', 'POS_IOS', 'POS_DESKTOP'] },
      status: { not: 'RETIRED' },
      lastHeartbeat: { gte: new Date('2026-11-05T12:00:00.000Z') },
    })
    expect(args.take).toBe(200)
  })
})

describe('combo: cajas que no lo aplican (hz:ca384958:D3)', () => {
  const minimasOriginales = { ...COMBO_MIN_APP_VERSION }
  afterEach(() => Object.assign(COMBO_MIN_APP_VERSION, minimasOriginales))
  beforeEach(() => {
    prismaMock.terminal.groupBy.mockReset()
    prismaMock.terminal.findMany.mockReset()
  })
  const ponerMinimas = () => Object.assign(COMBO_MIN_APP_VERSION, { POS_ANDROID: '2.26.0', POS_DESKTOP: '2.26.0' })

  it('encendido (S8): ANDROID y WINDOWS desde la 2.25.81, la primera versión con el combo; iOS no', () => {
    expect(minimasOriginales).toEqual({ POS_ANDROID: '2.25.81', POS_IOS: null, POS_DESKTOP: '2.25.81' })
    expect(cajaAplicaElCombo('POS_ANDROID', '2.25.81')).toBe(true)
    expect(cajaAplicaElCombo('POS_ANDROID', '2.25.80')).toBe(false)
    expect(cajaAplicaElCombo('POS_DESKTOP', '2.25.81')).toBe(true)
    expect(cajaAplicaElCombo('POS_DESKTOP', '2.25.80')).toBe(false)
    expect(cajaAplicaElCombo('POS_IOS', '9.9.9')).toBe(false)
  })

  it('con la mínima puesta, número por número; iOS (sin mínima) no', () => {
    ponerMinimas()
    expect(cajaAplicaElCombo('POS_ANDROID', '2.26.0')).toBe(true)
    expect(cajaAplicaElCombo('POS_ANDROID', '2.25.99')).toBe(false)
    expect(cajaAplicaElCombo('POS_DESKTOP', '2.26.1-escritorio')).toBe(true)
    expect(cajaAplicaElCombo('POS_IOS', '9.9.9')).toBe(false)
  })

  it('agrupa TODAS las cajas activas por tipo y versión con el mismo filtro (tipo, no retirada, vista en 30 días)', async () => {
    ponerMinimas()
    prismaMock.terminal.groupBy.mockResolvedValue([] as never)
    const ahora = new Date('2026-12-05T12:00:00.000Z')
    await expect(hayCajaQueNoAplicaElCombo('v1', ahora)).resolves.toBe(false)
    const args = prismaMock.terminal.groupBy.mock.calls[0][0] as any
    expect(args.by).toEqual(['type', 'version'])
    expect(args.where).toEqual({
      venueId: 'v1',
      type: { in: ['POS_ANDROID', 'POS_IOS', 'POS_DESKTOP'] },
      status: { not: 'RETIRED' },
      lastHeartbeat: { gte: new Date('2026-11-05T12:00:00.000Z') },
    })
  })

  it('con una caja iOS activa hay caja que no lo aplica; con sólo cajas al día, no', async () => {
    ponerMinimas()
    prismaMock.terminal.groupBy.mockResolvedValue([{ type: 'POS_ANDROID', version: '2.26.1', _count: { _all: 3 } }] as never)
    await expect(hayCajaQueNoAplicaElCombo('v1')).resolves.toBe(false)
    prismaMock.terminal.groupBy.mockResolvedValue([
      { type: 'POS_ANDROID', version: '2.26.1', _count: { _all: 3 } },
      { type: 'POS_IOS', version: '1.15.12', _count: { _all: 1 } },
    ] as never)
    prismaMock.terminal.findMany.mockResolvedValue([{ name: 'iPad', type: 'POS_IOS', version: '1.15.12' }] as never)
    await expect(hayCajaQueNoAplicaElCombo('v1')).resolves.toBe(true)
  })

  it('🔴 la lista filtra las viejas ANTES del tope: pide sólo los pares tipo/versión incompatibles y cuenta el total', async () => {
    ponerMinimas()
    prismaMock.terminal.groupBy.mockResolvedValue([
      { type: 'POS_ANDROID', version: '2.26.1', _count: { _all: 250 } },
      { type: 'POS_ANDROID', version: '2.25.60', _count: { _all: 1 } },
      { type: 'POS_DESKTOP', version: null, _count: { _all: 2 } },
    ] as never)
    prismaMock.terminal.findMany.mockResolvedValue([
      { name: 'Barra', type: 'POS_ANDROID', version: '2.25.60' },
      { name: 'PC', type: 'POS_DESKTOP', version: null },
    ] as never)

    const r = await cajasQueNoAplicanElCombo('v1')

    expect(r.total).toBe(3)
    expect(r.cajas).toEqual([
      { name: 'Barra', platform: 'POS_ANDROID', appVersion: '2.25.60' },
      { name: 'PC', platform: 'POS_DESKTOP', appVersion: null },
    ])
    const args = prismaMock.terminal.findMany.mock.calls[0][0] as any
    expect(args.where.OR).toEqual([
      { type: 'POS_ANDROID', version: '2.25.60' },
      { type: 'POS_DESKTOP', version: null },
    ])
    expect(args.take).toBe(200)
  })

  it('sin pares incompatibles no lee la lista', async () => {
    ponerMinimas()
    prismaMock.terminal.groupBy.mockResolvedValue([{ type: 'POS_ANDROID', version: '2.26.1', _count: { _all: 3 } }] as never)
    await expect(cajasQueNoAplicanElCombo('v1')).resolves.toEqual({ cajas: [], total: 0 })
    expect(prismaMock.terminal.findMany).not.toHaveBeenCalled()
  })
})
