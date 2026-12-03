import { redactDirectoryResult } from '@/mcp/directory/redact'

const asText = (data: unknown) => ({ content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] })
const parsed = (r: { content: Array<{ text: string }> }) => JSON.parse(r.content[0].text)

// El directorio no publica identificadores fiscales ni de integraciones, ni invita a comprar planes.
describe('filtro de respuestas del catálogo de directorio', () => {
  it('quita folios fiscales, RFC e identificadores de integraciones a cualquier profundidad', () => {
    const r = redactDirectoryResult(
      asText({
        transfer: { id: 't1', fiscalUuid: 'UUID-CFDI', fiscalReference: 'F-1', lines: [{ qty: 2, rfc: 'XAXX010101000' }] },
        channels: [
          {
            provider: 'UBER',
            ownerAuthorizedClientId: 'cid',
            ownerAuthorizedStoreId: 'store',
            ownerAuthorizedByIntentId: 'i',
            activatingIntentId: 'a',
            activationOwner: 'o',
            ownerAuthorizedEnvironment: 'prod',
            revocationVersion: 2,
            externalAccountId: 'acc',
            externalLocationId: 'loc',
            active: true,
          },
        ],
        rows: [{ amount: 10, externalMerchantId: 'm1', issuerCountryCode: 'MX', internationalityShadow: { a: 1 }, providerReference: 'p' }],
      }),
    )
    expect(parsed(r)).toEqual({
      transfer: { id: 't1', lines: [{ qty: 2 }] },
      channels: [{ provider: 'UBER', active: true }],
      rows: [{ amount: 10 }],
    })
  })

  it('elimina la invitación a subir de plan y conserva el aviso de qué falta', () => {
    const msg =
      'Las reservaciones no está incluido en el plan actual de este local (requiere RESERVATIONS). El dueño puede subir de plan en el dashboard (Configuración → Plan).'
    const r = redactDirectoryResult(asText({ ok: false, planRequired: true, error: msg }))
    expect(parsed(r).error).toBe('Las reservaciones no está incluido en el plan actual de este local (requiere RESERVATIONS).')
  })

  // Tarjeta de sellos fase 1: `loyalty_status` ya estaba en la tanda revisada; su salida nueva (`stamps`) nace sólo en el MCP libre.
  it('loyalty_status pierde `stamps` en el directorio (sólo esa herramienta y sólo en el primer nivel); otra herramienta con `stamps` lo conserva', () => {
    const estado = {
      venueId: 'v1',
      configured: true,
      stamps: { enabled: true, required: 7 },
      program: { active: true, stamps: 'no es de primer nivel' },
    }

    expect(parsed(redactDirectoryResult(asText(estado), 'loyalty_status'))).toEqual({
      venueId: 'v1',
      configured: true,
      program: { active: true, stamps: 'no es de primer nivel' },
    })
    // Otra herramienta, o ninguna, conserva su llave `stamps`: no es una llave censurada para todo el directorio.
    expect(parsed(redactDirectoryResult(asText({ stamps: [1, 2] }), 'otra_herramienta'))).toEqual({ stamps: [1, 2] })
    expect(parsed(redactDirectoryResult(asText({ stamps: [1, 2] })))).toEqual({ stamps: [1, 2] })
  })

  it('deja intactas las respuestas sin datos sensibles y el texto que no es JSON', () => {
    const data = { venueId: 'v1', total: 3, items: [{ name: 'Café', price: 35 }] }
    expect(parsed(redactDirectoryResult(asText(data)))).toEqual(data)
    const plain = { content: [{ type: 'text', text: 'Orden KDS no encontrada' }], isError: true }
    expect(redactDirectoryResult(plain)).toEqual(plain)
  })
})
