/**
 * Negocios demo (capa 3): un job no trae negocio en el contexto, así que la red de los transportes sólo lo frena si el
 * destinatario es @demo.avoqado.io. Un prospecto puede escribir un correo o teléfono real en el demo, así que todo job que
 * PUEDA llegar a un transporte de mensajes (directo o a través de servicios, hasta 3 saltos de importación) hace una de dos:
 *   · corre cada fila con su negocio en el contexto (`conNegocio`) o excluye LIVE_DEMO, con la marca «candado demo, capa 3»;
 *   · o declara aquí por qué nunca toca un negocio demo.
 * Codex r1 (hallazgo 4) encontró dos colas que una búsqueda de importaciones directas no veía.
 * Plan: Avoqado/docs/audit/2026-10-28-negocios-demo/plan.md, sección B.
 */
import fs from 'fs'
import path from 'path'

const SRC = path.join(__dirname, '../../../src')
const JOBS = path.join(SRC, 'jobs')
const SALIDA = /new Resend\(|\.emails\.send\(|graph\.facebook\.com|\.sendInvoiceByEmail\(/
const SALTOS = 3

/** Jobs que pueden llegar a un mensaje pero nunca a partir de un negocio demo. La razón es obligatoria. */
const NUNCA_TOCAN_UN_DEMO: Record<string, string> = {
  'support-whatsapp.job.ts':
    'cada mensaje corre con conNegocio en support/worker.service; delivery.integration prueba rechazo demo incluso tras esperar el transporte y batch.test comprueba contextos independientes',
  'support-notices.job.ts':
    'avisa al equipo de Avoqado (SUPPORT_HANDOFF_EMAIL_TO), y cada aviso corre con conNegocio(row.venueId) en support/notices.service (la prueba de abajo lo exige)',
  'purchase-order-dispatch.job.ts':
    'el mensajero fija la sucursal antes del envío en autoReorderDispatch.service (cubierto por la prueba de abajo)',
  'giftCardDelivery.job.ts': 'cada entrega corre con conNegocio(e.venueId) en giftCardDelivery.service (la prueba de abajo lo exige)',
  'announcementEmail.job.ts':
    'cada correo de anuncio se manda con conNegocio(d.venueId) en announcementEmail.service y salta DEMO antes de reservar (la prueba de abajo lo exige)',
  'correos-de-la-prueba.job.ts':
    'su consulta deja fuera los demos y cada correo sale con conNegocio(venueId) en correosDeLaPrueba.service (la prueba de abajo lo exige)',
  'altas-a-medio-pago.job.ts': 'altas de la landing a medio pagar; un negocio demo no pasa por el alta',
  'altas-a-medias.job.ts':
    'sólo le escribe al equipo de Avoqado (los destinatarios guardados del alta, o el buzón de prueba) quién se quedó a medias; nunca a personas de un negocio',
  'blumon-webhook-reconciliation.job.ts':
    'cada cobro que registra o devuelve corre con conNegocio(a.venueId) en avisoDelMotor (la prueba de abajo lo exige)',
  'campaign-sender.job.ts': 'sólo manda lo que se publicó (bloqueado en el demo, capa 1) o encoló cumpleaños (sólo negocios ACTIVE)',
  'cash-drawer-reconciler.job.ts':
    'los avisos de caja se entregan con conNegocio(fila.venueId) en avisosDeCaja.entregar (la prueba de abajo lo exige)',
  'cfdiGlobal.job.ts': 'el correo de la factura pasa por cfdiEmail.enviar, que revisa el negocio de la factura (capa 2)',
  'cfdiReconcile.job.ts': 'el correo de la factura pasa por cfdiEmail.enviar, que revisa el negocio de la factura (capa 2)',
  'crm-daily-digest.job.ts':
    'sólo escribe al equipo de ventas de Avoqado (quien tiene crm:ver) sus propios pendientes del CRM; nunca a personas de un negocio',
  'crm-campaign-sender.job.ts':
    'campañas de plataforma de Avoqado: CLIENTES y USUARIOS sólo leen negocios reales (REAL_VENUE_SQL deja fuera LIVE_DEMO y demoExpiresAt); PROSPECTOS sólo a quien marcó la casilla de la landing',
  'crm-gmail-replies.job.ts':
    'no manda nada: busca en «Enviados» y lee respuestas del Gmail de cada vendedor de Avoqado; el uno a uno sólo lo manda un vendedor desde la ficha',
  'meta-conversiones.job.ts':
    'no le escribe a personas: avisa a Meta (Conversions API) los hitos de altas propias, y su consulta deja fuera toda organización con un negocio LIVE_DEMO',
  'crm-sweep.job.ts':
    'sólo avisa al equipo de ventas de Avoqado (quien tiene crm:editar) de un prospecto de la landing; nunca escribe a personas de un negocio',
  'customer-approval-outbox.job.ts': 'cada fila corre con conNegocio en customerApprovalOutbox.service',
  'documentRequests.job.ts': 'avisa al equipo de Avoqado (onboarding@ y daniel@), no a personas del negocio',
  'gcal-horizon-refresh.job.ts': 'Google Calendar; conectarlo está bloqueado en el demo (capa 1)',
  'kiosk-outreach.job.ts': 'cada fila corre con conNegocio en kioskOutreach.service',
  'negocios-demo-reinicio.job.ts': 'siembra cada negocio con conNegocio (negociosDemo.service): lo que mande ya es de un demo',
  'marketing-campaign.job.ts': 'campañas de Avoqado; cada envío revisa el negocio de su fila y el dominio demo (capa 2)',
  'nightly-sales-summary.job.ts':
    'sus sucursales salen de destinatariosDelResumen, que sólo deja ACTIVE y TRIAL (resumenDiario.integration prueba que un LIVE_DEMO no sale)',
  'online-order-acceptance-expiry.job.ts': 'pedidos en línea; LIVE_DEMO no recibe pedidos (resolveOperationalVenueBySlug)',
  'plan-access-reconciliation.job.ts': 'planes de Stripe; el demo no puede contratar (capa 1)',
  'plan-offer-rename.job.ts':
    'no manda nada ni lee negocios: renombra los dos productos de Stripe de los planes de Avoqado (llega a stripe.service, que importa el correo)',
  'conciliar-prepagos.job.ts':
    'no manda nada: lee las facturas pagadas de Stripe y abre casos en la bandeja de casos de dinero de Avoqado (llega a stripe.service, que importa el correo)',
  'planes-libres-vigilante.job.ts':
    'el barrido sólo deja su PASO_A_GRATIS PENDIENTE; los avisos salen por mandarAviso con conNegocio(venueId) (la prueba de abajo lo exige); el vigilante no manda nada',
  'plan-renewal-reminder.job.ts': 'planes de Stripe; el demo no puede contratar (capa 1)',
  'plan-winback.job.ts': 'planes de Stripe; el demo no puede contratar (capa 1)',
  'platform-charge-digest.job.ts':
    'sólo le escribe a jose@avoqado.io (el founder) lo que los clientes le deben a Avoqado por «Por cobrar»; nunca a personas de un negocio',
  'reservation-deposit-reconciliation.job.ts': 'depósitos con Stripe Connect; el demo no tiene cuenta de cobro (capa 1)',
  'shopify-worker.job.ts': 'Shopify; conectarlo está bloqueado en el demo (capa 1 y shopify.connect.service)',
  'stripe-webhook-reconciliation.job.ts':
    'eventos de Stripe de suscripciones; el demo no puede contratar (capa 1). El correo del cobro al vencer (Planes libres E5) sale por mandarAviso, con conNegocio(venueId)',
  'subscription-cancellation.job.ts': 'planes de Stripe; el demo no puede contratar (capa 1)',
  'cobro-de-suspendidas.job.ts': 'pausa el cobro en Stripe de sucursales suspendidas; el demo no puede contratar (capa 1)',
  'terminal-payment-watchdog.job.ts': 'cobros en terminal; el demo no tiene terminales (la TPV queda fuera)',
  'tpv-order-expiry.job.ts': 'compras de terminales; el demo no puede comprar (capa 1)',
  'venue-commission-settlement.job.ts': 'reporte interno a Avoqado de comisiones de agregador; los demos no tienen agregador',
  'weekly-new-customers-report.job.ts': 'reporte interno a Avoqado sólo de negocios ACTIVE',
}

const cache = new Map<string, string[]>()
function importaciones(archivo: string): string[] {
  const hit = cache.get(archivo)
  if (hit) return hit
  const codigo = fs.readFileSync(archivo, 'utf8')
  const out: string[] = []
  for (const m of codigo.matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]|require\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    const spec = m[1] ?? m[2]
    const base = spec.startsWith('@/')
      ? path.join(SRC, spec.slice(2))
      : spec.startsWith('.')
        ? path.resolve(path.dirname(archivo), spec)
        : null
    if (!base) continue
    const real = [`${base}.ts`, path.join(base, 'index.ts')].find(c => fs.existsSync(c))
    if (real) out.push(real)
  }
  cache.set(archivo, out)
  return out
}

function llegaAUnMensaje(job: string): boolean {
  const vistos = new Set([job])
  let frontera = [job]
  for (let i = 0; i < SALTOS; i++) {
    frontera = frontera.flatMap(importaciones).filter(f => !vistos.has(f) && vistos.add(f))
  }
  return [...vistos].some(f => SALIDA.test(fs.readFileSync(f, 'utf8')))
}

const sinComentarios = (codigo: string) => codigo.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')

const jobsConMensajes = fs
  .readdirSync(JOBS)
  .filter(f => f.endsWith('.ts'))
  .filter(f => llegaAUnMensaje(path.join(JOBS, f)))

describe('candado demo: jobs que pueden mandar mensajes', () => {
  it('encuentra los jobs que llegan a un mensaje (si esto baja mucho, la búsqueda se rompió)', () => {
    expect(jobsConMensajes.length).toBeGreaterThanOrEqual(25)
  })

  it.each(jobsConMensajes.map(f => [f]))('%s lleva el candado o declara por qué nunca toca un demo', f => {
    if (f in NUNCA_TOCAN_UN_DEMO) return
    // Sobre el CÓDIGO, sin comentarios: un comentario que quedó tras quitar `conNegocio` ya no cuenta (Codex r2, 9).
    const codigo = sinComentarios(fs.readFileSync(path.join(JOBS, f), 'utf8'))
    const porFila = /conNegocio\(/.test(codigo)
    const excluye = /not:\s*(?:VenueStatus\.LIVE_DEMO|'LIVE_DEMO')/.test(codigo)
    const soloActivos = /status:\s*\{\s*in:\s*\[VenueStatus\.ACTIVE/.test(codigo) && !/LIVE_DEMO/.test(codigo)
    expect(porFila || excluye || soloActivos).toBe(true)
  })

  it('la lista de excepciones sólo tiene jobs que existen y que de verdad llegan a un mensaje', () => {
    for (const f of Object.keys(NUNCA_TOCAN_UN_DEMO)) expect(jobsConMensajes).toContain(f)
  })
})

it('el correo de compras usa el negocio del despacho incluso si lo despierta el job', () => {
  const servicio = sinComentarios(fs.readFileSync(path.join(JOBS, '../services/dashboard/autoReorderDispatch.service.ts'), 'utf8'))
  expect(servicio).toMatch(/conNegocio\(venueId, \(\) =>\s*emailService\.sendEmailWithResult/)
})

it('las tarjetas de regalo se entregan con el negocio de cada tarjeta en el contexto (la venta está permitida en el demo)', () => {
  const servicio = sinComentarios(fs.readFileSync(path.join(JOBS, '../services/giftCards/giftCardDelivery.service.ts'), 'utf8'))
  expect(servicio).toMatch(/conNegocio\(e\.venueId, \(\) => entregarUna\(/)
})

it('los correos de anuncios se mandan con el negocio de cada fila en el contexto', () => {
  const servicio = sinComentarios(fs.readFileSync(path.join(JOBS, '../services/announcements/announcementEmail.service.ts'), 'utf8'))
  expect(servicio).toMatch(/conNegocio\(d\.venueId, \(\) =>\s*emailService\.sendEmailWithResult\(/)
})

it('los avisos de soporte salen con el negocio de origen de cada aviso en el contexto', () => {
  const servicio = sinComentarios(fs.readFileSync(path.join(JOBS, '../services/support/notices.service.ts'), 'utf8'))
  expect(servicio).toMatch(/conNegocio\(row\.venueId \?\? null, \(\) => sendOne\(row,/)
})

it('los correos de los 30 días de prueba se mandan con el negocio de cada uno en el contexto', () => {
  const servicio = sinComentarios(fs.readFileSync(path.join(JOBS, '../services/onboarding/correosDeLaPrueba.service.ts'), 'utf8'))
  expect(servicio).toMatch(/conNegocio\(venueId, \(\) =>\s*emailService\.sendEmailWithResult\(/)
})

it('los avisos del plan (planes libres) se mandan con el negocio de cada aviso en el contexto', () => {
  const servicio = sinComentarios(fs.readFileSync(path.join(JOBS, '../services/planesLibres/avisosDelPlan.service.ts'), 'utf8'))
  expect(servicio).toMatch(/conNegocio\(venueId, \(\) =>\s*emailService\.sendAvisoDelPlanEmail\(/)
})

it('los avisos de caja (conciliador de caja) se entregan con el negocio de cada aviso en el contexto', () => {
  const servicio = sinComentarios(fs.readFileSync(path.join(JOBS, '../services/shared/avisosDeCaja.ts'), 'utf8'))
  expect(servicio).toMatch(/conNegocio\(fila\.venueId, \(\) => entregarNotificacion\(/)
})

it('los cobros del motor que registra o devuelve el aviso de Blumon corren con su negocio en el contexto', () => {
  const servicio = sinComentarios(fs.readFileSync(path.join(JOBS, '../services/tpv/avisoDelMotor.ts'), 'utf8'))
  expect(servicio).toMatch(/conNegocio\(a\.venueId, \(\) => registrarAprobado\(a\)\)/)
  expect(servicio).toMatch(/conNegocio\(a\.venueId, \(\) => deshacerReversado\(a\)\)/)
})
