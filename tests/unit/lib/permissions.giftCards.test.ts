/**
 * Tarjetas de regalo — permisos (spec §9; índice C1).
 * Cajero: vender, cobrar con saldo y consultar. Gerente, administrador y dueño: además ajustar, bloquear, reponer y cancelar.
 * En marca blanca sólo VENDER depende de la función GIFT_CARDS: cobrar y consultar saldo existente nunca se apagan (spec §6).
 */
import { StaffRole } from '@prisma/client'
import { DEFAULT_PERMISSIONS, INDIVIDUAL_PERMISSIONS_BY_RESOURCE, expandWildcards, fabricaConcede } from '@/lib/permissions'
import { PERMISSION_TO_FEATURE_MAP } from '@/services/access/access.service'

const TODOS = ['giftCards:read', 'giftCards:sell', 'giftCards:redeem', 'giftCards:manage', 'giftCards:enable']
const DE_GERENTE = ['giftCards:read', 'giftCards:sell', 'giftCards:redeem', 'giftCards:manage']
const MOSTRADOR = ['giftCards:read', 'giftCards:sell', 'giftCards:redeem']

describe('giftCards: catálogo del editor de roles', () => {
  it('los cinco permisos se pueden asignar uno por uno', () => {
    expect(INDIVIDUAL_PERMISSIONS_BY_RESOURCE.giftCards).toEqual(TODOS)
  })

  it('giftCards:* se expande a los cinco (sin la entrada del catálogo el comodín no se expandiría)', () => {
    expect(expandWildcards(['giftCards:*'])).toEqual([...TODOS].sort())
  })
})

describe('giftCards: permisos de fábrica', () => {
  it('el cajero vende, cobra con saldo y consulta, pero no administra', () => {
    for (const p of MOSTRADOR) expect(fabricaConcede(StaffRole.CASHIER, p)).toBe(true)
    expect(fabricaConcede(StaffRole.CASHIER, 'giftCards:manage')).toBe(false)
    expect(DEFAULT_PERMISSIONS[StaffRole.CASHIER]).toEqual(expect.arrayContaining(MOSTRADOR))
  })

  it.each([StaffRole.ADMIN, StaffRole.OWNER])('%s tiene los cinco por comodín, también prender', role => {
    expect(DEFAULT_PERMISSIONS[role]).toContain('giftCards:*')
    for (const p of TODOS) expect(fabricaConcede(role, p)).toBe(true)
  })

  // Founder, 3-nov-2026: «admin +» prende. El gerente sigue administrando tarjetas y montos, pero no mueve el interruptor.
  it('el gerente administra, pero no prende ni apaga: ya no tiene el comodín', () => {
    expect(DEFAULT_PERMISSIONS[StaffRole.MANAGER]).not.toContain('giftCards:*')
    for (const p of DE_GERENTE) expect(fabricaConcede(StaffRole.MANAGER, p)).toBe(true)
    expect(fabricaConcede(StaffRole.MANAGER, 'giftCards:enable')).toBe(false)
  })

  it('el cajero no prende', () => {
    expect(fabricaConcede(StaffRole.CASHIER, 'giftCards:enable')).toBe(false)
  })

  it.each([StaffRole.WAITER, StaffRole.HOST, StaffRole.KITCHEN, StaffRole.VIEWER])('%s no tiene ninguno', role => {
    for (const p of TODOS) expect(fabricaConcede(role, p)).toBe(false)
  })

  it('SUPERADMIN pasa por *:*', () => {
    for (const p of TODOS) expect(fabricaConcede(StaffRole.SUPERADMIN, p)).toBe(true)
  })
})

describe('giftCards: marca blanca', () => {
  it('sólo VENDER exige la función GIFT_CARDS', () => {
    expect(PERMISSION_TO_FEATURE_MAP['giftCards:sell']).toBe('GIFT_CARDS')
    for (const p of ['giftCards:read', 'giftCards:redeem', 'giftCards:manage', 'giftCards:enable'])
      expect(PERMISSION_TO_FEATURE_MAP[p]).toBeUndefined()
  })
})

describe('regresión', () => {
  it('el mostrador conserva paquetes y el gerente su comodín', () => {
    for (const p of ['creditPacks:read', 'creditPacks:sell', 'creditPacks:redeem']) expect(fabricaConcede(StaffRole.CASHIER, p)).toBe(true)
    expect(DEFAULT_PERMISSIONS[StaffRole.MANAGER]).toContain('creditPacks:*')
  })

  it('los pases siguen atados a su función en marca blanca', () => {
    expect(PERMISSION_TO_FEATURE_MAP['reservations:manage-passes']).toBe('AGGREGATOR_PASSES')
  })
})
