/**
 * Planes libres B4 (P5 T4): el correo semanal de altas dice el plan y «Cómo va» de CADA sucursal con un plan nuevo, de su `FotoDelPlan`.
 * Sin contratos nuevos el correo es el de siempre, letra por letra. La semana de cada negocio se prueba en
 * `tests/unit/services/dia-del-negocio-en-reportes.test.ts`.
 */
import { prismaMock } from '@tests/__helpers__/setup'
import { env } from '@/config/env'
import { weeklyNewCustomersReportJob } from '@/jobs/weekly-new-customers-report.job'
import emailService from '@/services/email.service'
import { FOTO_ILEGIBLE, type Foto } from '@/services/planesLibres/fotoDelPlan'

const AT = new Date('2026-11-16T14:07:00Z') // lunes 16, 08:07 de CDMX: la semana cerrada es la del 9 al 15
const MINUTO = 60_000
const NADA: Foto = { ...FOTO_ILEGIBLE, legible: true }

const clasico = (id: string, planTier: string | null = 'PRO') => ({
  id,
  name: `Negocio ${id}`,
  phone: null,
  email: null,
  planTier,
  onboardingCompletedAt: new Date('2026-11-12T18:00:00Z'),
  timezone: 'America/Mexico_City',
  conContratosNuevos: false,
  fotoDelPlan: null,
})
const nuevo = (id: string, foto: Partial<Foto> | null, o: { planTier?: string | null; hace?: number } = {}) => ({
  ...clasico(id, o.planTier ?? 'GRATIS'),
  conContratosNuevos: true,
  fotoDelPlan: foto && { ...NADA, ...foto, leidaEn: new Date(AT.getTime() - (o.hace ?? MINUTO)) },
})
const usa = (nombre: string, condicion: Foto['condicion']) => ({ nivel: 'OTRO' as const, planId: nombre, nombre, condicion })

/** Corre el correo de esa semana con estas sucursales y regresa lo que se mandó. */
async function correoCon(filas: unknown[]) {
  prismaMock.venue.findMany.mockResolvedValue(filas)
  const enviar = jest.spyOn(emailService, 'sendEmail').mockResolvedValue(true)
  const antes = env.WEEKLY_NEW_CUSTOMERS_REPORT_EMAIL
  env.WEEKLY_NEW_CUSTOMERS_REPORT_EMAIL = 'ventas@example.com'
  try {
    const { customers } = await weeklyNewCustomersReportJob.runNow({ at: AT })
    const { subject, html = '' } = enviar.mock.calls[0][0]
    /** Las celdas de cada renglón, sin etiquetas. */
    const renglones = [...html.split('<tbody>')[1].matchAll(/<tr>([\s\S]*?)<\/tr>/g)].map(([, tr]) =>
      [...tr.matchAll(/<td[^>]*>([\s\S]*?)<\/td>/g)].map(([, td]) => td),
    )
    return { customers, subject, html, renglones }
  } finally {
    env.WEEKLY_NEW_CUSTOMERS_REPORT_EMAIL = antes
    enviar.mockRestore()
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  jest.useFakeTimers({ now: AT, doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'clearTimeout', 'queueMicrotask'] })
})
afterEach(() => jest.useRealTimers())

describe('correo semanal de altas con planes nuevos', () => {
  it('busca las de nivel de paga, como hoy, y las que tienen la marca de contratos nuevos; sin tope', async () => {
    await correoCon([])
    const consulta = prismaMock.venue.findMany.mock.calls[0][0]
    expect(consulta.where.OR).toEqual([{ planTier: { in: ['PRO', 'PREMIUM', 'ENTERPRISE'] } }, { conContratosNuevos: true }])
    expect(consulta.where.status).toBe('ACTIVE')
    expect(consulta.where).not.toHaveProperty('planTier')
    expect(consulta).not.toHaveProperty('take')
  })

  it.each([
    ['PAGADO', 'Pagado'],
    ['POR_RENOVAR', 'En sus 3 días'],
    ['PRUEBA_CON_TARJETA', 'En prueba, con tarjeta'],
    ['PRUEBA_SIN_TARJETA', 'En prueba, sin tarjeta'],
    ['CORTESIA', 'Cortesía'],
    ['PRORROGA', 'Prórroga'],
  ] as const)('%s: el nombre del plan que ve la dueña y «%s»', async (condicion, comoVa) => {
    const { renglones, customers } = await correoCon([nuevo('a', usa('Básico <nuevo>', condicion))])
    expect(renglones[0].slice(3, 5)).toEqual(['Básico &lt;nuevo&gt;', comoVa])
    expect(customers[0]).toMatchObject({ venueId: 'a', planTier: 'GRATIS', plan: 'Básico <nuevo>', comoVa })
  })

  it('sin plan nuevo mandando mira primero el clásico: quien volvió a su Pro sale «Pro»', async () => {
    const { renglones } = await correoCon([
      nuevo('volvio', {}, { planTier: 'PRO' }),
      // Aunque se le cobre otra cosa: lo que usa es su Pro.
      nuevo('volvio-y-cobra', { cobroTipo: 'SUSCRIPCION', cobroNombre: 'Básico', cobroNivel: 'OTRO' }, { planTier: 'PREMIUM' }),
    ])
    expect(renglones.map(r => r.slice(3, 5))).toEqual([
      ['Pro', '—'],
      ['Premium', '—'],
    ])
  })

  // «Sin plan» y no «ya no tiene»: la marca se pone aunque su primera factura nunca se pague, y la foto no distingue los dos casos.
  it.each([['GRATIS'], [null]])('sin ningún plan (%s): «Sin plan», y si aun así se le cobra, lo dice', async planTier => {
    const { renglones } = await correoCon([
      { ...nuevo('nada', {}), planTier },
      { ...nuevo('cobra', { cobroTipo: 'SUSCRIPCION', cobroNombre: 'Básico', cobroNivel: 'OTRO' }), planTier },
    ])
    expect(renglones.map(r => r.slice(3, 5))).toEqual([
      ['—', 'Sin plan'],
      ['—', 'Sin plan · se le sigue cobrando Básico'],
    ])
  })

  it('sin una foto legible de hace menos de 15 minutos: «Plan por confirmar», aunque su nivel de antes sea de paga', async () => {
    const vieja = { hace: 15 * MINUTO, planTier: 'PRO' }
    const { renglones } = await correoCon([
      nuevo('sin-foto', null),
      nuevo('ilegible', FOTO_ILEGIBLE, { planTier: 'PRO' }),
      nuevo('quince-exactos', usa('Básico', 'PAGADO'), vieja),
      nuevo('catorce', usa('Básico', 'PAGADO'), { hace: 15 * MINUTO - 1 }),
    ])
    expect(renglones.map(r => r.slice(3, 5))).toEqual([
      ['—', 'Plan por confirmar'],
      ['—', 'Plan por confirmar'],
      ['—', 'Plan por confirmar'],
      ['Básico', 'Pagado'],
    ])
  })

  it('el resumen cuenta pagados, en prueba y con plan de antes, y los demás como «más»: las partes suman el total', async () => {
    const { html, subject } = await correoCon([
      nuevo('p1', usa('Básico', 'PAGADO')),
      nuevo('p2', usa('Pro', 'PAGADO')),
      nuevo('t1', usa('Pro', 'PRUEBA_CON_TARJETA')),
      nuevo('t2', usa('Pro', 'PRUEBA_SIN_TARJETA')),
      nuevo('t3', usa('Pro', 'PRUEBA_SIN_TARJETA')),
      nuevo('c', usa('Pro', 'CORTESIA')),
      clasico('clasico'),
    ])
    expect(html).toContain('· 7 clientes · 2 pagados · 3 en prueba · 1 con plan de antes · 1 más</p>')
    expect(html).toContain('>Clientes nuevos con plan</h2>')
    expect(subject).toContain('7 clientes nuevos esta semana')
  })

  it('«con plan de antes» es quien no dice cómo va: sin la marca, o con ella y mandando su plan clásico; «más», todos los demás', async () => {
    const { html } = await correoCon([
      clasico('clasico'),
      nuevo('volvio', {}, { planTier: 'PRO' }),
      nuevo('por-confirmar', null),
      nuevo('nada', {}),
      nuevo('cortesia', usa('Pro', 'CORTESIA')),
      nuevo('prorroga', usa('Pro', 'PRORROGA')),
      nuevo('tres-dias', usa('Pro', 'POR_RENOVAR')),
    ])
    expect(html).toContain('· 7 clientes · 2 con plan de antes · 5 más</p>')
  })

  it('un solo pagado va en singular y lo que no hay no se dice', async () => {
    const { html } = await correoCon([nuevo('p1', usa('Básico', 'PAGADO'))])
    expect(html).toContain('· 1 cliente · 1 pagado</p>')
  })

  it('una sucursal clásica en un correo con planes nuevos conserva su plan y no afirma cómo va', async () => {
    const { renglones, html } = await correoCon([clasico('clasico', 'PREMIUM'), nuevo('n', usa('Básico', 'PAGADO'))])
    expect(html).toContain('>Cómo va</th>')
    expect(renglones[0]).toHaveLength(6)
    expect(renglones[0].slice(3, 5)).toEqual(['Premium', '—'])
  })
})

describe('sin contratos nuevos, el correo de siempre', () => {
  const CELDA = 'style="padding:8px 12px;border-bottom:1px solid #eee;"'

  it('letra por letra: ni encabezado, ni columna, ni resumen nuevos', async () => {
    const { html, customers } = await correoCon([clasico('a'), clasico('b', 'ENTERPRISE')])
    expect(html).toBe(`
    <div style="font-family:-apple-system,Segoe UI,Roboto,sans-serif;max-width:640px;margin:0 auto;">
      <h2 style="margin-bottom:4px;">Clientes nuevos activados y pagados</h2>
      <p style="color:#666;margin-top:0;">9 Nov 2026 – 15 Nov 2026 · 2 clientes</p>
      <table style="width:100%;border-collapse:collapse;font-size:14px;">
        <thead>
          <tr style="background:#f5f5f5;text-align:left;">
            <th style="padding:8px 12px;">Negocio</th>
            <th style="padding:8px 12px;">Teléfono</th>
            <th style="padding:8px 12px;">Email</th>
            <th style="padding:8px 12px;">Plan</th>
            <th style="padding:8px 12px;">Activado</th>
          </tr>
        </thead>
        <tbody>
      <tr>
        <td ${CELDA}>Negocio a</td>
        <td ${CELDA}>—</td>
        <td ${CELDA}>—</td>
        <td ${CELDA}>Pro</td>
        <td ${CELDA}>12 Nov, 12:00 PM</td>
      </tr>
      <tr>
        <td ${CELDA}>Negocio b</td>
        <td ${CELDA}>—</td>
        <td ${CELDA}>—</td>
        <td ${CELDA}>Enterprise</td>
        <td ${CELDA}>12 Nov, 12:00 PM</td>
      </tr></tbody>
      </table>
      <p style="color:#999;font-size:12px;margin-top:24px;">Reporte automático semanal — Avoqado.</p>
    </div>`)
    // La vista previa del superadmin regresa estas filas tal cual: ni una llave más.
    expect(Object.keys(customers[0])).toEqual(['venueId', 'name', 'phone', 'email', 'planTier', 'onboardingCompletedAt', 'timezone'])
  })

  it('una semana sin altas dice lo mismo que hoy', async () => {
    const { html } = await correoCon([])
    expect(html).toContain('>Clientes nuevos activados y pagados</h2>')
    expect(html).toContain('· 0 clientes</p>')
    expect(html).toContain(
      '<td colspan="5" style="padding:16px;color:#666;text-align:center;">Ningún cliente nuevo activado y pagado esta semana.</td>',
    )
  })
})
