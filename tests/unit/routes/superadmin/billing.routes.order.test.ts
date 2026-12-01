import router from '@/routes/superadmin/billing.routes'

/** Express toma la PRIMERA ruta que coincide: si `/invoices/:id` va antes, «month-zip» se lee como el id de una factura. */
describe('rutas de facturas de plataforma — orden', () => {
  it('«/invoices/month-zip» va antes de «/invoices/:id»', () => {
    const rutas: string[] = (router as unknown as { stack: Array<{ route?: { path: string } }> }).stack
      .filter(capa => capa.route)
      .map(capa => capa.route!.path)

    expect(rutas).toContain('/invoices/month-zip')
    expect(rutas.indexOf('/invoices/month-zip')).toBeLessThan(rutas.indexOf('/invoices/:id'))
  })
})
