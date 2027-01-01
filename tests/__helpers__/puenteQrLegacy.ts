/**
 * Puente QR legacy de MindForm, simulado desde ABAJO (el pool de Postgres) para las pruebas de D15.
 *
 * Se simula el pool y no `forEachLegacyPaymentPage`: el defecto vivía justo en el recorrido por páginas
 * (una página que falla se tomaba por «ya no hay más»), así que las pruebas tienen que pasar por el recorrido real.
 *
 * Uso: `jest.mock('@/services/legacy/legacyPool', () => require('@tests/__helpers__/puenteQrLegacy').moduloLegacyPool)`.
 */
export const MINDFORM = 'cmisvi38o001fhr2828ygmxi2'
export const TAMANO_DE_PAGINA = 500

type Pagina = Array<Record<string, unknown>> | Error

const estado: { configurado: boolean; paginas: Pagina[] | ((params: string[]) => Pagina); consultas: string[] } = {
  configurado: true,
  paginas: [],
  consultas: [],
}

const pool = {
  query: async (sql: string, params: string[]) => {
    estado.consultas.push(sql)
    // El conteo del listado: no es una página. El recorrido por páginas no lo pide (`includeTotal: false`).
    if (sql.includes('COUNT(*)::int AS total')) return { rows: [{ total: 0 }] }
    const pagina = typeof estado.paginas === 'function' ? estado.paginas(params) : (estado.paginas.shift() ?? [])
    if (pagina instanceof Error) throw pagina
    return { rows: pagina }
  },
}

/** El módulo `legacyPool` simulado. `legacyPool` es un getter: `null` = `LEGACY_DATABASE_URL` sin configurar. */
export const moduloLegacyPool = {
  get legacyPool() {
    return estado.configurado ? pool : null
  },
}

/** Lo que va a contestar el puente, página por página. Un `Error` = esa página revienta. Sin más páginas = cero filas. */
export function puenteContesta(...paginas: Pagina[]) {
  estado.configurado = true
  estado.paginas = paginas
  estado.consultas = []
}

/**
 * El puente con esos cobros, para un reporte que lo lee varias veces a la vez: contesta según el rango y la página que le piden, no por
 * turno. `cae` dice qué lectura revienta.
 */
export function puenteConCobros(
  cobros: Array<Record<string, unknown>>,
  cae: (desde: Date, primeraPagina: boolean) => boolean = () => false,
) {
  puenteContesta()
  estado.paginas = ([, desde, hasta, ...resto]) => {
    const antesDe = resto.length > 1 ? new Date(resto[0]) : null // [hora, id, límite]; la primera página sólo trae el límite
    if (cae(new Date(desde), !antesDe)) return PUENTE_CAIDO
    const hecho = (c: Record<string, unknown>) => c.createdAt as Date
    return cobros
      .filter(c => hecho(c) >= new Date(desde) && hecho(c) <= new Date(hasta) && (!antesDe || hecho(c) < antesDe))
      .sort((a, b) => hecho(b).getTime() - hecho(a).getTime())
      .slice(0, TAMANO_DE_PAGINA)
  }
}

export function puenteSinConfigurar() {
  estado.configurado = false
  estado.paginas = []
  estado.consultas = []
}

export const consultasAlPuente = () => estado.consultas.length

/**
 * `n` cobros QR legacy tal como los devuelve `pg`: importes en CENTAVOS y como texto. Cada uno vale $100 + $10 de propina,
 * así que una página completa (500) suma $50,000 + $5,000.
 */
export function cobrosLegacy(n: number, desde = 0): Array<Record<string, unknown>> {
  return Array.from({ length: n }, (_, i) => ({
    id: `pi_${String(desde + i).padStart(5, '0')}`,
    amount: '10000',
    tipAmount: '1000',
    status: 'ACCEPTED',
    method: 'STRIPE',
    cardBrand: 'visa',
    last4: '4242',
    // Más nuevo primero, como el ORDER BY del puente.
    createdAt: new Date(Date.UTC(2026, 9, 20, 12, 0, 0) - (desde + i) * 1000),
    updatedAt: null,
    source: null,
    splitType: null,
    tableNumber: null,
    waiterName: null,
    currency: 'MXN',
    bank: null,
  }))
}

export const PUENTE_CAIDO = new Error('connection terminated unexpectedly')
