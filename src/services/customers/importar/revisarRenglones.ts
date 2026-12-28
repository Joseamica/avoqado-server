import { Prisma } from '@prisma/client'
import { BadRequestError } from '@/errors/AppError'
import { OTRAS_CLASES, otrasClases } from '@/services/credits/coberturaDelSaldo'
import { palabrasDelPaquete, tiposDe, type Tipo } from '@/services/credits/palabrasDelPaquete'
import { seVendeEnLinea } from '@/services/credits/paqueteVendible'
import { vencimientoDesde } from '@/services/credits/vigenciaDesdePrimeraClase'
import { operationHash } from '@/utils/operationHash'
import { canonicalPhoneE164, phoneLast10, phonesMatch } from '@/utils/phone'
import { addCivilDays, firstInstantOfDay, venueDayKey } from '@/utils/venueDateKeys'
import { esImportada, PREFIJO_IMPORTADA } from './marcaDeImportada'

/**
 * hz:c222f6db:D1 (founder, 22-dic) · Importar clientas con su paquete vigente desde un Excel. Aquí se DECIDE qué pasa con cada renglón, sin escribir
 * nada. La vista previa lo corre con el archivo completo y el guardado lo vuelve a correr con los renglones de cada persona, dentro de su
 * transacción: nadie guarda algo que no se decidió aquí. Lo dudoso nunca entra solo: sale como aviso y espera la palomita de quien importa.
 *
 * 🔴 Una compra se reconoce por lo que DICE el Excel (`llaveDe`), no por la ficha ni por el paquete de la base, y eso se mira primero: así repetir
 * el archivo no duplica nada aunque la ficha se haya juntado o eliminado, el paquete tenga otro nombre o la compra se haya devuelto.
 */
export type RenglonPedido = {
  fila: number
  nombre: string
  apellidos?: string
  telefono: string
  correo?: string
  paquete?: string
  fechaDeCompra?: string
  quedan?: string
  vence?: string
  nota?: string
}

export type Aviso = 'MISMO_NOMBRE' | 'OTROS_DATOS' | 'YA_TIENE_PAQUETE' | 'NOTA' | 'SIN_ESTRENAR' | 'NO_SE_PUEDE_USAR'

export type RenglonRevisado = {
  fila: number
  /** Teléfono E.164. Los renglones de una persona se guardan juntos. */
  persona: string
  nombre: string
  estado: 'LISTA' | 'POR_REVISAR' | 'ERROR' | 'YA_ESTABA'
  clienta: 'NUEVA' | 'EXISTE' | null
  paquete: {
    nombre: string
    compradoEl: string
    venceEl: string | null
    desdeLaPrimera: boolean
    quedan: number | null
    de: number | null
    ilimitado: boolean
    /** hz:05efe1a4:D2: los tipos de lo que trae, para decir «clases» o «créditos» y «primera clase» o «primera cita». */
    productTypes?: Tipo[]
  } | null
  /** Entra la clienta y el paquete no. */
  sinPaquete?: 'VENCIDO' | 'SIN_CLASES'
  avisos: { codigo: Aviso; texto: string }[]
  error?: string
  huella: string
}

const PAQUETE_SELECT = {
  id: true,
  venueId: true,
  name: true,
  price: true,
  active: true,
  validityDays: true,
  validityStartsOnFirstClass: true,
  maxPerCustomer: true,
  items: {
    select: {
      id: true,
      productId: true,
      quantity: true,
      unlimited: true,
      product: { select: { name: true, type: true, allowCreditRedemption: true, active: true, deletedAt: true } },
      ...OTRAS_CLASES,
    },
  },
} satisfies Prisma.CreditPackSelect

type Paquete = Prisma.CreditPackGetPayload<{ select: typeof PAQUETE_SELECT }>
type Ficha = { id: string; firstName: string | null; lastName: string | null; phone: string | null; email: string | null }
type Compra = {
  id: string
  creditPackId: string
  customerId: string
  expiresAt: Date | null
  paquete: string
  vigente: boolean
  importada: boolean
}

/** Lo que había en la base al decidir. */
export type Estado = {
  timezone: string
  ahora: Date
  fichas: Ficha[]
  paquetes: Paquete[]
  /** Si la sucursal puede registrar ventas (`Venue.salesEnabled`). */
  vende: boolean
  /** Las vigentes, y las importadas aunque ya no lo estén. */
  compras: Compra[]
  llavesUsadas: Set<string>
}

export type CompraTraida = { purchasedAt: Date; expiresAt: Date | null; daysFromFirstClass: number | null; remaining: number | null }

export type Decision = RenglonRevisado & {
  customerId: string | null
  pack: Paquete | null
  llave: string | null
  compra: CompraTraida | null
  correo: string | null
  nota: string | null
}

const MAX_POR_PERSONA = 20
const MAX_TEXTO = 120
const TOPE_ANIOS = 5
const TOPE_DE_COMPRAS = 10_000
const MEDIO_DIA_MS = 12 * 60 * 60 * 1000

/** 🔴 Igual que `normalEnSql`: si una cambia, la otra también. */
const normal = (texto: string) =>
  texto
    .toLowerCase()
    .replace(/[áéíóúüñ]/g, l => 'aeiouun'['áéíóúüñ'.indexOf(l)])
    .replace(/\s+/g, ' ')
    .trim()
const normalEnSql = (columna: Prisma.Sql) =>
  Prisma.sql`btrim(regexp_replace(translate(lower(${columna}), 'áéíóúüñ', 'aeiouun'), '\\s+', ' ', 'g'))`

const nombreDe = (f: { firstName: string | null; lastName: string | null }) =>
  [f.firstName, f.lastName].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim()
const fechaCorta = (dia: string) => dia.split('-').reverse().join('/')

/** Mismo primer nombre y, si los dos traen algo más, comparten al menos una palabra. */
function sePuedenParecer(a: string, b: string): boolean {
  const [primeroA, ...restoA] = a.split(' ')
  const [primeroB, ...restoB] = b.split(' ')
  return primeroA === primeroB && (restoA.length === 0 || restoB.length === 0 || restoA.some(p => restoB.includes(p)))
}

/** `AAAA-MM-DD`, o como se escribe en México: día/mes/año. Nunca mes/día. `null` si no es una fecha que exista. */
function leerDia(texto: string): string | null {
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(texto)
  const mexicana = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4}|\d{2})$/.exec(texto)
  const partes = iso ? [iso[1], iso[2], iso[3]] : mexicana ? [mexicana[3], mexicana[2], mexicana[1]] : null
  if (!partes) return null
  const [anio, mes, dia] = partes
  const llave = `${anio.length === 2 ? `20${anio}` : anio}-${mes.padStart(2, '0')}-${dia.padStart(2, '0')}`
  return addCivilDays(llave, 0) === llave ? llave : null
}

const correAnios = (dia: string, anios: number) => `${Number(dia.slice(0, 4)) + anios}${dia.slice(4)}`

/** Un renglón ya limpio: lo que se compara, sin cómo se escribió. */
type Limpio = {
  r: RenglonPedido
  persona: string
  nombre: string
  igual: string
  correo: string | null
  paquete: string | null
  dia: string | null
  vence: string | null
  quedan: string
  nota: string | null
  llave: string | null
}

const texto = (t?: string) => t?.trim() ?? ''

function limpiar(r: RenglonPedido): Limpio {
  const persona = canonicalPhoneE164(texto(r.telefono)) ?? ''
  const nombre = nombreDe({ firstName: texto(r.nombre), lastName: texto(r.apellidos) })
  const paquete = texto(r.paquete) || null
  const dia = leerDia(texto(r.fechaDeCompra))
  const vence = leerDia(texto(r.vence))
  const quedan = texto(r.quedan).replace(/^0+(?=\d)/, '')
  return {
    r,
    persona,
    nombre,
    igual: normal(nombre),
    correo: texto(r.correo).toLowerCase() || null,
    paquete,
    dia,
    vence,
    quedan,
    nota: texto(r.nota) || null,
    // Con el nombre: si no, el paquete de otra persona con el mismo teléfono saldría «ya estaba» (Opus r2 #1). Un «Vence el» ilegible también cuenta:
    // si no, corregirlo mal saldría «ya estaba» en vez de su error.
    llave:
      persona && paquete && dia
        ? `${PREFIJO_IMPORTADA}${operationHash([persona, normal(nombre), normal(paquete), dia, quedan, vence ?? (texto(r.vence) || null)]).slice(0, 40)}`
        : null,
  }
}

/** Un problema que la dueña corrige en su Excel. Detiene la revisión de ese renglón. */
class ErrorDelRenglon extends Error {}
const mal = (mensaje: string): never => {
  throw new ErrorDelRenglon(mensaje)
}

/** Lo que otros renglones del MISMO archivo dicen de éste. En el guardado sólo llegan los de una persona, ya sin errores. */
function indexar(limpios: Limpio[]) {
  const agrupar = (llave: (l: Limpio) => string | null) => {
    const grupos = new Map<string, Limpio[]>()
    for (const l of limpios) {
      const k = llave(l)
      if (k) grupos.set(k, [...(grupos.get(k) ?? []), l])
    }
    return grupos
  }
  return {
    porPersona: agrupar(l => l.persona),
    porCorreo: agrupar(l => l.correo),
    porNombre: agrupar(l => l.igual),
    porLlave: agrupar(l => l.llave),
  }
}

function revisarForma({ r, persona, correo }: Limpio) {
  if (!texto(r.nombre)) mal('Falta el nombre')
  for (const campo of ['nombre', 'apellidos', 'telefono', 'correo', 'paquete'] as const)
    if (texto(r[campo]).length > MAX_TEXTO) mal(`Un dato pasa de ${MAX_TEXTO} letras: acórtalo`)
  if (!persona) mal(texto(r.telefono) ? `El teléfono «${texto(r.telefono)}» no es válido: escribe los 10 dígitos` : 'Falta el teléfono')
  if (correo && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(correo)) mal(`El correo «${correo}» no es válido`)
}

function revisarContraElArchivo(l: Limpio, { porPersona, porCorreo }: ReturnType<typeof indexar>) {
  const suyos = porPersona.get(l.persona) ?? []
  if (suyos.length > MAX_POR_PERSONA) mal(`Hay más de ${MAX_POR_PERSONA} renglones con ese teléfono`)
  const otroNombre = suyos.find(o => o.igual !== l.igual)
  if (otroNombre) mal(`Ese teléfono también está en el renglón ${otroNombre.r.fila} con otro nombre`)
  const otroCorreo = suyos.find(o => o.correo && l.correo && o.correo !== l.correo)
  if (otroCorreo) mal(`Ese teléfono también está en el renglón ${otroCorreo.r.fila} con otro correo`)
  const otroTelefono = l.correo ? porCorreo.get(l.correo)?.find(o => o.persona !== l.persona) : undefined
  if (otroTelefono) mal(`Ese correo también está en el renglón ${otroTelefono.r.fila} con otro teléfono`)
}

/** La ficha de esa persona, o `null` si es nueva. Nunca elige entre dos. */
function buscarFicha(l: Limpio, fichas: Ficha[]): { ficha: Ficha | null; avisos: RenglonRevisado['avisos'] } {
  const conEseTelefono = fichas.filter(f => phonesMatch(f.phone, l.persona))
  if (conEseTelefono.length > 1) mal('Hay dos fichas con ese teléfono. Escríbele a soporte de Avoqado para juntarlas')
  const ficha = conEseTelefono[0] ?? null
  const delCorreo = l.correo ? fichas.find(f => f.email?.toLowerCase() === l.correo) : undefined
  // Con dos fichas ya hechas, completar la del correo choca con el teléfono de la otra: lo que sí tiene salida es el renglón.
  if (delCorreo && ficha && delCorreo.id !== ficha.id)
    mal(`El correo ${l.correo} está en otra ficha de Clientes. Borra el correo de este renglón y vuelve a subir el archivo`)
  if (delCorreo && !ficha)
    mal(
      nombreDe(delCorreo)
        ? `Ese correo es de «${nombreDe(delCorreo)}», que ${delCorreo.phone ? 'tiene otro teléfono. Corrige el renglón o su ficha' : 'no tiene teléfono: agrégaselo en su ficha y vuelve a revisar'}`
        : `El correo ${l.correo} ya está en una ficha sin nombre${delCorreo.phone ? ', que tiene otro teléfono' : ' ni teléfono'}. Búscalo en Clientes, complétala y vuelve a revisar`,
    )
  if (!ficha) return { ficha, avisos: [] }

  const suNombre = nombreDe(ficha)
  // Las fichas que nacen en línea pueden traer sólo el contacto.
  if (!suNombre) {
    const detalle = ficha.email ? ` (${ficha.email})` : ''
    return { ficha, avisos: [{ codigo: 'OTROS_DATOS', texto: `Su ficha no tiene nombre${detalle}. ¿Es la misma persona?` }] }
  }
  if (!sePuedenParecer(normal(suNombre), l.igual)) mal(`Ese teléfono ya es de «${suNombre}»`)
  const otroCorreo = l.correo && ficha.email && ficha.email.toLowerCase() !== l.correo
  const distinta = normal(suNombre) !== l.igual || otroCorreo
  return {
    ficha,
    avisos: distinta ? [{ codigo: 'OTROS_DATOS', texto: `En su ficha dice «${[suNombre, ficha.email].filter(Boolean).join(' · ')}»` }] : [],
  }
}

function buscarPaquete(l: Limpio, paquetes: Paquete[]): Paquete {
  const iguales = paquetes.filter(p => normal(p.name) === normal(l.paquete!))
  if (iguales.length === 0) mal(`No existe el paquete «${l.paquete}». Escríbelo igual que en Paquetes`)
  if (iguales.length > 1) mal(`Hay dos paquetes llamados «${l.paquete}»: cámbiale el nombre a uno`)
  if (iguales[0].items.length === 0) mal(`El paquete «${l.paquete}» no incluye clases ni citas`)
  return iguales[0]
}

function revisarFechas(l: Limpio, hoy: string) {
  const compra = texto(l.r.fechaDeCompra)
  if (!compra) mal('Falta la fecha de compra')
  if (!l.dia) mal(`La fecha de compra «${compra}» no es válida: escríbela día/mes/año`)
  if (l.dia! > hoy) mal(`La fecha de compra ${fechaCorta(l.dia!)} todavía no llega`)
  if (l.dia! < correAnios(hoy, -TOPE_ANIOS)) mal(`La fecha de compra ${fechaCorta(l.dia!)} es de hace más de ${TOPE_ANIOS} años`)
  if (texto(l.r.vence) && !l.vence) mal(`«Vence el» dice «${texto(l.r.vence)}», que no es una fecha válida: escríbela día/mes/año`)
  if (l.vence && l.vence < l.dia!) mal('Vence antes de la compra: revisa las dos fechas')
  if (l.vence && l.vence > correAnios(hoy, TOPE_ANIOS)) mal(`Vence en más de ${TOPE_ANIOS} años: revisa la fecha`)
}

/** Cuántas le quedan. `null` = Ilimitado. */
function revisarClases(l: Limpio, pack: Paquete): number | null {
  const sonClases = palabrasDelPaquete(tiposDe(pack.items)).unidad === 'clases'
  if (pack.items.every(i => i.unlimited)) {
    if (l.quedan) mal(`Es ilimitado: deja ${sonClases ? 'vacías las clases' : 'vacíos los créditos'} que le quedan`)
    return null
  }
  if (pack.items.length > 1)
    mal(
      `Este paquete lleva cuentas separadas por ${sonClases ? 'clase' : 'producto'} y todavía no se puede importar: deja vacías las columnas del paquete para traer sólo a la persona`,
    )
  const total = pack.items[0].quantity
  if (!l.quedan) mal(`Escribe ${sonClases ? 'cuántas clases' : 'cuántos créditos'} le quedan (de 0 a ${total})`)
  const quedan = /^\d+$/.test(l.quedan) ? Number(l.quedan) : NaN
  if (!(quedan <= total)) mal(`Le quedan «${l.quedan}», y este paquete es de ${total}: escribe un número de 0 a ${total}`)
  return quedan
}

function vigenciaDe(l: Limpio, pack: Paquete, quedan: number | null, tz: string): Omit<CompraTraida, 'purchasedAt' | 'remaining'> {
  if (l.vence) return { expiresAt: new Date(firstInstantOfDay(addCivilDays(l.vence, 1), tz) - 1), daysFromFirstClass: null }
  if (!pack.validityDays) {
    if (quedan === null) mal('Es ilimitado y su paquete no tiene vigencia: escribe cuándo vence')
    return { expiresAt: null, daysFromFirstClass: null }
  }
  if (!pack.validityStartsOnFirstClass) {
    const mediodia = new Date(firstInstantOfDay(l.dia!, tz) + MEDIO_DIA_MS)
    return { expiresAt: vencimientoDesde(mediodia, pack.validityDays, tz), daysFromFirstClass: null }
  }
  if (quedan !== null && quedan < pack.items[0].quantity)
    mal(`Ya usó ${palabrasDelPaquete(tiposDe(pack.items)).unidad}: escribe cuándo vence`)
  return { expiresAt: null, daysFromFirstClass: pack.validityDays }
}

const sePuedeUsar = ({ product, alsoCovers }: Paquete['items'][number]) => [product, ...alsoCovers.map(o => o.product)].some(seVendeEnLinea)

function decidirUno(l: Limpio, estado: Estado, indice: ReturnType<typeof indexar>): Decision {
  const { timezone: tz, ahora } = estado
  const base: Decision = {
    fila: l.r.fila,
    persona: l.persona,
    nombre: l.nombre,
    estado: 'LISTA',
    clienta: null,
    paquete: null,
    avisos: [],
    huella: '',
    customerId: null,
    pack: null,
    llave: l.llave,
    compra: null,
    correo: l.correo,
    nota: l.nota,
  }
  revisarForma(l)
  const primero = l.llave ? indice.porLlave.get(l.llave)![0] : l
  if (primero !== l) mal(`Es igual al renglón ${primero.r.fila}. Si de verdad compró dos, da de alta el otro desde la ficha del cliente`)
  if (l.llave && estado.llavesUsadas.has(l.llave)) return { ...base, estado: 'YA_ESTABA' }

  revisarContraElArchivo(l, indice)
  const { ficha, avisos } = buscarFicha(l, estado.fichas)
  const d: Decision = { ...base, clienta: ficha ? 'EXISTE' : 'NUEVA', customerId: ficha?.id ?? null, avisos }
  // También si ya tiene ficha: al corregir un teléfono mal escrito, su paquete pudo quedar en la ficha del número equivocado.
  const tocaya = estado.fichas.find(f => f.id !== ficha?.id && normal(nombreDe(f)) === l.igual)
  const enElArchivo = indice.porNombre.get(l.igual)?.find(o => o.persona && o.persona !== l.persona)
  if (tocaya || enElArchivo)
    d.avisos.push({
      codigo: 'MISMO_NOMBRE',
      texto: tocaya
        ? ficha
          ? `Hay otra ficha de «${nombreDe(tocaya)}», con el teléfono ${tocaya.phone ?? 'sin anotar'}. Acéptalo sólo si este paquete no está ya en ésa`
          : `Ya hay otra «${nombreDe(tocaya)}», con el teléfono ${tocaya.phone ?? 'sin anotar'}. ¿Es otra persona?`
        : `También está en el renglón ${enElArchivo!.r.fila} con otro teléfono. ¿Es otra persona?`,
    })

  let motivos: Compra[] = []
  if (l.paquete) {
    const pack = buscarPaquete(l, estado.paquetes)
    const hoy = venueDayKey(ahora, tz)
    revisarFechas(l, hoy)
    const quedan = revisarClases(l, pack)
    // Con cero clases ya no hay nada que entregar: tampoco se pide cuándo vence.
    const vigencia = quedan === 0 ? null : vigenciaDe(l, pack, quedan, tz)
    if (!vigencia) d.sinPaquete = 'SIN_CLASES'
    else if (vigencia.expiresAt && vigencia.expiresAt <= ahora) d.sinPaquete = 'VENCIDO'

    const productTypes = tiposDe(pack.items)
    const { reserva } = palabrasDelPaquete(productTypes)
    d.pack = pack
    d.paquete = {
      nombre: pack.name,
      compradoEl: l.dia!,
      venceEl: vigencia?.expiresAt ? venueDayKey(vigencia.expiresAt, tz) : null,
      desdeLaPrimera: !!vigencia?.daysFromFirstClass,
      quedan,
      de: quedan === null ? null : pack.items[0].quantity,
      ilimitado: quedan === null,
      productTypes,
    }
    if (vigencia && !d.sinPaquete) {
      const mediodia = firstInstantOfDay(l.dia!, tz) + MEDIO_DIA_MS
      d.compra = { purchasedAt: new Date(Math.min(mediodia, ahora.getTime())), ...vigencia, remaining: quedan }
      if (!estado.vende) mal('Esta sucursal no está habilitada para registrar ventas')
      const suyas = estado.compras.filter(c => c.customerId === ficha?.id)
      const [igual] = suyas.filter(c => c.vigente && c.creditPackId === pack.id)
      // Lo ya importado se pregunta aunque sea de otro paquete o ya se haya agotado: así corregir el Excel no entrega dos veces.
      const [importada] = suyas.filter(c => c.importada)
      motivos = suyas
      if (igual) {
        const vence = igual.expiresAt ? `, vence el ${fechaCorta(venueDayKey(igual.expiresAt, tz))}` : ''
        d.avisos.push({ codigo: 'YA_TIENE_PAQUETE', texto: `Ya tiene ${pack.name}${vence}` })
      } else if (importada) {
        d.avisos.push({ codigo: 'YA_TIENE_PAQUETE', texto: `Ya se le importó ${importada.paquete}. ¿Le das otro?` })
      } else motivos = []
      if (vigencia.daysFromFirstClass && quedan === null)
        d.avisos.push({ codigo: 'SIN_ESTRENAR', texto: `¿Todavía no toma su primera ${reserva}? Si ya empezó, escribe cuándo vence` })
      if (!pack.items.some(sePuedeUsar))
        d.avisos.push({ codigo: 'NO_SE_PUEDE_USAR', texto: `Hoy ninguna ${reserva} acepta este paquete: no podría reservar con él` })
    }
  } else if (texto(l.r.fechaDeCompra) || l.quedan || texto(l.r.vence)) mal('Falta el paquete')

  // Nada que escribir: la clienta ya está y no hay paquete que entregar (no trae, ya venció o ya no tiene clases).
  const nota: RenglonRevisado['avisos'] = l.nota ? [{ codigo: 'NOTA', texto: l.nota }] : []
  if (ficha && !d.compra) return { ...d, estado: 'YA_ESTABA', avisos: nota }
  d.avisos.push(...nota)

  d.estado = d.avisos.length > 0 ? 'POR_REVISAR' : 'LISTA'
  // Lo que se vio al decidir. Si al guardar sale otra, no se guarda y se vuelve a enseñar. MISMO_NOMBRE no entra: depende de los demás renglones
  // del archivo, y al guardar sólo van los de una persona. Las clases adicionales del paquete entran sólo si las hay: la huella de uno normal es la
  // de siempre, y una vista previa abierta al publicar sigue guardando (hz:cf6cbc51:D5).
  d.huella = operationHash({
    llave: l.llave,
    persona: l.persona,
    clienta: d.customerId ?? 'NUEVA',
    pack: d.pack && [d.pack.id, ...d.pack.items.map(i => [i.productId, i.quantity, i.unlimited, ...otrasClases(i)].join(':')).sort()],
    compra: d.compra && [d.compra.expiresAt?.toISOString() ?? null, d.compra.daysFromFirstClass, d.compra.remaining],
    sinPaquete: d.sinPaquete ?? null,
    nota: l.nota,
    otrosDatos: d.avisos.find(a => a.codigo === 'OTROS_DATOS')?.texto ?? null,
    motivos: motivos.map(c => `${c.id}:${c.vigente}:${c.expiresAt?.toISOString() ?? ''}`).sort(),
  })
  return d
}

export function decidir(renglones: RenglonPedido[], estado: Estado): Decision[] {
  const limpios = renglones.map(limpiar)
  const indice = indexar(limpios)
  return limpios.map(l => {
    try {
      return decidirUno(l, estado, indice)
    } catch (e) {
      if (!(e instanceof ErrorDelRenglon)) throw e
      return {
        fila: l.r.fila,
        persona: l.persona,
        nombre: l.nombre,
        estado: 'ERROR',
        clienta: null,
        paquete: null,
        avisos: [],
        error: e.message,
        huella: '',
        customerId: null,
        pack: null,
        llave: l.llave,
        compra: null,
        correo: l.correo,
        nota: l.nota,
      }
    }
  })
}

/** Seis lecturas para todo el pedido, ninguna por renglón. */
async function leerEstado(db: Prisma.TransactionClient, venueId: string, renglones: RenglonPedido[], ahora: Date): Promise<Estado> {
  const limpios = renglones.map(limpiar)
  const sinRepetir = (valores: (string | null)[]) => [...new Set(valores.filter((v): v is string => !!v))]
  const llaves = sinRepetir(limpios.map(l => l.llave))
  const telefonos = sinRepetir(limpios.map(l => phoneLast10(l.persona)))
  const correos = sinRepetir(limpios.map(l => l.correo))
  const nombres = sinRepetir(limpios.map(l => l.igual))

  const venue = await db.venue.findUniqueOrThrow({ where: { id: venueId }, select: { timezone: true, salesEnabled: true } })
  const usadas = await db.creditPackPurchase.findMany({
    where: { venueId, deliveryKey: { in: llaves } },
    select: { deliveryKey: true },
    take: llaves.length,
  })
  const fichas = await db.$queryRaw<Ficha[]>`
    SELECT "id", "firstName", "lastName", "phone", "email" FROM "Customer"
    WHERE "venueId" = ${venueId} AND "active" AND (
      right(regexp_replace("phone", '[^0-9]', '', 'g'), 10) = ANY(${telefonos})
      OR lower("email") = ANY(${correos})
      OR ${normalEnSql(Prisma.sql`concat_ws(' ', "firstName", "lastName")`)} = ANY(${nombres}))
    ORDER BY "createdAt", "id"`
  // Sólo los paquetes que nombra el archivo.
  const nombresDePaquete = sinRepetir(limpios.map(l => l.paquete && normal(l.paquete)))
  const idsDePaquete =
    nombresDePaquete.length > 0
      ? await db.$queryRaw<{ id: string }[]>`
          SELECT "id" FROM "CreditPack"
          WHERE "venueId" = ${venueId} AND ${normalEnSql(Prisma.sql`"name"`)} = ANY(${nombresDePaquete})`
      : []
  const paquetes =
    idsDePaquete.length > 0
      ? await db.creditPack.findMany({
          where: { id: { in: idsDePaquete.map(p => p.id) }, venueId },
          select: PAQUETE_SELECT,
          orderBy: { id: 'asc' },
          take: idsDePaquete.length,
        })
      : []
  // Las de quien coincide por teléfono: una tocaya no recibe nada.
  const personas = new Set(limpios.map(l => l.persona))
  const suyas = fichas.filter(f => personas.has(canonicalPhoneE164(f.phone ?? '') ?? ''))
  const compras =
    suyas.length > 0 && paquetes.length > 0
      ? await db.creditPackPurchase.findMany({
          where: {
            venueId,
            customerId: { in: suyas.map(f => f.id) },
            OR: [
              { status: 'ACTIVE', OR: [{ expiresAt: null }, { expiresAt: { gt: ahora } }] },
              { deliveryKey: { startsWith: PREFIJO_IMPORTADA } },
            ],
          },
          select: {
            id: true,
            creditPackId: true,
            customerId: true,
            expiresAt: true,
            status: true,
            deliveryKey: true,
            creditPack: { select: { name: true } },
          },
          orderBy: [{ purchasedAt: 'desc' }, { id: 'desc' }],
          take: TOPE_DE_COMPRAS + 1,
        })
      : []
  // Nunca se decide con una lista recortada: a alguien le faltaría su aviso.
  if (compras.length > TOPE_DE_COMPRAS) throw new BadRequestError('Son demasiadas compras para revisarlas juntas: súbelo en dos partes')
  return {
    timezone: venue.timezone || 'America/Mexico_City',
    ahora,
    fichas,
    paquetes,
    vende: venue.salesEnabled,
    compras: compras.map(({ status, deliveryKey, creditPack, ...c }) => ({
      ...c,
      paquete: creditPack.name,
      vigente: status === 'ACTIVE' && (!c.expiresAt || c.expiresAt > ahora),
      importada: esImportada({ deliveryKey }),
    })),
    llavesUsadas: new Set(usadas.map(u => u.deliveryKey!)),
  }
}

export async function revisarRenglones(
  db: Prisma.TransactionClient,
  venueId: string,
  renglones: RenglonPedido[],
  ahora: Date = new Date(),
): Promise<Decision[]> {
  return decidir(renglones, await leerEstado(db, venueId, renglones, ahora))
}

/** Lo que sale en la respuesta: sin los datos internos con los que se guarda. */
export const paraLaPantalla = ({
  customerId: _c,
  pack: _p,
  llave: _l,
  compra: _k,
  correo: _e,
  nota: _n,
  ...revisado
}: Decision): RenglonRevisado => revisado
