import { createPermissionOverrideSchema } from '@/schemas/mobile/permissionOverride.mobile.schema'

const base = (extra: object) => ({ params: { venueId: 'v1' }, body: { pin: '1234', permission: 'cash-drawer:pay-out', ...extra } })

describe('createPermissionOverrideSchema.operationKey', () => {
  it('conserva operationKey válido', () => {
    const r = createPermissionOverrideSchema.parse(base({ operationKey: 'pay-out:loc-1:500000' }))
    expect(r.body.operationKey).toBe('pay-out:loc-1:500000')
  })
  it('sigue siendo opcional', () => {
    expect(createPermissionOverrideSchema.parse(base({})).body.operationKey).toBeUndefined()
  })
  it.each(['otra:loc-1:5', 'pay-out:loc-1:abc', 'pay-out::5', 'pay-out:a b:5', 'pay-out:loc-1:1234567890123', 'pay-out:sin-llave'])(
    'rechaza operationKey con otro formato (%s)',
    k => {
      expect(createPermissionOverrideSchema.safeParse(base({ operationKey: k })).success).toBe(false)
    },
  )
})

describe('D21 · la llave del PIN del descuento de cuenta atada a ESE carrito y ESE valor', () => {
  const ID = 'cmn3a6xr8000kn227eg8zeh50'
  const CARRITO = '6f1c2a8e-1234-4abc-9def-0123456789ab'
  const con = (operationKey: string) => base({ permission: 'discounts:apply', operationKey })

  it.each([
    `descuento-venta:${ID}:${CARRITO}:p100000`,
    `descuento-venta:manual:${CARRITO}:m1500`,
    `descuento-venta:${ID}:${CARRITO}:p123457`,
    `descuento-venta:cupon:${CARRITO}:m1500`, // 4d: el cupón de «Cobrar» de la terminal (Codex código r1 #1)
  ])('acepta %s', k => {
    expect(createPermissionOverrideSchema.parse(con(k)).body.operationKey).toBe(k)
  })
  it.each([
    `descuento-venta:${ID}:${CARRITO}:p12345678`, // más de 100 %
    `descuento-venta:${ID}:${CARRITO}:x100`,
    `descuento-venta:${ID}:${CARRITO}`,
    `descuento-venta:${ID}::p1000`,
    `descuento-venta:${ID}:corto:p1000`,
    `descuento-venta:${ID}:con espacio-1234:p1000`,
    `descuento-venta:otro:${CARRITO}:p1000`,
    `descuento-venta:renglon:${ID}:${CARRITO}:p1000`,
  ])('rechaza %s', k => {
    expect(createPermissionOverrideSchema.safeParse(con(k)).success).toBe(false)
  })
  it('la de las cajas de hoy (2.25.72) sigue valiendo', () => {
    expect(createPermissionOverrideSchema.parse(con(`descuento-cuenta:${ID}`)).body.operationKey).toBe(`descuento-cuenta:${ID}`)
  })
})

describe('4d-3 · la llave del PIN de «Cerrar caja» atada a ESA caja y ESE cierre', () => {
  const CAJA = 'cmn3a6xr8000kn227eg8zeh50'
  const CIERRE = 'cmn3a6xr8000kn227eg8zeh51'
  const con = (operationKey: string) => base({ permission: 'tpv-shifts:close', operationKey })

  it('acepta cierre-caja:<caja>:<cierre>', () => {
    const k = `cierre-caja:${CAJA}:${CIERRE}`
    expect(createPermissionOverrideSchema.parse(con(k)).body.operationKey).toBe(k)
  })
  it.each([
    `cierre-caja:${CAJA}`,
    `cierre-caja:${CAJA}:${CIERRE}:c125000`,
    `cierre-caja:${CAJA}:no-es-cuid`,
    `cierre-caja::${CIERRE}`,
    'cierre-caja:sin-llave',
  ])('rechaza %s', k => {
    expect(createPermissionOverrideSchema.safeParse(con(k)).success).toBe(false)
  })
})
