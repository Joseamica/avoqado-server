import {
  DispatchInterVenueTransferSchema,
  ReceiveInterVenueTransferSchema,
  ResolveInterVenueTransferVarianceSchema,
} from '@/schemas/dashboard/interVenueTransfer.schema'

// hz:35560d5d:D1 — la versión del traslado que vio la persona viaja hasta el servicio. La validación reemplaza `req.body` por lo
// que el esquema conoce: sin el campo aquí, la versión se perdería en silencio y la revisión nunca correría.
const params = { venueId: 'v1', transferId: 't1' }
const casos = [
  ['despachar', DispatchInterVenueTransferSchema, { items: [{ itemId: 'i1', quantity: 1 }] }],
  ['recibir', ReceiveInterVenueTransferSchema, { items: [{ itemId: 'i1', quantity: 1 }] }],
  ['cerrar diferencia', ResolveInterVenueTransferVarianceSchema, { items: [{ itemId: 'i1', quantity: 1, reason: 'DAMAGED' }] }],
] as const

describe.each(casos)('%s: la versión que vio la persona', (_nombre, schema, body) => {
  it('se conserva cuando llega', () => {
    const r = schema.safeParse({ params, body: { ...body, expectedVersion: 3 } })
    expect(r.success && r.data.body.expectedVersion).toBe(3)
  })

  it('es opcional: una app vieja que no la manda sigue pasando', () => {
    const r = schema.safeParse({ params, body })
    expect(r.success).toBe(true)
    expect(r.success && r.data.body.expectedVersion).toBeUndefined()
  })

  it.each([-1, 1.5, '3'])('rechaza %p con un mensaje en español', valor => {
    const r = schema.safeParse({ params, body: { ...body, expectedVersion: valor } })
    expect(r.success).toBe(false)
    expect(!r.success && r.error.issues[0].message).toMatch(/versión/i)
  })
})
