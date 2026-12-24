import {
  cuentaDeCobrarAjena,
  llaveDeCancelarCuenta,
  llaveDeCargo,
  llaveDeCobrarAjena,
  llaveDeCortesia,
  llaveDeRegresarSaldo,
  pideSaberQuien,
} from '@/lib/llavesDeCuenta'
import { createPermissionOverrideSchema } from '@/schemas/mobile/permissionOverride.mobile.schema'

const ORDEN = 'c' + 'a'.repeat(24)

describe('llaves de cuenta (Permisos 4e-2)', () => {
  it('arma las dos llaves de cuenta', () => {
    expect(llaveDeCancelarCuenta(ORDEN)).toBe(`cuenta:cancelar:${ORDEN}`)
    expect(llaveDeRegresarSaldo(ORDEN, 15000)).toBe(`cuenta:regresar-saldo-y-cancelar:${ORDEN}:15000`)
  })

  it('el emisor del PIN acepta las llaves de cuenta y rechaza otras formas', () => {
    const pide = (operationKey: string) =>
      createPermissionOverrideSchema.safeParse({
        params: { venueId: 'c' + 'v'.repeat(24) },
        body: { pin: '1234', permission: 'orders:cancel-unpaid', operationKey },
      }).success
    expect(pide(`cuenta:cancelar:${ORDEN}`)).toBe(true)
    expect(pide(`cuenta:regresar-saldo-y-cancelar:${ORDEN}:15000`)).toBe(true)
    expect(pide(`cuenta:regresar-saldo-y-cancelar:${ORDEN}`)).toBe(false)
    expect(pide(`cuenta:cancelar:${ORDEN}:15000`)).toBe(false)
    expect(pide(`cuenta:borrar:${ORDEN}`)).toBe(false)
    expect(pide('cuenta:cancelar:abc')).toBe(false)
    expect(pide(`pedido-en-linea:listo:${ORDEN}`)).toBe(true) // regresión 4e-1
  })
})

describe('llaves de la cuenta de una mesa (Permisos 4e-5)', () => {
  const CARGO = 'c' + 'b'.repeat(24)
  const elEmisorAcepta = (operationKey: string) =>
    createPermissionOverrideSchema.safeParse({
      params: { venueId: 'c' + 'v'.repeat(24) },
      body: { pin: '1234', permission: 'orders:comp', operationKey },
    }).success

  it('cobrar la cuenta de otro mesero: arma la llave y dice de qué cuenta es', () => {
    expect(llaveDeCobrarAjena(ORDEN)).toBe(`cuenta:cobrar-ajena:${ORDEN}`)
    expect(cuentaDeCobrarAjena(`cuenta:cobrar-ajena:${ORDEN}`)).toBe(ORDEN)
    for (const otra of [
      null,
      undefined,
      '',
      'cuenta:cobrar-ajena:abc',
      `cuenta:cobrar-ajena:${ORDEN}:1`,
      `x-cuenta:cobrar-ajena:${ORDEN}`,
      `cuenta:cancelar:${ORDEN}`,
    ]) {
      expect([otra, cuentaDeCobrarAjena(otra)]).toEqual([otra, null])
    }
  })

  it('piden saber quién sólo las que valen al darlas y no tienen texto propio: abrir una cuenta y cobrar la de otro mesero', () => {
    const LOCAL = '3f1c2a4e-9b7d-4c1e-8a2b-1d2e3f4a5b6c'
    const si = [`cuenta:cobrar-ajena:${ORDEN}`, `mesa:abrir:${LOCAL}`]
    const no = [
      null,
      undefined,
      '',
      `cuenta:cancelar:${ORDEN}`,
      `cuenta:cortesia:${ORDEN}:7:45000`,
      `cierre-caja:${ORDEN}:${CARGO}`,
      'mesa:abrir:sin-cuenta',
    ]
    expect([...si, ...no].filter(pideSaberQuien)).toEqual(si)
  })

  it.each([45000, 0, 9_999_999_999])('un entero ≥ 0 pasa (%p) y el emisor del PIN acepta la llave', n => {
    expect(llaveDeCortesia(ORDEN, 7, n)).toBe(`cuenta:cortesia:${ORDEN}:7:${n}`)
    expect(llaveDeCortesia(ORDEN, n, 45000)).toBe(`cuenta:cortesia:${ORDEN}:${n}:45000`)
    expect(llaveDeCargo(ORDEN, CARGO, n)).toBe(`cuenta:cargo:${ORDEN}:${CARGO}:${n}`)
    for (const llave of [llaveDeCortesia(ORDEN, 7, n), llaveDeCortesia(ORDEN, n, 45000), llaveDeCargo(ORDEN, CARGO, n)]) {
      expect([llave, elEmisorAcepta(llave)]).toEqual([llave, true])
    }
  })

  it.each([1.5, -1, '450', 10_000_000_000, NaN, null, undefined])('lo demás (%p) da el centinela, que el emisor del PIN rechaza', n => {
    const cortesia = `cuenta:cortesia:${ORDEN}:sin-importe`
    const cargo = `cuenta:cargo:${ORDEN}:${CARGO}:sin-importe`
    expect(llaveDeCortesia(ORDEN, 7, n)).toBe(cortesia)
    expect(llaveDeCortesia(ORDEN, n, 45000)).toBe(cortesia)
    expect(llaveDeCortesia(ORDEN, n, n)).toBe(cortesia)
    expect(llaveDeCargo(ORDEN, CARGO, n)).toBe(cargo)
    expect([elEmisorAcepta(cortesia), elEmisorAcepta(cargo)]).toEqual([false, false])
  })

  // El cuerpo llega sin validar: `[CARGO]` se escribiría igual que `CARGO`, y `{ toString: 1 }` lanzaría al volverse texto.
  it.each([undefined, null, '', 'abc', 42, [CARGO], { toString: 1 }])(
    'un cobro que no es un id (%j) arma una llave que ningún PIN puede tener',
    id => {
      const llave = llaveDeCargo(ORDEN, id, 45000)
      expect([llave, elEmisorAcepta(llave)]).toEqual([llave, false])
    },
  )
})
