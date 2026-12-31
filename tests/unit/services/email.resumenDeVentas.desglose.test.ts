import emailService from '../../../src/services/email.service'

// D21: los renglones del desglose que no son una categoría (importe libre, devoluciones) no tienen «artículos vendidos».
const sendSpy = jest.spyOn(emailService as any, 'sendEmail').mockResolvedValue(true)

const METRICAS = {
  grossSales: 472.99,
  items: 472.99,
  serviceCosts: 0,
  discounts: 0,
  refunds: 0,
  netSales: 472.99,
  deferredSales: 0,
  taxes: 0,
  tips: 0,
  platformFees: 0,
  staffCommissions: 0,
  commissions: 0,
  totalCollected: 472.99,
  netProfit: 472.99,
  transactionCount: 23,
}

it('🔴 un renglón sin artículos imprime «—», no «null»', async () => {
  await emailService.sendSalesSummaryEmail('duena@example.com', {
    venueId: 'venue-full',
    venueName: 'Avoqado Full',
    venueTimezone: 'America/Mexico_City',
    venueCurrency: 'MXN',
    reportDate: new Date('2026-10-27T17:59:59.999Z'),
    businessHoursStart: '',
    businessHoursEnd: '',
    dashboardUrl: 'https://dashboard.avoqado.io/venues/avoqado-full',
    metrics: METRICAS,
    categoryBreakdown: [
      { name: 'Bebidas', itemsSold: 10, netSales: 446 },
      { name: 'Ventas sin producto (importe libre)', itemsSold: null, netSales: 26.99 },
    ],
    orderSources: [],
  })
  const { html } = sendSpy.mock.calls[0][0] as { html: string }
  const renglon = html.slice(html.indexOf('Ventas sin producto (importe libre)'))
  expect(renglon.slice(0, 400)).toMatch(/>—<\/td>/)
  expect(html).not.toContain('>null<')
})

it('🔴 «Pedido promedio» divide entre ventas, no entre cobros, también contra la semana pasada (hz:57ef22f9:D5)', async () => {
  sendSpy.mockClear()
  await emailService.sendSalesSummaryEmail('duena@example.com', {
    venueId: 'venue-full',
    venueName: 'Avoqado Full',
    venueTimezone: 'America/Mexico_City',
    venueCurrency: 'MXN',
    reportDate: new Date('2026-10-27T17:59:59.999Z'),
    businessHoursStart: '',
    businessHoursEnd: '',
    dashboardUrl: 'https://dashboard.avoqado.io/venues/avoqado-full',
    // Una venta de $1,000 en dos cobros; la semana pasada, una de $800 en cuatro.
    metrics: { ...METRICAS, netSales: 1000, transactionCount: 2, orderCount: 1 },
    lastWeekMetrics: { ...METRICAS, netSales: 800, transactionCount: 4, orderCount: 1 },
    categoryBreakdown: [],
    orderSources: [],
  })
  const { html, text } = sendSpy.mock.calls[0][0] as { html: string; text: string }
  expect(text).toMatch(/Pedido promedio: \$1,000\.00/)
  expect(text).toMatch(/Transacciones: 2/)
  const recuadro = html.slice(html.indexOf('Pedido promedio'))
  expect(recuadro.slice(0, 900)).toContain('+25.0%')
})

it('en un teléfono las dos cifras de arriba no se cortan: bloques que caben uno debajo del otro, no celdas (hz:fefe1a4f:D11)', async () => {
  sendSpy.mockClear()
  await emailService.sendSalesSummaryEmail('duena@example.com', {
    venueId: 'venue-full',
    venueName: 'Avoqado Full',
    venueTimezone: 'America/Mexico_City',
    venueCurrency: 'MXN',
    reportDate: new Date('2026-10-27T17:59:59.999Z'),
    businessHoursStart: '',
    businessHoursEnd: '',
    dashboardUrl: 'https://dashboard.avoqado.io/venues/avoqado-full',
    metrics: { ...METRICAS, netSales: 128345.5, orderCount: 1 },
    categoryBreakdown: [],
    orderSources: [],
  })
  const { html } = sendSpy.mock.calls[0][0] as { html: string }
  const recuadro = html.slice(html.indexOf('Key Metrics Box'), html.indexOf('Sales Section'))
  expect(recuadro.match(/\$128,345\.50/g)).toHaveLength(2)
  expect(recuadro).not.toContain('<td')
  // 270 px: lo que queda dentro del recuadro en una pantalla de 320.
  expect(recuadro.match(/display: inline-block; width: 50%; min-width: 270px;/g)).toHaveLength(2)
  // Un espacio entre los dos bloques los separaría también en la computadora.
  expect(recuadro).toContain('</div><div style="display: inline-block')
})
