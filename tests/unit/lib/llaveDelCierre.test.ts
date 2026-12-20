import { LLAVE_SIN_CIERRE, llaveDelCierre } from '@/lib/llaveDelCierre'

// Permisos 4d-3 (hz:a3cf9914:D28): el PIN del gerente presta el permiso de cerrar ESA caja, para ESE cierre (como Square).
describe('llaveDelCierre', () => {
  const CAJA = 'cmn3a6xr8000kn227eg8zeh50'
  const CIERRE = 'cmn3a6xr8000kn227eg8zeh51'

  it('caja y cierre válidos → cierre-caja:<caja>:<cierre>', () => {
    expect(llaveDelCierre(CAJA, CIERRE)).toBe(`cierre-caja:${CAJA}:${CIERRE}`)
  })

  it.each([
    [undefined, CIERRE],
    [CAJA, undefined],
    ['', CIERRE],
    [CAJA, 'no-es-cuid'],
    ['x'.repeat(25), CIERRE],
    [CAJA.toUpperCase(), CIERRE],
    [`${CAJA}:otra`, CIERRE],
  ])('(%p, %p) → centinela que no encaja con nada', (caja, cierre) => {
    expect(llaveDelCierre(caja as any, cierre as any)).toBe(LLAVE_SIN_CIERRE)
  })
})
