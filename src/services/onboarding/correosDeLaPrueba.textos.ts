/**
 * Los textos de los correos de los 30 días de prueba (hz:7ec64f51:D3), palabra por palabra como los aprobó el founder:
 * docs/audit/2026-12-22-correos-de-square/ del workspace. No se cambian aquí sin su aprobación. Cuándo sale cada uno:
 * `correosDeLaPrueba.service.ts`. Puro: ni lee ni manda nada.
 */
import type { VenueType } from '@prisma/client'
import { escapeHtml } from '@/controllers/public/publicHtml'
import { VIDEO } from '@/utils/videosDeAyuda'
import { categoryOfVenueType } from '@/utils/venueTypeCategory'

export type Correo = '2' | '3A' | '3B' | '3C' | '4' | '4B' | '7B' | '7C' | '8' | '9'

/** Cómo se llama cada documento en el asunto (`corto`) y dónde se saca (`donde`, la lista del correo 2; `**x**` = negritas). */
const DOCUMENTO = {
  ine: { corto: 'tu INE', donde: '**Identificación:** tu INE por los dos lados, en un solo archivo, o tu pasaporte' },
  constancia: {
    corto: 'tu constancia',
    donde: '**Constancia de Situación Fiscal:** descárgala en el portal del SAT con tu RFC y contraseña. Debe tener menos de 3 meses',
  },
  domicilio: { corto: 'tu comprobante de domicilio', donde: '**Comprobante de domicilio:** tu recibo de luz, agua o teléfono' },
  caratula: {
    corto: 'la carátula de tu banco',
    donde: '**Carátula del banco:** la primera hoja de tu estado de cuenta, donde se ven tu nombre y tu CLABE',
  },
  acta: { corto: 'el acta constitutiva', donde: '**Acta constitutiva**' },
  poder: { corto: 'el poder de quien firma', donde: '**Poder de quien firma**' },
} as const
export type Documento = keyof typeof DOCUMENTO

/** Los que le piden: 4, o 6 si es una empresa. */
export const documentosQuePide = (esEmpresa: boolean) =>
  (Object.keys(DOCUMENTO) as Documento[]).filter(d => esEmpresa || (d !== 'acta' && d !== 'poder'))

export interface DatosDelCorreo {
  /** Nombre de pila del dueño; vacío = «Hola:». */
  nombre: string
  negocio: string
  /** `https://…/venues/<slug>`, sin diagonal al final. */
  panel: string
  /** La liga privada para subir sus documentos sin entrar al panel (hz:7ec64f51:D4). */
  subir: string
  giro: VenueType
  /** null = no lo ha dicho: se le explica qué agregar si lo es. */
  esEmpresa: boolean | null
  documentos: Record<Documento, boolean>
  diasDesdeElAlta: number
  /** Sólo los usa el 4B. */
  diasDePrueba: number
  finDeLaPrueba: string
  /** Liga de baja: sólo la usa el 9. */
  baja: string
}

/** Un bloque del cuerpo: un párrafo, o una lista (con números si `pasos`). */
type Bloque = string | { lista: string[]; pasos?: true }
/** Una frase que termina en una liga. */
interface FraseConLiga {
  antes: string
  liga: string
  url: string
}
interface Contenido {
  asunto: string
  vistaPrevia: string
  cuerpo: Bloque[]
  boton?: { texto: string; url: string }
  /** Va después del cuerpo, con su imagen. */
  videos?: Array<{ url: string; titulo: string; duracion: string; imagen: string }>
  /** El texto gris bajo el botón. */
  nota?: string | FraseConLiga
  baja?: FraseConLiga
}

const WHATSAPP = 'https://wa.me/525640070001'
const TOPE_DEL_ASUNTO = 60
/** Los giros donde el cliente llega con cita; en los demás, «cita» es la palabra de otro negocio. */
const CON_CITA: VenueType[] = ['SALON', 'SPA', 'CLINIC', 'VETERINARY']
const unirConY = (cosas: string[]) => (cosas.length < 2 ? cosas.join('') : `${cosas.slice(0, -1).join(', ')} y ${cosas[cosas.length - 1]}`)

function contenido(correo: Correo, d: DatosDelCorreo): Contenido {
  const V = d.negocio
  const { subir } = d
  const pide = documentosQuePide(d.esEmpresa === true)
  // La misma frase de la bienvenida: sin saber si es una empresa, «los 4» no serían todos.
  const siEsEmpresa = (verbo = 'agrega también') =>
    d.esEmpresa === null
      ? [`Si tu negocio es una empresa (S.A., S. de R.L., S.C.…), ${verbo} el acta constitutiva y el poder de quien firma.`]
      : []
  const whatsapp = { texto: 'Escribir por WhatsApp', url: WHATSAPP }
  const comprar = { texto: 'Comprar mi terminal', url: `${d.panel}/devices?action=buy` }

  switch (correo) {
    case '2':
      return {
        asunto: 'Dónde sacar cada documento',
        vistaPrevia: 'La constancia sale en el portal del SAT y la carátula en la app de tu banco.',
        cuerpo: [
          'Esto es lo que necesitas y dónde encontrarlo:',
          { lista: pide.map(x => DOCUMENTO[x].donde) },
          ...siEsEmpresa(),
          'Puedes subirlos en PDF, JPG o PNG, de hasta 10 MB cada uno. Se guardan conforme los subes: empieza con uno y regresa después por los demás.',
        ],
        videos: [VIDEO.documentos],
        boton: { texto: 'Subir mis documentos', url: subir },
        nota: 'Cuando estén todos, toca «Enviar a Revisión» para que los recibamos.',
      }
    case '3A': {
      const faltan = pide.filter(x => !d.documentos[x])
      const listos = pide.length - faltan.length
      const nombrado = `Sólo te ${faltan.length === 1 ? 'falta' : 'faltan'} ${unirConY(faltan.map(x => DOCUMENTO[x].corto))}`
      const soloLaCaratula = faltan.length === 1 && faltan[0] === 'caratula'
      return {
        asunto: nombrado.length <= TOPE_DEL_ASUNTO ? nombrado : `Sólo te faltan ${faltan.length} documentos`,
        vistaPrevia: listos === 1 ? 'Ya tenemos el otro documento.' : `Ya tenemos los otros ${listos} documentos.`,
        cuerpo: [
          `Ya guardamos ${listos} de los ${pide.length} documentos de ${V}. ${faltan.length === 1 ? 'Sólo falta uno' : `Sólo faltan ${faltan.length}`}:`,
          ...(soloLaCaratula
            ? [
                { lista: ['Carátula de tu estado de cuenta, con tu nombre y tu CLABE visibles'] },
                'La encuentras en la app de tu banco, en la primera hoja de tu estado de cuenta. La usamos para saber a qué cuenta depositarte.',
              ]
            : [{ lista: faltan.map(x => DOCUMENTO[x].donde) }]),
          ...siEsEmpresa(),
        ],
        videos: [VIDEO.documentos],
        boton: { texto: 'Subir lo que falta', url: subir },
        nota: 'Después toca «Enviar a Revisión» y nosotros seguimos.',
      }
    }
    case '3B':
      return {
        asunto: 'Ya subiste todo: sólo falta enviarlo',
        vistaPrevia: 'Tus documentos están guardados, pero todavía no nos llegan.',
        cuerpo: [
          `Los documentos de ${V} están completos y guardados. Falta un toque para que podamos revisarlos:`,
          { lista: ['Entra a tus documentos', 'Toca «Enviar a Revisión»'], pasos: true },
          ...siEsEmpresa('antes agrega'),
          'Hasta que lo hagas no nos llegan, y no podemos activar tus cobros con tarjeta.',
        ],
        videos: [VIDEO.documentos],
        boton: { texto: 'Enviar mis documentos', url: subir },
      }
    case '3C': {
      const despues = pide.filter(x => x !== 'ine').map(x => DOCUMENTO[x].corto)
      return {
        asunto: 'Empieza sólo con tu INE',
        vistaPrevia: 'Tómale una foto y súbela. Lo demás puede esperar.',
        cuerpo: [
          `No tienes que juntar los ${pide.length} documentos hoy. Empieza con el que tienes a la mano: tu INE.`,
          `Tómale una foto por los dos lados, súbela en un solo archivo y se queda guardada. Después agregas ${unirConY(despues)}.`,
          `Con los ${pide.length} podemos revisar tu cuenta para que ${V} cobre con tarjeta.`,
          ...siEsEmpresa(),
        ],
        videos: [VIDEO.documentos],
        boton: { texto: 'Subir mi INE', url: subir },
      }
    }
    case '4': {
      const sinEnviar = pide.every(x => d.documentos[x])
      return {
        asunto: '¿Te ayudamos con tus documentos?',
        vistaPrevia: sinEnviar ? 'Ya están guardados: falta enviarlos.' : 'Dinos en cuál te atoraste y lo vemos contigo.',
        cuerpo: [
          sinEnviar
            ? `${V} todavía no puede cobrar con tarjeta: sus documentos están guardados, pero falta que toques «Enviar a Revisión».`
            : `${V} todavía no puede cobrar con tarjeta porque faltan sus documentos.`,
          ...(sinEnviar ? siEsEmpresa('antes agrega') : []),
          'Si te atoraste con alguno, o no sabes si el que tienes sirve, escríbenos. Te contesta una persona del equipo.',
          `Tu cuenta sigue abierta y puedes ${sinEnviar ? 'enviarlos' : 'subirlos'} cuando quieras.`,
        ],
        boton: whatsapp,
        nota: {
          antes:
            'También puedes responder a este correo con tu duda. Por seguridad, no nos mandes tus documentos por WhatsApp ni por correo; ',
          liga: 'súbelos aquí',
          url: subir,
        },
      }
    }
    case '4B':
      return {
        asunto: `${d.diasDePrueba === 1 ? 'Te queda 1 día' : `Te quedan ${d.diasDePrueba} días`} de prueba y no cobras con tarjeta`,
        vistaPrevia: 'Los documentos se revisan en 1 a 2 días hábiles.',
        cuerpo: [
          `${V} lleva ${d.diasDesdeElAlta} días en Avoqado y todavía no puede cobrar con tarjeta. Tu prueba gratis termina el ${d.finDeLaPrueba}.`,
          'Si envías tus documentos hoy, los revisamos en 1 a 2 días hábiles y aprovechas el tiempo que te queda para probarlo con tus clientes.',
          'Éste es el último recordatorio sobre tus documentos. Puedes subirlos cuando quieras.',
        ],
        boton: { texto: 'Activar mis cobros', url: subir },
        nota: '¿Te atoraste con alguno? Responde a este correo y te ayudamos.',
      }
    case '7B':
      return {
        asunto: 'Sólo te falta la terminal para cobrar con tarjeta',
        vistaPrevia: 'Tus documentos ya están aprobados.',
        cuerpo: [
          `Lo más tardado ya está: los documentos de ${V} están aprobados. Para cobrar con tarjeta en tu negocio, de tu parte sólo falta la terminal.`,
          'Cada cobro que hagas con ella aparece en tu panel junto con tus ventas en efectivo, sin que lo captures.',
        ],
        videos: [VIDEO.terminal],
        boton: comprar,
      }
    case '7C':
      return {
        asunto: '¿Te ayudamos a elegir tu terminal?',
        vistaPrevia: 'Cuéntanos cómo cobras y te decimos cuál te conviene.',
        cuerpo: [
          `Vimos que ${V} todavía no tiene terminal. Si la duda es cuál elegir, dinos dos cosas: cuántas personas cobran y si necesitas imprimir el ticket ahí mismo.`,
          'Te contesta una persona del equipo. Éste es el último correo que te mandamos sobre la terminal.',
        ],
        boton: whatsapp,
        nota: 'También puedes responder a este correo.',
      }
    case '8': {
      // «cita» según el giro, como en las notas aprobadas: «cuenta» en un restaurante, «venta» en una tienda.
      const cita = CON_CITA.includes(d.giro) ? 'cita' : categoryOfVenueType(d.giro) === 'FOOD_SERVICE' ? 'cuenta' : 'venta'
      return {
        asunto: 'Tu terminal está lista para su primer cobro',
        vistaPrevia: `Úsala con tu siguiente ${cita}.`,
        cuerpo: [
          `La terminal de ${V} ya puede cobrar con tarjeta. Pruébala con tu siguiente ${cita}:`,
          {
            lista: [
              'Abre Avoqado en la terminal',
              'Escribe el monto o elige lo que vas a cobrar',
              'Pide a tu cliente que acerque o inserte su tarjeta',
            ],
            pasos: true,
          },
          'Si algo no sale como esperabas, escríbenos y lo vemos contigo en ese momento.',
        ],
        videos: [VIDEO.primerCobro],
        boton: whatsapp,
        nota: '¿Tu terminal sólo muestra la app del banco? Sigue la guía: avoqado.io/help/guias/activar-avoqado-en-la-terminal',
      }
    }
    case '9':
      return {
        asunto: 'Pregúntale a tu IA cuánto vendiste hoy',
        vistaPrevia: 'Conecta Claude o ChatGPT con Avoqado. Te enseñamos en un video.',
        cuerpo: [
          `Conecta ${V} con Claude o ChatGPT y pregúntale: «¿Cómo van las ventas de hoy?» o «${CON_CITA.includes(d.giro) ? '¿Qué citas tengo mañana?' : '¿Qué fue lo que más se vendió esta semana?'}». Está incluido en tu prueba.`,
          '¿Cuál usas? Toca su video y te enseña paso a paso:',
        ],
        videos: [VIDEO.claude, VIDEO.chatgpt],
        nota: {
          antes: 'Sólo ve lo que tu usuario puede ver en Avoqado. ¿Prefieres leerlo? ',
          liga: 'Abre la guía',
          url: 'https://avoqado.io/help/dashboard/configuracion/conectar-avoqado-con-claude-o-chatgpt',
        },
        baja: { antes: 'Si no quieres recibir consejos como éste, ', liga: 'date de baja aquí', url: d.baja },
      }
  }
}

const sinNegritas = (s: string) => s.replace(/\*\*/g, '')
/** Escapa TODO y después pone las negritas y las ligas a la ayuda: el `**` y `avoqado.io/help/…` sólo vienen de los textos de arriba. */
const aHtml = (s: string) =>
  escapeHtml(s)
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/avoqado\.io\/help\/[\w/-]+/g, ruta => `<a href="https://${ruta}" style="color:#666;">${ruta}</a>`)

export function armarCorreo(correo: Correo, d: DatosDelCorreo): { subject: string; html: string; text: string } {
  const c = contenido(correo, d)
  const saludo = d.nombre ? `Hola, ${d.nombre}:` : 'Hola:'
  const porQue = `Recibiste este correo porque diste de alta ${d.negocio} en Avoqado.`
  const logo = 'https://avoqado.io/isotipo.svg'

  const enTexto = (f: string | FraseConLiga) => (typeof f === 'string' ? f : `${f.antes}${f.liga}: ${f.url}`)
  const enHtml = (f: string | FraseConLiga) =>
    typeof f === 'string' ? aHtml(f) : `${escapeHtml(f.antes)}<a href="${escapeHtml(f.url)}" style="color:#666;">${f.liga}</a>.`

  const text = [
    saludo,
    ...c.cuerpo.flatMap(b =>
      typeof b === 'string' ? ['', sinNegritas(b)] : b.lista.map((x, i) => `  ${b.pasos ? `${i + 1}.` : '-'} ${sinNegritas(x)}`),
    ),
    ...(c.videos ?? []).map(v => `  - ${v.titulo} (${v.duracion}): ${v.url}`),
    ...(c.boton ? ['', `${c.boton.texto}: ${c.boton.url}`] : []),
    ...(c.nota ? ['', enTexto(c.nota)] : []),
    ...(c.baja ? ['', enTexto(c.baja)] : []),
    '',
    '---',
    'Servicios Tecnologicos Avo S.A. de C.V.',
    porQue,
  ].join('\n')

  const parrafo = (s: string) => `<p style="margin:0 0 16px 0;font-size:15px;color:#000;">${aHtml(s)}</p>`
  const bloque = (b: Bloque) => {
    if (typeof b === 'string') return parrafo(b)
    const etiqueta = b.pasos ? 'ol' : 'ul'
    const renglones = b.lista.map(x => `<li style="margin-bottom:6px;">${aHtml(x)}</li>`).join('')
    return `<${etiqueta} style="margin:0 0 16px 0;padding-left:20px;font-size:15px;color:#000;">${renglones}</${etiqueta}>`
  }
  const video = (v: NonNullable<Contenido['videos']>[number]) => `
    <a href="${v.url}" style="display:block;margin:0 0 24px 0;color:#000;text-decoration:none;font-size:14px;">
      <img src="${v.imagen}" alt="Video: ${v.titulo}" width="360" style="display:block;width:100%;max-width:360px;height:auto;border-radius:8px;margin-bottom:8px;">
      ▶ <strong>${v.titulo}</strong> · ${v.duracion} min
    </a>`
  const gris = (contenidoHtml: string) => `<p style="margin:0 0 16px 0;font-size:14px;color:#666;">${contenidoHtml}</p>`

  const html = `<!DOCTYPE html>
<html lang="es">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(c.asunto)}</title>
</head>
<body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif;line-height:1.6;margin:0;padding:0;background-color:#ffffff;color:#000000;">
  <div style="display:none;max-height:0;overflow:hidden;">${escapeHtml(c.vistaPrevia)}</div>
  <div style="max-width:600px;margin:0 auto;padding:32px 24px;">

    <div style="padding-bottom:32px;">
      <img src="${logo}" alt="Avoqado" width="32" height="32" style="display:inline-block;vertical-align:middle;">
      <span style="font-size:18px;font-weight:700;color:#000;vertical-align:middle;margin-left:8px;">Avoqado</span>
    </div>

    ${parrafo(saludo)}
    ${c.cuerpo.map(bloque).join('\n    ')}
    ${(c.videos ?? []).map(video).join('')}
    ${
      c.boton
        ? `<div style="margin:24px 0 32px 0;">
      <a href="${escapeHtml(c.boton.url)}" style="display:inline-block;background-color:#000000;color:#ffffff;padding:12px 24px;border-radius:6px;text-decoration:none;font-size:14px;font-weight:600;">${c.boton.texto}</a>
    </div>`
        : ''
    }
    ${c.nota ? gris(enHtml(c.nota)) : ''}
    ${c.baja ? gris(enHtml(c.baja)) : ''}

    <hr style="border:none;border-top:1px solid #e5e7eb;margin:32px 0;" />
    <div style="margin-bottom:16px;">
      <img src="${logo}" alt="Avoqado" width="24" height="24" style="display:inline-block;vertical-align:middle;">
      <span style="font-size:14px;font-weight:700;color:#000;vertical-align:middle;margin-left:6px;">Avoqado</span>
    </div>
    <p style="margin:0 0 8px 0;font-size:12px;color:#999;">Servicios Tecnologicos Avo S.A. de C.V.</p>
    <p style="margin:0;font-size:12px;color:#999;">${escapeHtml(porQue)}</p>

  </div>
</body>
</html>`

  return { subject: c.asunto, html, text }
}
