import { exigirCreditoDeLosServicios } from '@/services/reservation/creditRedemption.service'

/**
 * hz:58b8415a:D2: «Requiere crédito para reservar» también en CITAS de un servicio (en clases ya se exigía): necesita, en lo que se
 * va a canjear, un saldo de SU producto. Un servicio sin la marca no pide nada. Saldos de otro negocio no cuentan.
 */
function dbFalsa(
  productos: { id: string; requireCreditForBooking: boolean }[],
  saldos: { id: string; productId: string; alsoCovers?: { productId: string }[] }[],
) {
  return {
    product: {
      findMany: jest.fn(async ({ where }: any) =>
        productos.filter(p => where.id.in.includes(p.id) && (!where.requireCreditForBooking || p.requireCreditForBooking)),
      ),
    },
    creditItemBalance: { findMany: jest.fn(async ({ where }: any) => saldos.filter(s => where.id.in.includes(s.id))) },
  } as any
}

describe('exigirCreditoDeLosServicios', () => {
  const TRATAMIENTO = { id: 'trat', requireCreditForBooking: true }
  const CONSULTA = { id: 'cons', requireCreditForBooking: false }

  it('un servicio que exige crédito sin saldo: 400 con code CREDIT_REQUIRED_FOR_BOOKING', async () => {
    await expect(exigirCreditoDeLosServicios(dbFalsa([TRATAMIENTO], []), 'v1', ['trat'], [])).rejects.toMatchObject({
      statusCode: 400,
      code: 'CREDIT_REQUIRED_FOR_BOOKING',
    })
  })

  it('un saldo de OTRO servicio no cuenta', async () => {
    const db = dbFalsa([TRATAMIENTO], [{ id: 'b-cons', productId: 'cons' }])
    await expect(exigirCreditoDeLosServicios(db, 'v1', ['trat'], ['b-cons'])).rejects.toMatchObject({
      code: 'CREDIT_REQUIRED_FOR_BOOKING',
    })
  })

  it('hz:cf6cbc51:D5: un saldo para varias clases cuenta por cualquiera de ellas, y por otra no', async () => {
    const saldo = { id: 'b-varias', productId: 'cons', alsoCovers: [{ productId: 'trat' }] }
    await expect(exigirCreditoDeLosServicios(dbFalsa([TRATAMIENTO], [saldo]), 'v1', ['trat'], [saldo.id])).resolves.toBeUndefined()
    const OTRO = { id: 'otro', requireCreditForBooking: true }
    await expect(exigirCreditoDeLosServicios(dbFalsa([OTRO], [saldo]), 'v1', ['otro'], [saldo.id])).rejects.toMatchObject({
      code: 'CREDIT_REQUIRED_FOR_BOOKING',
    })
  })

  it('cita de VARIOS servicios: queda como antes (no se exige aquí; es de hz:58b8415a:D1) y no consulta nada', async () => {
    const db = dbFalsa([CONSULTA, TRATAMIENTO], [])
    await expect(exigirCreditoDeLosServicios(db, 'v1', ['cons', 'trat'], [])).resolves.toBeUndefined()
    expect(db.product.findMany).not.toHaveBeenCalled()
  })

  it('servicios sin la marca no piden nada y no consultan saldos', async () => {
    const db = dbFalsa([CONSULTA], [])
    await expect(exigirCreditoDeLosServicios(db, 'v1', ['cons'], [])).resolves.toBeUndefined()
    expect(db.creditItemBalance.findMany).not.toHaveBeenCalled()
  })

  it('los saldos se buscan sólo dentro del negocio', async () => {
    const db = dbFalsa([TRATAMIENTO], [{ id: 'b-trat', productId: 'trat' }])
    await exigirCreditoDeLosServicios(db, 'v1', ['trat'], ['b-trat'])
    expect(db.creditItemBalance.findMany.mock.calls[0][0].where).toMatchObject({ creditPackPurchase: { venueId: 'v1' } })
    expect(db.product.findMany.mock.calls[0][0].where).toMatchObject({ venueId: 'v1' })
  })
})

describe('exigirCreditoDeLosServicios (regresión)', () => {
  it('lee la marca de cada producto: uno sin «Requiere crédito» no pide nada aunque la consulta lo devuelva', async () => {
    const db = {
      product: { findMany: jest.fn(async () => [{ id: 'cons', name: 'Consulta', requireCreditForBooking: false }]) },
      creditItemBalance: { findMany: jest.fn(async () => []) },
    } as any
    await expect(exigirCreditoDeLosServicios(db, 'v1', ['cons'], [])).resolves.toBeUndefined()
  })
})
