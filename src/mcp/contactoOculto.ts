import type { Prisma } from '@prisma/client'
import {
  cambiarContactos,
  contactoSePuedeOcultar,
  esContacto,
  NOMBRE_DE_QUIEN_NO_TIENE,
  PERMISO_VER_CONTACTO,
  taparContacto,
} from '@/lib/contactoDelCliente'
import { clientesDelContacto } from '@/services/shared/customerSearch'
import { createGuard } from './guard'
import { personSearchWhere } from './personSearch'
import type { McpScope } from './scope'

/**
 * «Ver teléfono y correo del cliente» en el MCP (hz:e255fb63:D1), en los dos perfiles. La salida se tapa en UN lugar, el registro de
 * herramientas (`configureToolCatalog`), con el mismo recorrido del panel; aquí va también lo que cada herramienta le pregunta al permiso.
 */
type Guard = Pick<ReturnType<typeof createGuard>, 'tienePermiso'>

/** ¿Quien se conectó ve el contacto de los clientes de ESE negocio? Mientras nada se oculta contesta que sí sin preguntar. */
export const veContacto = (guard: Guard, venueId: string): boolean =>
  !contactoSePuedeOcultar() || guard.tienePermiso(PERMISO_VER_CONTACTO, venueId)

/** Para el nombre que va dentro de una frase: si ES un teléfono o un correo, «Cliente». */
export const nombreVisible = <T extends string | null | undefined>(guard: Guard, venueId: string, nombre: T): T | string =>
  nombre && !veContacto(guard, venueId) && esContacto(nombre) ? NOMBRE_DE_QUIEN_NO_TIENE : nombre

/** A quién nombra la persona. Sin el permiso, el contacto sólo encuentra completo: la misma regla que el panel y la caja. */
export async function clientesQueCoinciden(guard: Guard, venueId: string, texto: string): Promise<Prisma.CustomerWhereInput> {
  if (veContacto(guard, venueId)) return personSearchWhere(texto, { contact: true })
  const ids = await clientesDelContacto(venueId, texto)
  return ids ? { id: { in: ids } } : personSearchWhere(texto)
}

/** Reservas, clases y pedidos en línea: hay que poder llamarle a quien reservó o pidió. Las mismas exentas del panel. */
export const HAY_QUE_PODER_LLAMAR = new Set([
  ...['create_reservation', 'reservations', 'reserved_tables', 'reschedule_reservation', 'change_reservation_class', 'cancel_reservation'],
  ...['change_reservation_seat', 'reservation_special_dates', 'set_reservation_special_dates'],
  ...['set_reservation_status', 'undo_check_in', 'undo_no_show', 'reservation_detail', 'update_reservation', 'reservation_settings'],
  ...['my_class_now', 'configure_reservations', 'staff_schedule', 'set_staff_schedule', 'service_staff', 'set_service_staff'],
  ...['list_class_sessions', 'class_session_access', 'class_session_detail', 'class_attendance_report', 'list_waitlist', 'add_to_waitlist'],
  ...['request_reservation_deposit', 'answer_reservation_deposit'],
  ...['online_orders_list', 'online_order_respond', 'online_saved_order_cancel', 'online_ordering_settings', 'online_ordering_menu'],
  ...['online_ordering_configure', 'online_ordering_pause', 'online_order_card_refunds', 'online_order_card_refund'],
  'online_order_card_refund_resolve',
])

/** Buscan a UN cliente y, si coinciden varios, los nombran en `matches` (en otras herramientas `matches` son productos). */
export const NOMBRAN_CLIENTES_EN_MATCHES = new Set([
  ...['set_customer_tags', 'add_customer_note', 'update_customer_contact'],
  ...['customer_credit_balance', 'redeem_credit', 'sell_credit_pack', 'change_credit_pack_expiration'],
  ...['adjust_loyalty_points', 'adjust_stamps', 'redeem_loyalty_on_check'],
])

/** Aquí las herramientas ponen el nombre del cliente a secas, sin objeto. */
const NOMBRES_SUELTOS = new Set([
  ...['customer', 'cliente', 'requestedCustomer', 'recipient', 'buyer', 'otherMatches'],
  ...['tableLabel', 'cuenta'], // la cuenta de barra se llama como el cliente
])

/** Lo de un negocio donde sí ve el contacto: `taparContacto` sólo entra a objetos planos y al escribirlo vuelve a ser lo que era. */
export class Visible {
  constructor(private readonly valor: unknown) {}
  toJSON() {
    return this.valor
  }
}

const esPlano = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v) && !(v instanceof Visible)

/** Cambia cada texto con `f(texto, llave)`; una lista conserva la llave de quien la trae. */
export function conTextos(v: unknown, f: (texto: string, llave: string) => string, llave = ''): unknown {
  if (typeof v === 'string') return f(v, llave)
  if (Array.isArray(v)) return v.map(x => conTextos(x, f, llave))
  return esPlano(v) ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, conTextos(x, f, k)])) : v
}

/** Qué se tapó y con qué: el mismo dato puede ir repetido dentro de una frase. */
function loTapado(antes: unknown, ahora: unknown, visto = new Map<string, string>()): Map<string, string> {
  if (typeof antes === 'string') {
    if (antes !== ahora && (antes.length >= 7 || antes.includes('@')))
      visto.set(antes, ahora === NOMBRE_DE_QUIEN_NO_TIENE ? NOMBRE_DE_QUIEN_NO_TIENE : '(oculto)')
  } else if (Array.isArray(antes) || esPlano(antes)) {
    for (const [k, x] of Object.entries(antes)) loTapado(x, (ahora as Record<string, unknown> | null)?.[k], visto)
  }
  return visto
}

type Resultado = { content?: Array<{ type?: string; text?: string }>; [k: string]: unknown }

/**
 * Lo que rodea al contacto en una frase puede venir pegado: «5512345678 (120 → 150)», «ana@correo.mx. Se anota…». Se prueban sus tramos de hasta
 * seis palabras contra el mapa, del más largo al más corto: no se recorren todos los clientes por cada texto.
 */
const sinRepetir = (repetidos: Map<string, string>, visto: string): string => {
  const exacto = repetidos.get(visto)
  if (exacto !== undefined) return exacto
  const palabras = visto.split(/(\s+)/) // con sus espacios en los lugares impares
  for (let i = 0; i < palabras.length; i += 2) {
    for (let j = Math.min(i + 10, palabras.length - 1); j >= i; j -= 2) {
      const tramo = palabras.slice(i, j + 1).join('')
      const dato = [tramo, tramo.replace(/^[(«]+|[).»-]+$/g, '')].find(t => repetidos.has(t))
      if (dato)
        palabras.splice(
          i,
          j - i + 1,
          tramo.replace(dato, () => repetidos.get(dato)!),
        )
      if (dato) break
    }
  }
  return palabras.join('')
}

/** La respuesta de una herramienta sin contacto de clientes, para quien no lo ve en el negocio de ese dato. Sin nada que tapar, la misma. */
export function sinContactoDeClientes<T extends Resultado>(scope: McpScope, tool: string, args: unknown, r: T): T {
  if (!contactoSePuedeOcultar() || HAY_QUE_PODER_LLAMAR.has(tool) || !r?.content) return r
  const guard = createGuard(scope)
  const venueId = (args as { venueId?: unknown } | undefined)?.venueId
  const lugares = typeof venueId === 'string' && venueId ? [venueId] : scope.allowedVenueIds
  if (lugares.length > 0 && lugares.every(v => veContacto(guard, v))) return r

  // Sin negocio en el pedido, cada renglón que dice el suyo se decide por ése; lo que no lo dice se tapa.
  const porRenglon = (_: string, v: any) => (typeof v?.venueId === 'string' && veContacto(guard, v.venueId) ? new Visible(v) : v)
  const content = r.content.map(item => {
    if (item.type !== 'text' || typeof item.text !== 'string') return item
    let datos: unknown
    try {
      datos = JSON.parse(item.text, lugares.length === 1 ? undefined : porRenglon)
    } catch {
      return item // prosa
    }
    const sinNombres = conTextos(datos, (texto, llave) => {
      if (llave === 'cambios') return texto.replace(/^(Teléfono|Correo): .*$/, '$1: (oculto)') // bitácora de «Editar cliente»
      const nombraAUnCliente = NOMBRES_SUELTOS.has(llave) || (llave === 'matches' && NOMBRAN_CLIENTES_EN_MATCHES.has(tool))
      return nombraAUnCliente && esContacto(texto) ? NOMBRE_DE_QUIEN_NO_TIENE : texto
    })
    const tapado = taparContacto(sinNombres)
    // Una pasada por texto y una consulta al mapa: con 500 clientes, probar cada dato en cada texto tardaba 120 ms.
    const repetidos = loTapado(datos, tapado)
    const limpio = repetidos.size ? conTextos(tapado, texto => cambiarContactos(texto, c => sinRepetir(repetidos, c))) : tapado
    const nuevo = JSON.stringify(limpio, null, 2)
    return nuevo === item.text ? item : { ...item, text: nuevo }
  })
  return { ...r, content }
}
