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

  // hz:5fad4f26:D1: el área de reportes es nueva en el MCP manual; las herramientas certificadas responden lo que se revisó.
  it('el mix por categoría y las categorías salen sin el área de reportes, con todo lo demás intacto', () => {
    const mix = redactDirectoryResult(
      asText({
        venueId: 'v1',
        count: 2,
        categories: [
          { category: 'Bizcochero', revenue: 300, quantity: 30, percentage: 75, reportArea: 'Panadería' },
          { category: 'Souvenirs', revenue: 100, quantity: 2, percentage: 25, reportArea: null },
        ],
        reportAreas: [{ reportArea: 'Panadería', revenue: 300, quantity: 30, percentage: 75, categories: 1 }],
      }),
    )
    expect(parsed(mix)).toEqual({
      venueId: 'v1',
      count: 2,
      categories: [
        { category: 'Bizcochero', revenue: 300, quantity: 30, percentage: 75 },
        { category: 'Souvenirs', revenue: 100, quantity: 2, percentage: 25 },
      ],
    })

    const categorias = redactDirectoryResult(
      asText({ categories: [{ name: 'Bizcochero', description: null, active: true, products: 12, reportArea: 'Panadería' }] }),
    )
    expect(parsed(categorias)).toEqual({ categories: [{ name: 'Bizcochero', description: null, active: true, products: 12 }] })
  })

  it('elimina la invitación a subir de plan y conserva el aviso de qué falta', () => {
    const msg =
      'Las reservaciones: el plan actual de este local no incluye esta función (requiere RESERVATIONS). El dueño puede subir de plan en el dashboard (Configuración → Plan).'
    const r = redactDirectoryResult(asText({ ok: false, planRequired: true, error: msg }))
    expect(parsed(r).error).toBe('Las reservaciones: el plan actual de este local no incluye esta función (requiere RESERVATIONS).')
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
  // Varias cajas (Task 11): las tres herramientas de caja certificadas responden lo que se revisó; lo nuevo vive sólo en el MCP libre.
  it('🔴 cajas certificadas: cash_closeout sin porCaja/sinCaja y las gavetas sin cajaId/cajaNombre; el resto intacto', () => {
    const corte = redactDirectoryResult(
      asText({
        venueId: 'v1',
        currentDrawer: { expectedCash: 10 },
        recentCloseouts: [],
        porCaja: [{ cajaId: null, nombre: 'Caja principal' }],
        sinCaja: 5,
      }),
      'cash_closeout',
    )
    expect(parsed(corte)).toEqual({ venueId: 'v1', currentDrawer: { expectedCash: 10 }, recentCloseouts: [] })

    const sesion = { id: 's1', status: 'OPEN', shiftId: null, cajaId: 'c1', cajaNombre: 'Barra', startingAmount: 500 }
    const { cajaId, cajaNombre, ...revisada } = sesion
    void cajaId
    void cajaNombre
    for (const tool of ['get_cash_drawer_status', 'list_cash_drawer_sessions']) {
      expect(parsed(redactDirectoryResult(asText({ venueId: 'v1', sessions: [sesion], current: sesion }), tool))).toEqual({
        venueId: 'v1',
        sessions: [revisada],
        current: revisada,
      })
    }
    // Otra herramienta con una llave del mismo nombre no pierde nada.
    expect(parsed(redactDirectoryResult(asText({ cajaId: 'c1', porCaja: [] }), 'daily_sales'))).toEqual({ cajaId: 'c1', porCaja: [] })
  })

  // hz:3d4be3d8:D3: si un descuento se aplica solo (en la tienda o en la caja) nace sólo en el MCP libre.
  it('🔴 comisiones certificadas: sin `tierPeriod` ni la vigencia; otra herramienta conserva `status`', () => {
    const revisado = {
      id: 'c1',
      name: 'Vendedores',
      calcType: 'TIERED',
      tiers: [{ level: 1, name: 'Base', from: 0, to: null, rate: 0.02 }],
    }
    const deHoy = { ...revisado, tierPeriod: 'BIWEEKLY', status: 'ACTIVE', effectiveFrom: '2026-12-01', effectiveTo: null }
    const lista = (schemes: object[]) => ({ venuesInScope: 1, schemes })
    expect(parsed(redactDirectoryResult(asText(lista([deHoy])), 'list_commission_schemes'))).toEqual(lista([revisado]))
    expect(parsed(redactDirectoryResult(asText({ status: 'PAID' }), 'commission_payouts'))).toEqual({ status: 'PAID' })
  })

  it('🔴 list_discounts certificado: sin `automatic` ni `autoApplyInPos`; otra herramienta los conserva', () => {
    const revisado = { name: 'Martes', type: 'PERCENTAGE', value: 20, active: true, couponCodes: 0 }
    const deHoy = { venueId: 'v1', count: 1, discounts: [{ ...revisado, automatic: false, autoApplyInPos: true }] }
    expect(parsed(redactDirectoryResult(asText(deHoy), 'list_discounts'))).toEqual({ venueId: 'v1', count: 1, discounts: [revisado] })
    expect(parsed(redactDirectoryResult(asText(deHoy), 'otra_herramienta'))).toEqual(deHoy)
  })

  // hz:8095744c:D16: lo que falta descontar de los depósitos nace sólo en el MCP libre.
  it('🔴 available_balance certificado: sin `pendingDeduction`; otra herramienta lo conserva', () => {
    const revisado = { venueId: 'v1', pendingSettlement: 193, estimatedNextSettlement: { date: null, amount: 0 } }
    const deHoy = { ...revisado, pendingDeduction: 94.5 }
    expect(parsed(redactDirectoryResult(asText(deHoy), 'available_balance'))).toEqual(revisado)
    expect(parsed(redactDirectoryResult(asText(deHoy), 'otra_herramienta'))).toEqual(deHoy)
  })

  // hz:5e629f81:D4 (Codex r3): surtir en presentación vive sólo en el MCP libre; el certificado responde lo que se revisó.
  it('🔴 traslados y presentaciones certificados: sin precio de surtido, área, ubicación ni presentación', () => {
    const revisado = { id: 'i1', quantityRequested: '21.96', quantityDispatched: '21.96', quantityReceived: '0', unit: 'KILOGRAM' }
    const nuevo = {
      presentationName: 'caja',
      presentationFactor: '21.96',
      presentationQuantityRequested: '1',
      presentationQuantityDispatched: '1',
      presentationQuantityReceived: null,
      presentationQuantityPending: '1',
      quantityPending: '21.96',
      unitPrice: '600',
      amount: '600.00',
      destinationArea: 'Cocina',
      rawMaterialName: 'Huevo',
      storageLocation: 'A1-P2',
    }
    for (const tool of ['inter_venue_transfer_detail', 'create_inter_venue_transfer', 'receive_inter_venue_transfer']) {
      const insumo = { id: 'r1', name: 'Huevo · caja · Cocina' }
      const transfer = {
        id: 't1',
        version: 7,
        totalAmount: '600.00',
        items: [{ ...revisado, ...nuevo, sourceRawMaterial: { ...insumo, storageLocation: 'A1-P2' } }],
      }
      expect(parsed(redactDirectoryResult(asText({ ok: true, transfer }), tool))).toEqual({
        ok: true,
        transfer: { id: 't1', version: 7, items: [{ ...revisado, sourceRawMaterial: insumo }] },
      })
    }
    const caja = { nombre: 'caja', equivaleAUnidadesBase: 21.96, empaqueVacio: 2.5 }
    for (const tool of ['raw_material_presentations', 'set_raw_material_presentations'])
      expect(parsed(redactDirectoryResult(asText({ presentaciones: [{ ...caja, precioDeSurtido: 600 }] }), tool))).toEqual({
        presentaciones: [caja],
      })
    expect(parsed(redactDirectoryResult(asText({ ok: true, name: 'Huevo', storageLocation: 'A1' }), 'update_raw_material'))).toEqual({
      ok: true,
      name: 'Huevo',
    })
    // hz:bda06625:D1: corregir el costo cambia lo que vale lo que hay; ese dato nace en el MCP libre.
    const correccion = { before: 2500, after: 25, keptOwnPrice: false }
    expect(
      parsed(redactDirectoryResult(asText({ ok: true, costPerUnit: 2.5, stockCostCorrection: correccion }), 'update_raw_material')),
    ).toEqual({
      ok: true,
      costPerUnit: 2.5,
    })
    expect(parsed(redactDirectoryResult(asText({ lotes: [{ lote: 'B1', costoUnitario: 250, valeHoy: 25 }] }), 'stock_batches'))).toEqual({
      lotes: [{ lote: 'B1', costoUnitario: 250 }],
    })
    // Otra herramienta con una llave del mismo nombre no pierde nada.
    expect(parsed(redactDirectoryResult(asText({ amount: 5 }), 'list_payments'))).toEqual({ amount: 5 })
  })

  // hz:cf6cbc51:D5: para cuáles clases sirve un paquete con un solo total nació después de la revisión.
  it('🔴 paquetes certificados: sin `goodFor`; el nombre junto y las cantidades, intactos', () => {
    const deHoy = { product: 'Ashtanga, Hatha y 4 más', remaining: 5, original: 8 }
    const nuevo = { ...deHoy, goodFor: ['Ashtanga', 'Hatha', 'Prenatal', 'Restaurativo', 'Vinyasa', 'Yin'] }
    expect(parsed(redactDirectoryResult(asText({ purchases: [{ pack: '8 CLASES', items: [nuevo] }] }), 'customer_credit_balance'))).toEqual(
      {
        purchases: [{ pack: '8 CLASES', items: [deHoy] }],
      },
    )
    expect(parsed(redactDirectoryResult(asText({ packs: [{ name: '8 CLASES', includes: [nuevo] }] }), 'list_credit_packs'))).toEqual({
      packs: [{ name: '8 CLASES', includes: [deHoy] }],
    })
  })

  // hz:4583764e:D3: a cuántos meses fue un cobro nació después de la revisión.
  it('🔴 pagos certificados: sin `installments`; el resto del cobro, intacto, y otra herramienta la conserva', () => {
    const deHoy = { id: 'pago1', method: 'CREDIT_CARD', total: 450 }
    const pagos = { payments: [{ ...deHoy, installments: 3 }] }
    expect(parsed(redactDirectoryResult(asText(pagos), 'list_payments'))).toEqual({ payments: [deHoy] })
    expect(parsed(redactDirectoryResult(asText(pagos), 'otra'))).toEqual(pagos)
  })

  // hz:de3ca3e4:D1 (v12.3 B11): lo que agregó «Caja que no falla» a cada sesión vive sólo en el MCP libre; el certificado responde lo
  // revisado. El MCP libre no pasa por aquí: lo devuelve todo.
  it('🔴 B11: las gavetas certificadas no publican llegoDespues, sus totales, su cursor, desgloseAlFirmar ni eventoId', () => {
    const sesion = {
      id: 's1',
      status: 'CLOSED',
      startingAmount: 500,
      llegoDespues: [{ eventoId: 'e1', monto: 30 }],
      llegoDespuesSiguiente: 'cursor-2',
      totalLlegoDespues: 30,
      diferenciaConLoQueLlego: -30,
      desgloseAlFirmar: { firmadoEn: 'x', metodos: [] },
    }
    for (const tool of ['get_cash_drawer_status', 'list_cash_drawer_sessions']) {
      expect(parsed(redactDirectoryResult(asText({ venueId: 'v1', sessions: [sesion] }), tool))).toEqual({
        venueId: 'v1',
        sessions: [{ id: 's1', status: 'CLOSED', startingAmount: 500 }],
      })
    }
    expect(parsed(redactDirectoryResult(asText({ sessions: [sesion] }), 'otra_herramienta'))).toEqual({ sessions: [sesion] })
  })
})
