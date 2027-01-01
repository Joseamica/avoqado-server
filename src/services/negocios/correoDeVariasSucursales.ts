/**
 * El correo de la mañana de quien tiene varias sucursales: las ventas de ayer de todas, con las cifras de «Todos mis negocios». Puro: ni
 * lee la base ni manda nada. Se ve de la misma familia que `sendSalesSummaryEmail`, el de una sola sucursal.
 */
import { escapeHtml } from '@/controllers/public/publicHtml'
import { TOPE_DE_SUCURSALES, type Cifras, type PanelDeNegocios, type RenglonDeSucursal } from '@/services/negocios/panelDeNegocios.service'
import { NADA_QUE_REVISAR, type BloqueParaRevisar } from '@/services/negocios/porRevisar/correo'

interface Ligas {
  panel: string
  baja: string
  preferencias: string
}

interface Correo {
  subject: string
  html: string
  text: string
}

interface Renglon {
  nombre: string
  venta: string
  cambio: { texto: string; color: string }
}

/** Las que salen con su nombre, en la tabla y en el aviso. Con cientos, Gmail corta el correo y se lleva el pie, donde está la baja. */
const TOPE = 10

const CONTRA_QUE = 'vs el mismo día de la semana pasada'
const SIN_LEER = 'Sin leer'
const LOGO = 'https://avoqado.io/isotipo.svg'
const LEGAL = 'Servicios Tecnologicos Avo S.A. de C.V.'
const POR_QUE_LLEGA = 'Te llega porque eres el dueño o porque lo prendiste.'

const pesos = (importe: number, currency: string) => new Intl.NumberFormat('es-MX', { style: 'currency', currency }).format(importe)

/** 'AAAA-MM-DD' → 'Miércoles, 30 dic'. Por partes: el acomodo de `toLocaleDateString` cambia con la versión de Node. */
function fechaLarga(dia: string): string {
  // El día ya viene en la zona del negocio: se lee y se escribe en UTC para que no se recorra.
  const partes = new Intl.DateTimeFormat('es-MX', { weekday: 'long', day: 'numeric', month: 'short', timeZone: 'UTC' }).formatToParts(
    new Date(`${dia}T00:00:00Z`),
  )
  const parte = (tipo: string) => partes.find(p => p.type === tipo)!.value
  const semana = parte('weekday')
  return `${semana.charAt(0).toUpperCase()}${semana.slice(1)}, ${parte('day')} ${parte('month')}`
}

/** Como en el correo de una sucursal; contra cero o contra un día en negativo no hay porcentaje que diga algo. */
function cambioDe(actual?: number, antes?: number): Renglon['cambio'] {
  if (actual === undefined || antes === undefined || antes <= 0) return { texto: 'n/a', color: '#666' }
  // Redondeado antes de ver el signo: una baja de 0.04 % no es «-0.0%».
  const porciento = Number((((actual - antes) / antes) * 100).toFixed(1))
  return porciento >= 0 ? { texto: `+${porciento.toFixed(1)}%`, color: '#22c55e' } : { texto: `${porciento.toFixed(1)}%`, color: '#ef4444' }
}

/** Vendió o reembolsó. Lo que quedó «sin cobrar» no es venta. */
const seMovio = (c: Cifras | null) => !!c && (c.grossSales !== 0 || c.refunds !== 0)

/** En centavos enteros: en pesos, 0.1 + 0.2 ya no es 0.3. */
const sumar = (venues: RenglonDeSucursal[], lado: 'current' | 'compare') =>
  venues.reduce((suma, v) => suma + Math.round((v[lado]?.netSales ?? 0) * 100), 0) / 100

/** El renglón de una sucursal, o el de varias juntas. Se leyeron todas o ninguna. */
function renglonDe(nombre: string, venues: RenglonDeSucursal[]): Renglon {
  if (!venues[0].current) return { nombre, venta: SIN_LEER, cambio: cambioDe() }
  const actual = sumar(venues, 'current')
  return {
    nombre,
    venta: venues.some(v => seMovio(v.current)) ? pesos(actual, venues[0].currency) : 'Sin ventas',
    cambio: cambioDe(actual, sumar(venues, 'compare')),
  }
}

function conTope(venues: RenglonDeSucursal[]): Renglon[] {
  const otras = venues.slice(TOPE)
  const renglones = venues.slice(0, TOPE).map(v => renglonDe(v.name, [v]))
  if (otras.length > 0) renglones.push(renglonDe(otras.length === 1 ? 'Otra sucursal' : `Otras ${otras.length} sucursales`, otras))
  return renglones
}

function enumerar(nombres: string[]): string {
  const partes = nombres.length > TOPE ? [...nombres.slice(0, TOPE), `${nombres.length - TOPE} más`] : nombres
  return partes.length === 1 ? partes[0] : `${partes.slice(0, -1).join(', ')} y ${partes[partes.length - 1]}`
}

/** Lo que comparten los dos correos: asunto, encabezado, lo que hay que revisar, botón y pie. */
function armar(
  sucursales: { name: string }[],
  dia: string,
  ligas: Ligas,
  paraRevisar: BloqueParaRevisar,
  cuerpo: { html: string; text: string },
): Correo {
  const fecha = fechaLarga(dia)
  const titulo = `Ventas de ${sucursales.length === 1 ? sucursales[0].name : `tus ${sucursales.length} sucursales`}`
  const subject = `${fecha} - ${titulo}`

  const html = `
<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(subject)}</title>
</head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif; line-height: 1.6; margin: 0; padding: 0; background-color: #ffffff; color: #000000;">
  <div style="max-width: 600px; margin: 0 auto; padding: 32px 24px;">

    <div style="padding-bottom: 32px;">
      <img src="${LOGO}" alt="Avoqado" width="32" height="32" style="display: inline-block; vertical-align: middle;">
      <span style="font-size: 18px; font-weight: 700; color: #000; vertical-align: middle; margin-left: 8px;">Avoqado</span>
    </div>

    <h1 style="margin: 0 0 8px 0; font-size: 32px; font-weight: 400; color: #000; line-height: 1.2; overflow-wrap: anywhere;">${escapeHtml(titulo)}</h1>
    <p style="margin: 0 0 24px 0; font-size: 14px; color: #666;">${fecha}</p>${paraRevisar.html}
${cuerpo.html}
    <div style="margin: 32px 0;">
      <a href="${escapeHtml(ligas.panel)}" style="display: inline-block; background-color: #000000; color: #ffffff; padding: 12px 24px; border-radius: 6px; text-decoration: none; font-size: 14px; font-weight: 600;">Ver mis negocios</a>
    </div>

    <hr style="border: none; border-top: 1px solid #e0e0e0; margin: 40px 0 0 0;">

    <div style="padding-top: 24px;">
      <div style="margin-bottom: 16px;">
        <img src="${LOGO}" alt="Avoqado" width="24" height="24" style="display: inline-block; vertical-align: middle;">
        <span style="font-size: 16px; font-weight: 700; color: #000; vertical-align: middle; margin-left: 8px;">Avoqado</span>
      </div>
      <p style="margin: 0 0 8px 0; font-size: 12px; color: #666;">${LEGAL}</p>
      <p style="margin: 0; font-size: 12px; color: #666;">
        ${POR_QUE_LLEGA}<br>
        <a href="${escapeHtml(ligas.baja)}" style="color: #666; text-decoration: underline;">Ya no quiero este correo</a> ·
        <a href="${escapeHtml(ligas.preferencias)}" style="color: #666; text-decoration: underline;">Preferencias de avisos</a>
      </p>
    </div>

  </div>
</body>
</html>
    `

  const text = `
${titulo}
${fecha}

${paraRevisar.text && `${paraRevisar.text}\n\n`}${cuerpo.text}

Ver mis negocios: ${ligas.panel}

---
${LEGAL}
${POR_QUE_LLEGA}
Ya no quiero este correo: ${ligas.baja}
Preferencias de avisos: ${ligas.preferencias}
    `

  return { subject, html, text }
}

const celda = (texto: string, estilo: string) => `<td style="padding: 16px 0 16px 12px; text-align: right; ${estilo}">${texto}</td>`
const encabezado = (texto: string, estilo: string) =>
  `<th style="padding: 12px 0 12px 12px; font-size: 14px; font-weight: 600; color: #000; text-align: right; ${estilo}">${texto}</th>`

/** El total de una moneda y sus sucursales. */
function seccion({ nombre, venta, cambio }: Renglon, renglones: Renglon[]): { html: string; text: string } {
  const html = `
    <div style="border: 1px solid #e0e0e0; border-radius: 8px; padding: 24px; margin: 24px 0;">
      <div style="font-size: 14px; color: #666; margin-bottom: 8px;">${nombre}</div>
      <div style="font-size: 32px; font-weight: 400; color: #000; line-height: 1.3; margin-bottom: 4px;">${venta}</div>
      <div style="font-size: 14px; color: ${cambio.color};">${cambio.texto} ${CONTRA_QUE}</div>
    </div>

    <h2 style="margin: 32px 0 8px 0; font-size: 24px; font-weight: 400; color: #000;">Por sucursal</h2>
    <table cellpadding="0" cellspacing="0" style="width: 100%; border-collapse: collapse;">
      <tr style="border-bottom: 1px solid #e0e0e0;">
        ${encabezado('Sucursal', 'text-align: left; padding-left: 0;')}
        ${encabezado('Ventas netas', '')}
        ${encabezado('Cambio', '')}
      </tr>${renglones
        .map(
          r => `
      <tr style="border-bottom: 1px solid #f0f0f0;">
        ${celda(escapeHtml(r.nombre), 'text-align: left; padding-left: 0; font-size: 15px; color: #000; overflow-wrap: anywhere;')}
        ${celda(r.venta, 'font-size: 15px; color: #000; white-space: nowrap;')}
        ${celda(r.cambio.texto, `font-size: 14px; color: ${r.cambio.color}; white-space: nowrap;`)}
      </tr>`,
        )
        .join('')}
    </table>
`
  const text = [
    `${nombre}: ${venta}`,
    `${cambio.texto} ${CONTRA_QUE}`,
    '',
    'Por sucursal',
    ...renglones.map(r => `- ${r.nombre}: ${r.venta} (${r.cambio.texto})`),
  ].join('\n')
  return { html, text }
}

/** `null` si ayer nadie vendió ni reembolsó, todo se pudo leer y no hay nada que revisar: no hay nada que contar. */
export function correoDeVariasSucursales(panel: PanelDeNegocios, ligas: Ligas, paraRevisar = NADA_QUE_REVISAR): Correo | null {
  // Una cerrada, suspendida o que nunca ha vendido sale sólo si ayer se movió: sin ella, la tabla no sumaría el total.
  const venues = panel.venues.filter(v => v.state === 'open' || !v.current || seMovio(v.current))
  const sinLeer = venues.filter(v => !v.current)
  if (sinLeer.length === 0 && !venues.some(v => seMovio(v.current)) && !paraRevisar.hayAvisos) return null

  const variasMonedas = new Set(venues.map(v => v.currency)).size > 1
  const secciones = panel.totals.flatMap(({ currency, current, compare }) => {
    const deLaMoneda = venues.filter(v => v.currency === currency)
    if (deLaMoneda.length === 0) return []
    const total = {
      nombre: variasMonedas ? `Ventas netas (${currency})` : 'Ventas netas',
      venta: current ? pesos(current.netSales, currency) : SIN_LEER,
      cambio: cambioDe(current?.netSales, compare?.netSales),
    }
    const leidas = deLaMoneda.filter(v => v.current).sort((a, b) => b.current!.netSales - a.current!.netSales)
    // Las que no se leyeron van aparte y al final: dentro de «Otras», su falta se perdería en una suma.
    return [seccion(total, [...conTope(leidas), ...conTope(deLaMoneda.filter(v => !v.current))])]
  })

  const aviso =
    sinLeer.length > 0
      ? {
          queFallo: `No pudimos leer las ventas de ${enumerar(sinLeer.map(v => v.name))}.`,
          queHacer: 'El total no las incluye: revísalas en tu panel.',
        }
      : null
  const recorte = panel.truncated ? `Este correo suma tus primeras ${TOPE_DE_SUCURSALES} sucursales.` : null

  return armar(venues, panel.period.from, ligas, paraRevisar, {
    html: `${
      aviso
        ? `
    <div style="border: 1px solid #f59e0b; border-radius: 8px; background-color: #fffbeb; padding: 16px; font-size: 14px; color: #000; overflow-wrap: anywhere;">
      <strong>${escapeHtml(aviso.queFallo)}</strong> ${aviso.queHacer}
    </div>`
        : ''
    }${secciones.map(s => s.html).join('')}${recorte ? `<p style="margin: 16px 0 0 0; font-size: 14px; color: #666;">${recorte}</p>` : ''}`,
    text: [...(aviso ? [`${aviso.queFallo} ${aviso.queHacer}`] : []), ...secciones.map(s => s.text), ...(recorte ? [recorte] : [])].join(
      '\n\n',
    ),
  })
}

/** Cuando ni al segundo intento se pudieron leer las ventas. `fecha` es el día reportado, 'AAAA-MM-DD'. */
export function avisoSinLectura(sucursales: { name: string }[], fecha: string, ligas: Ligas, paraRevisar = NADA_QUE_REVISAR): Correo {
  const texto = 'No pudimos leer tus ventas de ayer. Míralas en tu panel.'
  return armar(sucursales, fecha, ligas, paraRevisar, {
    html: `
    <p style="margin: 0; font-size: 16px; color: #000;">${texto}</p>
`,
    text: texto,
  })
}
