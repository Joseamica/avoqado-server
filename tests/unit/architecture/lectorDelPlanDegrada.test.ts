/**
 * Planes libres, ola 12 (parada tras Codex b1d r12): el lector del plan (`planQueManda`, `loQueVence`, `finDeCobertura`,
 * `contratosNuevosQueMandan` y los topes de usuarios que se leen con él) es ESTRICTO por omisión: con una lectura incompleta lanza
 * `LECTURA_INCOMPLETA` y quien decide algo no escribe nada. Sólo degrada quien lo pide con `degradar: …`, y eso es para lo que MUESTRA
 * algo o abre una puerta (el acceso no se cae por una lectura).
 *
 * Esta lista es fija y revisada: un `degradar:` nuevo falla aquí hasta que se agrega a propósito, con su razón. Si dudas, es estricto.
 */
import fs from 'fs'
import path from 'path'

const RAIZ = path.resolve(__dirname, '../../../src')

const REVISADOS: Record<string, { veces: number; porque: string }> = {
  // `getVenuePlanInfo`: la puerta de las funciones, las apps (TPV, POS, pantalla del cliente) y el MCP.
  'services/access/basePlan.service.ts': { veces: 1, porque: 'puerta de las funciones, apps y MCP' },
  // El estado del plan (`getPlanState`): estricto salvo que quien llama lo pida. Pasa la opción (2) y devuelve el estado después de
  // cancelar, reactivar o aplicar el descuento de retención, ya hechos (3): sólo se muestra. Los correos del plan clásico
  // (`plan-renewal-reminder.job.ts`) y la aceptación de la demo (`venue.dashboard.service.ts`) deciden con él: no degradan.
  'services/dashboard/planState.service.ts': { veces: 5, porque: 'pasa la opción · estado tras una acción hecha' },
  // «Tu plan» del panel (GET /plan).
  'controllers/dashboard/venue.dashboard.controller.ts': { veces: 1, porque: '«Tu plan»' },
  // El estado del plan en el MCP, en el CRM interno y en el bot de soporte: sólo se muestra.
  'mcp/tools/planAdmin.ts': { veces: 1, porque: 'MCP (lectura)' },
  'services/crm/clients.service.ts': { veces: 1, porque: 'CRM (lectura)' },
  'services/support/data/capabilities/planStatus.ts': { veces: 1, porque: 'bot de soporte (lectura)' },
  // El estado del plan que devuelve el SUPERADMIN después de regalar, quitar la exención o alargar la prueba, ya hechos.
  'services/dashboard/superadmin.service.ts': { veces: 3, porque: 'estado tras una acción hecha' },
  // `getVenueSeatStatus`: el estado del equipo que ven el panel y el MCP; no recorta ni invita.
  'services/dashboard/seatReconciliation.service.ts': { veces: 1, porque: 'estado del equipo (sólo se muestra)' },
  // El botón «Sube a…» de un correo: un extra que, si falla, el correo sale sin él.
  'services/planesLibres/toques.service.ts': { veces: 1, porque: 'sugerencia «Sube a…» de un correo' },
  // Ola r6 (G): el botón del correo del cobro fallido es el de «Tu plan» (sólo se muestra; la ruta de cada botón decide estricta).
  'services/planesLibres/avisosDelPlan.service.ts': { veces: 1, porque: 'botón del correo del cobro fallido (sólo se muestra)' },
  // La fecha del mensaje «tu tarjeta se cobrará el…» DESPUÉS de guardar la tarjeta (ruta y webhook `setup_intent.succeeded`): sólo se
  // muestra. Lo que decide en E (prepararTarjeta, aplicar, quitar, cambiar intervalo, cobrar, pagar ahora, el barrido) es estricto.
  'services/planesLibres/cobroAlVencer/tarjeta.service.ts': { veces: 1, porque: 'mensaje tras guardar la tarjeta (sólo se muestra)' },
  // E9: «Tiene tarjeta guardada: se cobrará el…» (el día en que E12 la cobra) en el detalle de un aviso de pago del SUPERADMIN: sólo
  // se muestra.
  'services/planesLibres/pagoManual/avisosDePago.service.ts': { veces: 1, porque: 'fecha de la tarjeta guardada en Avisos de pago' },
  // E9 (ruling #9, fix round 1): el plan que TERMINA la cobertura, para los botones de «Tu plan» (Guardar o Cambiar tarjeta, Paga 12
  // meses), y el día en que se cobra la tarjeta guardada: sólo se muestra; cada botón lo vuelve a decidir su ruta, estricta
  // (prepararTarjeta, cotizar), y el cobro lo decide `cobrar.service.ts` con su lectura estricta.
  'services/planesLibres/tuPlan.service.ts': { veces: 1, porque: 'plan de los botones y fecha del cobro en «Tu plan» (sólo se muestra)' },
  // P2 (planes libres): el plan nuevo de cada negocio con la marca en Suscripciones del SUPERADMIN y en `subscription_status` del MCP:
  // sólo se muestra; si no se puede leer, la fila sale como lo clásico. La baja a Gratis del MCP decide con el estado ESTRICTO.
  'services/superadmin/subscription.service.ts': { veces: 1, porque: 'Suscripciones del SUPERADMIN y MCP (sólo se muestra)' },
  // Codex b2-s1 r2 #5: «Versiones» pregunta si el cobro v2 sigue rechazado; si no se puede leer, no cuenta como rechazado.
  'services/billing/planOfferVersionsReport.ts': { veces: 1, porque: '«Versiones» del SUPERADMIN (sólo se muestra)' },
}

const archivos = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const p = path.join(dir, e.name)
    return e.isDirectory() ? archivos(p) : e.name.endsWith('.ts') ? [p] : []
  })
const sinComentarios = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')

describe('🔴 el lector del plan sólo degrada donde se revisó', () => {
  it('los `degradar:` de src/ son exactamente los revisados', () => {
    const encontrados: Record<string, number> = {}
    for (const p of archivos(RAIZ)) {
      const veces = [...sinComentarios(fs.readFileSync(p, 'utf8')).matchAll(/\bdegradar\s*:/g)].length
      if (veces) encontrados[path.relative(RAIZ, p).split(path.sep).join('/')] = veces
    }
    expect(encontrados).toEqual(Object.fromEntries(Object.entries(REVISADOS).map(([p, r]) => [p, r.veces])))
  })

  // Ola 13 (re-revisión r12, m1): la cuenta de arriba es literal. Las formas que no cuenta quedan prohibidas: la abreviada
  // (`{ degradar }`), la calculada (`['degradar']`) y la entre comillas (`'degradar':`). Se escribe `degradar: <valor>`, donde la lista la ve.
  it('nadie pide degradar con una forma que la lista no cuenta', () => {
    const evasiva = /[{,]\s*degradar\s*[,}]|\[\s*['"`]degradar['"`]\s*\]|['"`]degradar['"`]\s*:/
    const conEvasiva = archivos(RAIZ)
      .filter(p => evasiva.test(sinComentarios(fs.readFileSync(p, 'utf8'))))
      .map(p => path.relative(RAIZ, p))
    expect(conEvasiva).toEqual([])
    // Que el patrón de verdad las atrapa (y no a las formas permitidas).
    for (const mala of [
      'f({ degradar })',
      'f({ a, degradar, b })',
      "f({ ['degradar']: true })",
      "f({ 'degradar': true })",
      'f({\n  degradar,\n})',
    ])
      expect(evasiva.test(mala)).toBe(true)
    for (const buena of ['f({ degradar: true })', 'type O = { degradar?: boolean }', 'if (o.degradar) return'])
      expect(evasiva.test(buena)).toBe(false)
  })

  it('el lector no tiene otra forma de pedir la lectura a medias (la opción de la ola 11 ya no existe)', () => {
    const lector = sinComentarios(fs.readFileSync(path.join(RAIZ, 'services/planesLibres/planQueManda.ts'), 'utf8'))
    expect(lector).not.toMatch(/exigirCompleta/)
    expect(lector).toMatch(/degradar\?: boolean/)
  })
})
