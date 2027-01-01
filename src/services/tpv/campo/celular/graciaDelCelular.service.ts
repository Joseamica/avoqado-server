/**
 * La gracia de 24 h y «por revisar» (App de campo, bloque 1, Tarea 7, regla A5/A6).
 *
 * Un celular desvinculado puede seguir subiendo, por `POST /tpv/campo/gracia`, lo que tenía por subir al desvincularse: lo
 * que trae una huella de su último latido, dentro de 24 h, de una persona activa y con permiso, se aplica a su nombre. Lo
 * demás se RETIENE (`EnvioRetenidoDeCampo`) para que un supervisor lo aplique o lo descarte desde el panel.
 *
 * El retenido es una máquina de estados con CAS (`updateMany` condicionado). La tocan dos actores: la gracia del celular
 * (nacer, reintentar, aplicar) y el panel o el MCP («Aplicar», «Descartar»). Cuatro invariantes valen en TODOS los caminos
 * (arreglo final 4, tras tres rondas de la misma familia de errores):
 *
 *   I1 · Lo que pasó manda. Nada deja una fila en «no se hizo» (nacer PENDIENTE, volver a PENDIENTE, DESCARTADO), ni se lo
 *        contesta al celular o al supervisor, ni ejecuta, sin preguntar ANTES `efectoYaHecho` por ese cuerpo: hecho →
 *        APLICADO con su resultado; a medias → APLICANDO (no se descarta); nada → lo que corresponda.
 *   I2 · Nadie le quita la fila a quien la está aplicando. APLICANDO tocada hace menos de `VENTANA_EN_VUELO_MS` está «en
 *        vuelo»: otro actor no cambia su estado y recibe 409 APLICACION_EN_CURSO. Tomarla para ejecutar es un CAS
 *        (PENDIENTE, o APLICANDO vencida) que deja APLICANDO con `updatedAt` = la marca de quien la tomó.
 *   I3 · APLICANDO sólo vuelve a PENDIENTE por quien la tiene (su marca sigue en `updatedAt`), o, vencida, por quien ya vio que
 *        no hay efecto ni nada a medias.
 *   I4 · El que aplicó gana: lo aplicado deja la fila APLICADO desde cualquier estado; si pisa un DESCARTADO, la bitácora dice
 *        quién lo había descartado (CAMPO_RETENIDO_DESCARTE_REVERTIDO).
 *   I5 · Se decide con la fila en la mano (arreglo final 5, R4-2). Nada escribe «no se hizo» (PENDIENTE, PENDIENTE con motivo
 *        o rechazo, DESCARTADO) sobre una fila que ya existe sin TOMARLA antes (`tomar`), y la consulta de `efectoYaHecho`
 *        que justifica esa escritura va DESPUÉS de tomarla; la escritura lleva `deQuienLaTomo(id, marca)` (0: otro ganó, se
 *        contesta como quedó). La única excepción es deshacer la toma sin haber hecho nada (`regresar` al estado tomado).
 *   I6 · Lo que ya venía en camino termina antes de descartar (R4-1). Un retenido no se DESCARTA antes de `VENTANA_EN_VUELO_MS`
 *        desde su `createdAt` (409 DESCARTE_MUY_PRONTO): una petición normal admitida antes de que naciera ya terminó o murió,
 *        y entonces I5 + I1 dicen la verdad. «Aplicar» no espera (es idempotente por su llave o su efecto).
 *   I7 · El que aplicó gana también por la ruta normal (R5-1): I6 sólo achica la ventana; la petición normal que termina
 *        tarde reconcilia sus retenidos al contestar 2xx (`reconciliarConLaRutaNormal`).
 *   I8 · Decidir y reconciliar van en fila, por celular (arreglo final 7, R6-1): toda decisión que consulta el efecto y escribe
 *        «no se hizo» (nacer, «Descartar», regresar a PENDIENTE) y el gancho I7 entero corren con `conElCandadoDelCelular`.
 *        Las EJECUCIONES (la venta, la custodia, la checada, la foto) no: las protegen su llave y I2.
 *
 * Quien termina sin dueño (se lanzó algo reintentable, o la venta quedó a medias) la SUELTA: deja `updatedAt` ya vencido, así
 * el siguiente no espera la ventana. Si el proceso muere, la ventana la suelta sola.
 * ponytail: `updatedAt` hace de candado (no hay schema nuevo); con una columna `tomadaAt` propia ya no habría que «vencerlo».
 * Lo que la gracia aplica sola deja su fila ANTES del efecto (APLICANDO, motivo APLICADO_EN_GRACIA, S1).
 */
import { CelularDeCampo, EnvioRetenidoDeCampo, Prisma } from '@prisma/client'
import { formatInTimeZone } from 'date-fns-tz'
import { BadRequestError, ConflictError, ForbiddenError, NotFoundError, ValidationError } from '@/errors/AppError'
import { staffHasPermissionInVenue } from '@/middlewares/checkPermission.middleware'
import { logAction } from '@/services/dashboard/activity-log.service'
import prisma from '@/utils/prismaClient'
import {
  aplicarEnvio,
  contenidoDelEnvio,
  cuerpoValido,
  efectoYaHecho,
  estaAMedias,
  huellaDelEnvio,
  permisosDelEnvio,
  ResultadoDelEnvio,
  TipoDeEnvio,
  ventaDeLaEvidencia,
} from './envioDeCampo'
import { sucursalesDeCampoDeLaPersona, sucursalesDeLaPersona } from './personasDeCampo'

const GRACIA_MS = 24 * 60 * 60 * 1000

export type EstadoDelRetenido = 'PENDIENTE' | 'APLICANDO' | 'APLICADO' | 'DESCARTADO'
export type MotivoDeRetencion =
  | 'NO_REPORTADA'
  | 'FUERA_DE_PLAZO'
  | 'PERSONA_DADA_DE_BAJA'
  | 'SIN_PERMISO'
  | 'RECHAZADO'
  /** El celular se desvinculó como perdido o robado (S8): nada de lo que mande se aplica solo. */
  | 'CELULAR_PERDIDO'
  /** No se retuvo: la gracia lo aplicó sola. La fila guarda su desenlace por huella (un reintento lo recibe igual). */
  | 'APLICADO_EN_GRACIA'
export type RetenidoDeCampo = {
  id: string
  staffId: string
  nombre: string
  venueId: string
  sucursal: string
  tipo: TipoDeEnvio
  motivo: MotivoDeRetencion
  rechazo: { code: string; message: string; detalle?: unknown } | null
  resumen: string
  createdAt: Date
  estado: EstadoDelRetenido
}

/** Para guardar en una columna Json lo mismo que después se devuelve (sin Decimals ni Dates vivos). */
const comoJson = (x: unknown): Prisma.InputJsonValue => JSON.parse(JSON.stringify(x ?? null))

// ------------------------------------------------------------------------------------------------------------------------
// La gracia
// ------------------------------------------------------------------------------------------------------------------------

/** Tope de envíos por revisar (PENDIENTE o APLICANDO) por celular (S7): el siguiente es 409 y el celular lo conserva. */
const TOPE_DE_RETENIDOS = 500

/** Lo que contesta la gracia por un retenido que ya existe (sea cual sea el estado del celular hoy). */
function desenlaceDelRetenido(r: EnvioRetenidoDeCampo): { status: number; body: unknown } {
  if (r.estado === 'APLICADO') return { status: 200, body: { resuelto: 'APLICADO', resultado: r.resultado } }
  if (r.estado === 'DESCARTADO') return { status: 200, body: { resuelto: 'DESCARTADO', nota: r.nota } }
  return { status: 202, body: { retenido: true, motivo: r.motivo, repetida: true } }
}

// --- I2: quién la está aplicando --------------------------------------------------------------------------------------

/**
 * Más que lo que dura una petición: una APLICANDO tocada hace menos la está aplicando alguien (I2). I6 la usa igual para el
 * nacimiento: una petición NORMAL del celular admitida antes de desvincularlo puede crear su efecto DESPUÉS de que su reenvío
 * por la gracia nació PENDIENTE (R4-1); pasada esta ventana desde `createdAt` esa petición ya terminó o murió, así que la
 * consulta del efecto (con la fila tomada) ya la ve. Por eso «Descartar» espera la ventana y «Aplicar» no.
 */
export const VENTANA_EN_VUELO_MS = 5 * 60 * 1000
const corte = () => new Date(Date.now() - VENTANA_EN_VUELO_MS)
/** El `updatedAt` de una APLICANDO que nadie está aplicando (a medias o soltada): ya vencido. */
const sinDueno = () => new Date(Date.now() - VENTANA_EN_VUELO_MS - 1000)
const enVuelo = (r: EnvioRetenidoDeCampo) => r.estado === 'APLICANDO' && r.updatedAt > corte()
const enCurso = () => new ConflictError('Se está aplicando en este momento. Vuelve a intentar en unos minutos.', 'APLICACION_EN_CURSO')
const aMediasError = () => new ConflictError('Aplicar se quedó a medias. Vuelve a tocar Aplicar para terminarla.', 'APLICACION_A_MEDIAS')
const descarteMuyPronto = () =>
  new ConflictError(
    'Este envío acaba de llegar. Espera unos minutos antes de descartarlo: puede que todavía se esté registrando.',
    'DESCARTE_MUY_PRONTO',
  )

// --- I8: decidir y reconciliar van en fila, por celular ----------------------------------------------------------------

/** El cliente de siempre, o la transacción del candado (dentro del candado TODO va por ella: si se pierde, se pierde todo). */
type Db = Prisma.TransactionClient

/** Delante del candado, una fila en memoria por celular (ver `conElCandadoDelCelular`). */
const enFila = new Map<string, Promise<unknown>>()

/**
 * I8 (R6-1). Las marcas `updatedAt` ordenan un retenido contra otro, no contra la ruta normal: ésta crea el efecto sin tocar
 * la fila, así que una decisión que consultó «no hay efecto» y escribe después podía cruzarse con el gancho I7 (que se
 * saltaba la fila ocupada) o nacer después de que el gancho ya buscó. Con este candado, la decisión entera (consulta +
 * escritura) y el gancho entero van en fila: o la decisión terminó antes (el gancho ve lo que escribió) o empezó después
 * (su consulta ve el efecto, que ya existía cuando el gancho arrancó). `fn` usa SU `db` (la transacción): lo que decide sólo
 * se ve al soltar el candado, y si la transacción se cae, la decisión se cae con ella. Lanzar dentro deshace la toma.
 * Postgres (`pg_advisory_xact_lock`, receta de `src/lib/angelpayIdentity.ts`; no usamos Redis) ordena entre procesos (un
 * deploy con dos instancias). La fila en memoria evita que quien espera ocupe una conexión del pool: 60 subidas a la vez de
 * un celular (su tope por minuto) dejarían sin conexiones a todo el servidor, terminales incluidas. Nunca se anida: `fn` no
 * vuelve a pedir el candado del mismo celular (se esperaría a sí misma).
 */
async function conElCandadoDelCelular<T>(celularId: string, fn: (db: Db) => Promise<T>): Promise<T> {
  const turno = (enFila.get(celularId) ?? Promise.resolve())
    .catch(() => undefined)
    .then(() =>
      prisma.$transaction(
        async tx => {
          await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`campo-retenidos:${celularId}`}, 0))::text`
          return fn(tx)
        },
        // ponytail: el gancho con cientos de filas consulta una por una dentro; 60 s le sobran (lo normal es 1–2 filas).
        { maxWait: 10_000, timeout: 60_000 },
      ),
    )
  enFila.set(celularId, turno)
  try {
    return await turno
  } finally {
    if (enFila.get(celularId) === turno) enFila.delete(celularId)
  }
}

/** Tomar la fila para ejecutarla (CAS): PENDIENTE o APLICANDO vencida → APLICANDO con la marca. null si otro la tiene. */
async function tomar(id: string, extra: Prisma.EnvioRetenidoDeCampoWhereInput = {}, db: Db = prisma): Promise<Date | null> {
  const marca = new Date()
  const { count } = await db.envioRetenidoDeCampo.updateMany({
    where: { id, ...extra, OR: [{ estado: 'PENDIENTE' }, { estado: 'APLICANDO', updatedAt: { lt: corte() } }] },
    data: { estado: 'APLICANDO', updatedAt: marca },
  })
  return count ? marca : null
}

/** I3: la fila sigue siendo de quien la tomó (nadie la retomó tras la ventana). */
const deQuienLaTomo = (id: string, marca: Date): Prisma.EnvioRetenidoDeCampoWhereInput => ({ id, estado: 'APLICANDO', updatedAt: marca })

/** Quien la tomó termina sin dueño (reintentable o a medias): sigue APLICANDO (no se descarta) y ya vencida. */
async function soltar(
  id: string,
  marca: Date,
  data: Prisma.EnvioRetenidoDeCampoUpdateManyMutationInput = {},
  db: Db = prisma,
): Promise<number> {
  const { count } = await db.envioRetenidoDeCampo.updateMany({
    where: deQuienLaTomo(id, marca),
    data: { ...data, updatedAt: sinDueno() },
  })
  return count
}

/**
 * I3/I5: quien la tiene la regresa: a PENDIENTE (sin efecto, o deshaciendo una toma sin haber hecho nada), o `soltada`
 * (APLICANDO sin dueño: estaba a medias o así la tomó). 0: ya no era suya.
 */
async function regresar(
  id: string,
  marca: Date,
  soltada: boolean,
  data: Prisma.EnvioRetenidoDeCampoUpdateManyMutationInput = {},
  db: Db = prisma,
) {
  if (soltada) return soltar(id, marca, data, db)
  const { count } = await db.envioRetenidoDeCampo.updateMany({
    where: deQuienLaTomo(id, marca),
    data: { estado: 'PENDIENTE', ...data },
  })
  return count
}

/** I1: una PENDIENTE con la venta a medias pasa a APLICANDO sin dueño: ya no se descarta, «Aplicar» la termina. */
const aMediasSinDueno = (id: string) =>
  prisma.envioRetenidoDeCampo.updateMany({ where: { id, estado: 'PENDIENTE' }, data: { estado: 'APLICANDO', updatedAt: sinDueno() } })

/**
 * I4: lo aplicado (o el efecto que ya existía) deja la fila APLICADO desde cualquier otro estado. Si pisa un DESCARTADO, la
 * bitácora dice quién lo había descartado. false: ya estaba APLICADO (otro la terminó).
 */
async function marcarHecho(
  fila: EnvioRetenidoDeCampo,
  data: { resultado: Prisma.InputJsonValue; resueltoPor: string | null; rechazo?: Prisma.InputJsonValue; nota?: string },
  quien: string,
  db: Db = prisma,
): Promise<boolean> {
  const aplicada = { estado: 'APLICADO', resueltoAt: new Date(), ...data }
  const { count } = await db.envioRetenidoDeCampo.updateMany({
    where: { id: fila.id, estado: { in: ['PENDIENTE', 'APLICANDO'] } },
    data: aplicada,
  })
  if (count) return true
  const hoy = await db.envioRetenidoDeCampo.findUnique({ where: { id: fila.id } })
  if (hoy?.estado !== 'DESCARTADO') return false
  const revertida = await db.envioRetenidoDeCampo.updateMany({ where: { id: fila.id, estado: 'DESCARTADO' }, data: aplicada })
  if (!revertida.count) return false
  void logAction({
    staffId: quien,
    venueId: fila.venueId,
    organizationId: fila.organizationId,
    action: 'CAMPO_RETENIDO_DESCARTE_REVERTIDO',
    entity: 'EnvioRetenidoDeCampo',
    entityId: fila.id,
    data: {
      tipo: fila.tipo,
      celularId: fila.celularId,
      personaId: fila.staffId,
      descartadoPor: hoy.resueltoPor,
      descartadoAt: hoy.resueltoAt,
      notaDelDescarte: hoy.nota,
    },
  })
  return true
}

// --- La gracia --------------------------------------------------------------------------------------------------------

/** Lo que la gracia empezó a aplicar sola (APLICANDO, APLICADO_EN_GRACIA): el reintento lo evalúa otra vez. */
const deLaGracia = (r: EnvioRetenidoDeCampo) => r.estado === 'APLICANDO' && r.motivo === 'APLICADO_EN_GRACIA'

type Envio = { tipo: TipoDeEnvio; venueId: string; cuerpoJson: string }

export async function recibirEnGracia(celular: CelularDeCampo, e: Envio): Promise<{ status: number; body: unknown }> {
  // 1. Nada de otra organización se retiene (Codex r1 P5).
  const venue = await prisma.venue.findUnique({ where: { id: e.venueId }, select: { organizationId: true } })
  if (venue?.organizationId !== celular.organizationId) {
    throw new ForbiddenError('Esa sucursal no es de tu negocio.', 'OTRA_ORGANIZACION')
  }
  let cuerpo: unknown
  try {
    cuerpo = JSON.parse(e.cuerpoJson)
  } catch {
    throw new BadRequestError('Lo que mandó el celular no es JSON.', 'CUERPO_INVALIDO')
  }
  // S7: lo que su ruta rechazaría tampoco se retiene (nadie podría aplicarlo).
  if (!cuerpoValido(e.tipo, cuerpo)) {
    throw new BadRequestError('Lo que mandó el celular no es válido para esta acción.', 'CUERPO_INVALIDO')
  }

  // 2. Lo ya retenido contesta su desenlace (R2-6); lo que la gracia dejó a medias se evalúa otra vez (T2).
  const huella = huellaDelEnvio(e.tipo, e.venueId, e.cuerpoJson)
  const previo = await prisma.envioRetenidoDeCampo.findUnique({ where: { celularId_huella: { celularId: celular.id, huella } } })
  return previo ? contestarPrevio(celular, e, cuerpo, huella, previo) : nacer(celular, e, cuerpo, huella)
}

/** La fila de esta huella ya existe. I2: si alguien la está aplicando, 409 (el celular la vuelve a mandar). I1 antes de contestar. */
async function contestarPrevio(celular: CelularDeCampo, e: Envio, cuerpo: unknown, huella: string, previo: EnvioRetenidoDeCampo) {
  if (enVuelo(previo)) throw enCurso()
  if (previo.estado === 'APLICADO') return desenlaceDelRetenido(previo)
  if (deLaGracia(previo)) return reanudar(celular, e, cuerpo, huella, previo)
  // PENDIENTE, DESCARTADO o a medias del panel: nada se contesta como «no se hizo» sin ver el efecto. Aquí sólo se escribe
  // APLICADO (lo que pasó) o APLICANDO sin dueño (a medias): nunca «no se hizo», así que no hace falta tomarla (I5).
  const ya = await efectoYaHecho(e.tipo, ctxDe(celular, e), cuerpo, previo.createdAt)
  if (ya.hecho) return terminarEnGracia(celular, e, previo, comoJson(ya.resultado), { recuperado: true })
  if (previo.estado === 'PENDIENTE' && estaAMedias(ya)) await aMediasSinDueno(previo.id)
  return desenlaceDelRetenido(previo)
}

const ctxDe = (celular: CelularDeCampo, e: Envio) => ({
  venueId: e.venueId,
  orgId: celular.organizationId,
  staffId: celular.staffId,
  celularId: celular.id,
})

const bitacoraDeGracia = (celular: CelularDeCampo, e: Envio, huella: string, recuperado?: true) =>
  void logAction({
    staffId: celular.staffId,
    venueId: e.venueId,
    organizationId: celular.organizationId,
    action: 'CAMPO_GRACIA_APLICADA',
    entity: 'CelularDeCampo',
    entityId: celular.id,
    data: { tipo: e.tipo, huella, celularId: celular.id, ...(recuperado ? { recuperado: true } : {}) },
  })

/**
 * I5 (R4-2): la fila que la gracia dejó a medias (APLICANDO vencida) se TOMA antes de preguntar nada, y todo lo que se
 * decida después lleva su marca. Así una evaluación vieja nunca regresa a PENDIENTE lo que otro aplicó mientras tanto: o la
 * tiene ella (y el otro recibe 409), o la tomó después de que el otro la soltó (y ve su efecto).
 */
async function reanudar(
  celular: CelularDeCampo,
  e: Envio,
  cuerpo: unknown,
  huella: string,
  previo: EnvioRetenidoDeCampo,
): Promise<{ status: number; body: unknown }> {
  // Si todavía procede no depende del efecto: va ANTES del candado (sus consultas no van por la transacción). Su error
  // (USA_TU_SESION) sólo cuenta si no hay efecto: lo que ya ocurrió se reconoce igual.
  const motivo = await motivoDe(celular, e, huella).then(
    m => ({ m }),
    (error: unknown) => ({ error }),
  )
  const d = await conElCandadoDelCelular(celular.id, async db => {
    // R5-2: la toma es EXACTA (la APLICANDO vencida que se leyó): si otro la cambió mientras tanto (p. ej. la regresó a
    // PENDIENTE), no se toma y se contesta como quedó.
    const marca = await tomar(previo.id, { estado: previo.estado, updatedAt: previo.updatedAt }, db)
    if (!marca) return { comoQuedo: true as const }
    // I1: reanudar empieza por preguntar si el efecto ya ocurrió (aun pasadas las 24 h o tras una baja: ya es un hecho).
    const ya = await efectoYaHecho(e.tipo, ctxDe(celular, e), cuerpo, previo.createdAt, db)
    if (ya.hecho) return { resultado: comoJson(ya.resultado) }
    // Lanzar deshace la toma: la fila queda como se leyó (APLICANDO sin dueño).
    if ('error' in motivo) throw motivo.error
    if (!motivo.m) return { marca }
    // I3: ya no procede y no hay efecto → PENDIENTE con su motivo; a medias → sigue APLICANDO sin dueño.
    await regresar(previo.id, marca, estaAMedias(ya), { motivo: motivo.m }, db)
    return { retenido: motivo.m }
  })
  if (d.comoQuedo) return comoQuedo(previo.id)
  if (d.resultado !== undefined) return terminarEnGracia(celular, e, previo, d.resultado, { recuperado: true })
  if (d.marca) return aplicarEnGracia(celular, e, cuerpo, previo, d.marca) // la ejecución va FUERA del candado
  return { status: 202, body: { retenido: true, motivo: d.retenido } }
}

/**
 * 3. Vinculado y activo: lo suyo va por su sesión. «Dada de baja» con las sucursales de CAMPO, como el latido (T7).
 * 4 y 5. Lo que ya no procede no se ejecuta (R2-2): el motivo para retener, o null si se aplica sola.
 */
async function motivoDe(celular: CelularDeCampo, e: Envio, huella: string): Promise<MotivoDeRetencion | null> {
  const sucursales = await sucursalesDeCampoDeLaPersona(celular.staffId, celular.organizationId)
  const dadaDeBaja = sucursales.length === 0
  if (celular.staffIdVinculado && !dadaDeBaja) {
    throw new ConflictError('Este celular sigue vinculado: sube con tu sesión.', 'USA_TU_SESION')
  }
  return motivoParaRetener(
    celular,
    e,
    huella,
    dadaDeBaja,
    sucursales.map(s => s.venueId),
  )
}

/**
 * Una pieza nueva (sin fila): I1 se pregunta ANTES de crearla, y la consulta y la fila que deja van juntas con el candado
 * del celular (I8). Lo que nace PENDIENTE lo protege además I6 en «Descartar».
 */
async function nacer(celular: CelularDeCampo, e: Envio, cuerpo: unknown, huella: string): Promise<{ status: number; body: unknown }> {
  const motivo = await motivoDe(celular, e, huella)

  const nacida = await conElCandadoDelCelular(celular.id, async db => {
    // Otra subida con la misma huella pudo nacer mientras ésta esperaba su turno: entonces contesta ésa.
    const previo = await db.envioRetenidoDeCampo.findUnique({ where: { celularId_huella: { celularId: celular.id, huella } } })
    if (previo) return { previo }
    // T5: el tope va ANTES de crear cualquier fila (también la que se aplica sola y puede acabar PENDIENTE). Con el candado,
    // contar y crear ya no se cruzan entre subidas del mismo celular.
    const porRevisar = await db.envioRetenidoDeCampo.count({
      where: { celularId: celular.id, estado: { in: ['PENDIENTE', 'APLICANDO'] } },
    })
    if (porRevisar >= TOPE_DE_RETENIDOS) {
      throw new ConflictError(
        'Este celular ya tiene demasiados envíos esperando revisión. Se quedan guardados en el celular y se vuelven a mandar cuando tu supervisor los revise.',
        'RETENIDOS_LLENOS',
      )
    }
    const crear = (datos: {
      motivo: MotivoDeRetencion
      estado?: 'APLICANDO' | 'APLICADO'
      updatedAt?: Date
      resultado?: Prisma.InputJsonValue
      resueltoAt?: Date
    }) =>
      db.envioRetenidoDeCampo.create({
        data: {
          organizationId: celular.organizationId,
          celularId: celular.id,
          staffId: celular.staffId,
          venueId: e.venueId,
          tipo: e.tipo,
          huella,
          cuerpoJson: e.cuerpoJson,
          ...datos,
        },
      })

    // I1 al nacer (R3-1), para todos los tipos: lo que ya hizo la ruta normal (respuesta perdida) nace APLICADO y no se
    // ejecuta otra vez; lo que quedó a medias nace APLICANDO sin dueño (no se descarta).
    const ya = await efectoYaHecho(e.tipo, ctxDe(celular, e), cuerpo, new Date(), db)
    if (ya.hecho) {
      const resultado = comoJson(ya.resultado)
      await crear({ motivo: motivo ?? 'APLICADO_EN_GRACIA', estado: 'APLICADO', resultado, resueltoAt: new Date() })
      return { resultado }
    }
    if (motivo) return { retenida: await crear({ motivo, ...(estaAMedias(ya) ? { estado: 'APLICANDO', updatedAt: sinDueno() } : {}) }) }
    // S1: la fila va ANTES que el efecto, ya tomada por esta subida (I2). El efecto se ejecuta FUERA del candado.
    const marca = new Date()
    return { marca, tomada: await crear({ motivo: 'APLICADO_EN_GRACIA', estado: 'APLICANDO', updatedAt: marca }) }
  })

  if (nacida.previo) return contestarPrevio(celular, e, cuerpo, huella, nacida.previo)
  if (nacida.resultado !== undefined) {
    bitacoraDeGracia(celular, e, huella, true)
    return { status: 200, body: { resuelto: 'APLICADO', resultado: nacida.resultado } }
  }
  if (nacida.tomada && nacida.marca) return aplicarEnGracia(celular, e, cuerpo, nacida.tomada, nacida.marca)
  // Nació «no se hizo», y su fila no se veía hasta soltar el candado: la petición normal que terminó mientras tanto pudo
  // correr su gancho sin encontrarla (la variante de R6-1). Ya visible, se vuelve a mirar: o el gancho la ve, o esto ve el efecto.
  const despues = await efectoYaHecho(e.tipo, ctxDe(celular, e), cuerpo, nacida.retenida.createdAt)
  if (despues.hecho) return terminarEnGracia(celular, e, nacida.retenida, comoJson(despues.resultado), { recuperado: true })
  return { status: 202, body: { retenido: true, motivo } }
}

/**
 * I7 · El que aplicó gana, también por la ruta normal (R5-1). Esperar `VENTANA_EN_VUELO_MS` (I6) no prueba que una petición
 * normal admitida antes de desvincular ya terminó (no tiene tope de ejecución). Por eso, cuando una ruta del bloque 0 del
 * celular termina en 2xx, se revisa el retenido de ESE envío: el que ya tiene su efecto queda APLICADO (I4, con
 * CAMPO_RETENIDO_DESCARTE_REVERTIDO si estaba descartado).
 * Arreglo 9 (R8-1, R8-2): ya no se adivina qué filas revisar. `cuerpoJson` es el texto EXACTO que llegó por la ruta normal
 * (`textoDelCuerpo`), así que su huella es la misma que el celular reporta en su latido y que la gracia guardó: UNA consulta por
 * el único `(celularId, huella)` da con la fila, nazca cuando nazca, y nada se recorre dentro de la transacción.
 * Contrato (bloque 2): la petición normal manda como cuerpo exactamente el texto de su huella.
 * ponytail: si el celular manda por la ruta normal un texto distinto al de su huella (otros espacios u orden), el gancho no
 * encuentra la fila; el dinero queda bien (la venta existe) y «Aplicar», «Descartar» o la gracia la corrigen al releer el efecto.
 * I8: con el candado del celular, así nunca ve una decisión a medias ni se la salta. Afuera sólo se mira si hay fila viva (una
 * decisión en curso deja ver la fila como estaba antes de decidir, y una APLICANDO en vuelo puede ser la ejecución cuyo rechazo
 * se está decidiendo); dentro se relee. La única decisión sin fila visible es el nacimiento, y ése vuelve a mirar el efecto al
 * soltar el candado (`nacer`). Sin fila, o ya APLICADO: una consulta y nada más (ni transacción).
 * Devuelve 1 si quedó APLICADO. Lo llama `autenticarSesionDeCampo` al terminar la respuesta.
 */
export async function reconciliarConLaRutaNormal(
  celularId: string,
  venueId: string,
  tipo: TipoDeEnvio,
  cuerpoJson: string,
): Promise<number> {
  const donde = { celularId_huella: { celularId, huella: huellaDelEnvio(tipo, venueId, cuerpoJson) } }
  const vista = await prisma.envioRetenidoDeCampo.findUnique({ where: donde, select: { estado: true } })
  if (!vista || vista.estado === 'APLICADO') return 0
  return conElCandadoDelCelular(celularId, async db => {
    const r = await db.envioRetenidoDeCampo.findUnique({ where: donde })
    // Dentro del candado, una APLICANDO en vuelo es una EJECUCIÓN («Aplicar» o la gracia aplicando; una decisión nunca se ve a
    // medias): llega a APLICADO por su propio efecto (I4) o su rechazo se decide con este mismo candado.
    if (!r || r.estado === 'APLICADO' || enVuelo(r)) return 0
    const ctx = { venueId: r.venueId, orgId: r.organizationId, staffId: r.staffId, celularId: r.celularId }
    const ya = await efectoYaHecho(tipo, ctx, leerJson(r.cuerpoJson), r.createdAt, db)
    if (!ya.hecho) return 0
    return (await marcarHecho(r, { resultado: comoJson(ya.resultado), resueltoPor: null }, r.staffId, db)) ? 1 : 0
  })
}

async function comoQuedo(id: string) {
  const hoy = await prisma.envioRetenidoDeCampo.findUnique({ where: { id } })
  if (!hoy) throw new NotFoundError('No encontramos ese envío.', 'RETENIDO_NO_ENCONTRADO')
  if (enVuelo(hoy)) throw enCurso()
  return desenlaceDelRetenido(hoy)
}

/**
 * El efecto existe (I4): la fila queda APLICADA con su resultado desde cualquier estado (un reintento, aun pasadas las 24 h o
 * tras una baja, recibe lo mismo). Contesta `{ resuelto: APLICADO, resultado }`, o `respuesta` si se da (lo de la ruta).
 */
async function terminarEnGracia(
  celular: CelularDeCampo,
  e: Envio,
  fila: EnvioRetenidoDeCampo,
  resultado: Prisma.InputJsonValue,
  extra: { recuperado?: true; rechazo?: Prisma.InputJsonValue; respuesta?: { status: number; body: unknown } } = {},
): Promise<{ status: number; body: unknown }> {
  const marcada = await marcarHecho(
    fila,
    { resultado, resueltoPor: null, ...(extra.rechazo !== undefined && { rechazo: extra.rechazo }) },
    celular.staffId,
  )
  if (!marcada) return comoQuedo(fila.id) // otro (un supervisor con «Aplicar») la terminó mientras tanto
  bitacoraDeGracia(celular, e, fila.huella, extra.recuperado)
  return extra.respuesta ?? { status: 200, body: { resuelto: 'APLICADO', resultado } }
}

/** Ejecuta la fila que ESTA subida tiene (`marca`). I1 ya se preguntó: con la fila tomada (reanudar) o antes de nacer. */
async function aplicarEnGracia(
  celular: CelularDeCampo,
  e: Envio,
  cuerpo: unknown,
  fila: EnvioRetenidoDeCampo,
  marca: Date,
): Promise<{ status: number; body: unknown }> {
  let r: ResultadoDelEnvio
  try {
    r = await aplicarEnvio(ctxDe(celular, e), e.tipo, cuerpo, fila.createdAt)
  } catch (error) {
    // Lo reintentable se lanza: la fila sigue APLICANDO (no descartable) y se suelta; el siguiente intento la evalúa otra vez.
    await soltar(fila.id, marca)
    throw error
  }
  if (r.tipo === 'APLICADO') {
    const respuesta = { status: r.status, body: { ...(r.body as object), aplicadoEnGracia: true } }
    return terminarEnGracia(celular, e, fila, comoJson(r.body), { respuesta })
  }
  // La custodia aceptada en parte YA tiene efecto: queda APLICADA con las filas fallidas, igual que en «Aplicar».
  const rechazo = comoJson(r.rechazo)
  if (aceptadaEnParte(e.tipo, r)) return terminarEnGracia(celular, e, fila, comoJson(r.rechazo.detalle), { rechazo })
  // I1 + I8: un rechazo no se cree a ciegas (¿el efecto ya ocurrió, p. ej. por la ruta normal?) y se decide con el candado.
  const d = await conElCandadoDelCelular(celular.id, async db => {
    const ya = await efectoYaHecho(e.tipo, ctxDe(celular, e), cuerpo, fila.createdAt, db)
    if (ya.hecho) return { resultado: comoJson(ya.resultado) }
    // U2: la venta quedó a medias: sigue APLICANDO (no descartable) con su rechazo, sin dueño; la termina el reintento o «Aplicar».
    if (estaAMedias(ya)) return { n: await soltar(fila.id, marca, { rechazo }, db), aMedias: true }
    // I3: rechazo definitivo sin efecto: queda por revisar, sólo si sigue siendo suya.
    const { count } = await db.envioRetenidoDeCampo.updateMany({
      where: deQuienLaTomo(fila.id, marca),
      data: { estado: 'PENDIENTE', motivo: 'RECHAZADO', rechazo },
    })
    return { n: count, aMedias: false }
  })
  if (d.resultado !== undefined) return terminarEnGracia(celular, e, fila, d.resultado, { recuperado: true, rechazo })
  if (d.n === 0) return comoQuedo(fila.id)
  return { status: 202, body: d.aMedias ? { retenido: true, motivo: 'RECHAZADO', aMedias: true } : { retenido: true, motivo: 'RECHAZADO' } }
}

/** Una custodia aceptada en parte: el servicio la rechaza (CUSTODIA_INCOMPLETA), pero algunas SIMs sí quedaron aceptadas. */
const aceptadaEnParte = (tipo: string, r: ResultadoDelEnvio) =>
  r.tipo === 'RECHAZADO' && tipo === 'CUSTODIA_ACEPTAR' && (r.rechazo.detalle as any)?.summary?.succeeded > 0

async function motivoParaRetener(
  celular: CelularDeCampo,
  e: { tipo: TipoDeEnvio; venueId: string },
  huella: string,
  dadaDeBaja: boolean,
  sucursales: string[],
): Promise<MotivoDeRetencion | null> {
  if (celular.sinGracia) return 'CELULAR_PERDIDO' // S8: perdido o robado, nada se aplica solo
  if (dadaDeBaja) return 'PERSONA_DADA_DE_BAJA' // A6
  const desde = celular.desvinculadoAt
  if (!desde || Date.now() > desde.getTime() + GRACIA_MS) return 'FUERA_DE_PLAZO'
  // La evidencia no necesita huella: depende de una venta que ya pasó estas reglas y no crea nada por sí sola (R2-4).
  const reportada = celular.huellasPorSubir.includes(huella) && !(celular.huellasReportadasAt && celular.huellasReportadasAt > desde)
  if (e.tipo !== 'EVIDENCIA' && !reportada) return 'NO_REPORTADA'
  if (!sucursales.includes(e.venueId)) return 'SIN_PERMISO'
  for (const permission of permisosDelEnvio(e.tipo)) {
    if (!(await staffHasPermissionInVenue({ staffId: celular.staffId, venueId: e.venueId, permission }))) return 'SIN_PERMISO'
  }
  return null
}

// ------------------------------------------------------------------------------------------------------------------------
// «Por revisar» (el panel)
// ------------------------------------------------------------------------------------------------------------------------

const leerJson = (texto: string): any => {
  try {
    return JSON.parse(texto)
  } catch {
    return null
  }
}

function resumenDe(r: EnvioRetenidoDeCampo, zona: string): string {
  const c = leerJson(r.cuerpoJson)
  if (!c || typeof c !== 'object') return ''
  switch (r.tipo) {
    case 'VENTA':
      return `SIM ${c.serialNumber ?? '?'} · $${Number(c.precioVisto ?? 0).toFixed(2)}`
    case 'ENTRADA':
    case 'SALIDA':
    case 'COMIDA_INICIO':
    case 'COMIDA_FIN': {
      const que = { ENTRADA: 'Entrada', SALIDA: 'Salida', COMIDA_INICIO: 'Inicio de comida', COMIDA_FIN: 'Fin de comida' }[r.tipo]
      const hora = c.ocurrioAt ? new Date(c.ocurrioAt) : r.createdAt
      if (isNaN(hora.getTime())) return que
      const [hhmm, dia, mes] = formatInTimeZone(hora, zona, 'HH:mm|d|M').split('|')
      const MESES = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic']
      return `${que} a las ${hhmm} del ${dia}-${MESES[Number(mes) - 1]}`
    }
    case 'CUSTODIA_ACEPTAR':
      return `SIMs ${(Array.isArray(c.sims) ? c.sims : []).map((s: any) => s?.serialNumber).join(', ')}`
    case 'CUSTODIA_RECHAZAR':
      return `SIM ${c.serialNumber ?? '?'}`
    case 'EVIDENCIA': {
      const n = Array.isArray(c.photoUrls) ? c.photoUrls.length : 0
      return `${n} ${n === 1 ? 'foto' : 'fotos'}`
    }
    default:
      return ''
  }
}

/** El alcance de quien pregunta (el MCP, S3): sólo retenidos de esas sucursales. El panel no lo pasa (toda la org, A7). */
const enElAlcance = (venueIds?: string[]): Prisma.EnvioRetenidoDeCampoWhereInput =>
  venueIds ? { AND: [{ venueId: { in: venueIds } }] } : {}

export async function listarRetenidos(
  organizationId: string,
  f: { staffId?: string; venueId?: string; estado?: EstadoDelRetenido | EstadoDelRetenido[]; page: number; pageSize: number },
  venueIds?: string[],
): Promise<{ items: RetenidoDeCampo[]; total: number }> {
  const estados = f.estado === undefined ? undefined : Array.isArray(f.estado) ? f.estado : [f.estado]
  const where: Prisma.EnvioRetenidoDeCampoWhereInput = {
    organizationId,
    ...(f.staffId && { staffId: f.staffId }),
    ...(f.venueId && { venueId: f.venueId }),
    ...(estados && { estado: { in: estados } }),
    ...enElAlcance(venueIds),
  }
  const [filas, total] = await Promise.all([
    prisma.envioRetenidoDeCampo.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip: (f.page - 1) * f.pageSize,
      take: f.pageSize,
    }),
    prisma.envioRetenidoDeCampo.count({ where }),
  ])
  const [personas, sucursales] = await Promise.all([
    prisma.staff.findMany({
      where: { id: { in: [...new Set(filas.map(x => x.staffId))] } },
      select: { id: true, firstName: true, lastName: true },
      take: f.pageSize, // los de UNA página de retenidos
    }),
    prisma.venue.findMany({
      where: { id: { in: [...new Set(filas.map(x => x.venueId))] } },
      select: { id: true, name: true, timezone: true },
      take: f.pageSize,
    }),
  ])
  const persona = new Map(personas.map(p => [p.id, `${p.firstName ?? ''} ${p.lastName ?? ''}`.trim()]))
  const sucursal = new Map(sucursales.map(v => [v.id, v]))
  return {
    total,
    items: filas.map(r => {
      const rechazo = r.rechazo as { code?: string; message?: string; detalle?: unknown } | null
      const v = sucursal.get(r.venueId)
      return {
        id: r.id,
        staffId: r.staffId,
        nombre: persona.get(r.staffId) ?? '',
        venueId: r.venueId,
        sucursal: v?.name ?? '',
        tipo: r.tipo as TipoDeEnvio,
        motivo: r.motivo as MotivoDeRetencion,
        rechazo: rechazo
          ? {
              code: String(rechazo.code ?? ''),
              message: String(rechazo.message ?? ''),
              ...(rechazo.detalle !== undefined && { detalle: rechazo.detalle }),
            }
          : null,
        resumen: resumenDe(r, v?.timezone ?? 'America/Mexico_City'),
        createdAt: r.createdAt,
        estado: r.estado as EstadoDelRetenido,
      }
    }),
  }
}

const enProceso = () => new ConflictError('Este envío cambió mientras lo revisabas. Vuelve a intentar.', 'RETENIDO_EN_PROCESO')

const noSePudo = (detalle: Record<string, unknown>) =>
  new ValidationError('No se pudo aplicar. Revisa el motivo y vuelve a intentar.', 'NO_SE_PUDO_APLICAR', detalle)

/** Un CAS que no tocó nada: se relee y se contesta según dónde quedó el retenido. */
async function segunComoQuedo(
  p: { retenidoId: string; organizationId: string; accion: 'APLICAR' | 'DESCARTAR'; venueIds?: string[] },
  db: Db = prisma,
) {
  const r = await db.envioRetenidoDeCampo.findFirst({
    where: { id: p.retenidoId, organizationId: p.organizationId, ...enElAlcance(p.venueIds) },
  })
  if (!r) throw new NotFoundError('No encontramos ese envío.', 'RETENIDO_NO_ENCONTRADO')
  if (enVuelo(r)) throw enCurso() // I2
  if (r.estado === 'APLICADO') {
    if (p.accion === 'APLICAR') return { estado: 'APLICADO' as const, resultado: r.resultado, repetida: true }
    throw new ConflictError('Este envío ya se aplicó.', 'YA_APLICADO')
  }
  if (r.estado === 'DESCARTADO') {
    if (p.accion === 'DESCARTAR') return { estado: 'DESCARTADO' as const, repetida: true }
    throw new ConflictError('Este envío ya se descartó.', 'YA_RESUELTO')
  }
  if (p.accion === 'DESCARTAR' && r.estado === 'APLICANDO') throw aMediasError()
  return r // PENDIENTE o APLICANDO sin dueño: «Aplicar» sigue
}

/** APLICAR (R3-5, A6): la sucursal sigue siendo de la organización y la persona está asignada ahí. null: se puede aplicar. */
async function porQueNoSeAplica(r: EnvioRetenidoDeCampo, organizationId: string) {
  const venue = await prisma.venue.findUnique({ where: { id: r.venueId }, select: { organizationId: true } })
  if (venue?.organizationId !== organizationId) return { motivo: 'OTRA_ORGANIZACION' }
  const asignada = (await sucursalesDeLaPersona(r.staffId, organizationId)).some(s => s.venueId === r.venueId)
  if (asignada) return null
  const rechazo = {
    code: 'PERSONA_SIN_ASIGNACION',
    message: 'La persona ya no tiene asignación activa en esa sucursal: reactívala en esa sucursal o descártalo.',
  }
  return { motivo: 'PERSONA_SIN_ASIGNACION', rechazo }
}

/**
 * Lo que `resolverRetenido` encontraría hoy, sin escribir nada: la vista previa del asistente (hz:39ee10e9:D9). Misma búsqueda y mismo
 * alcance, y los rechazos que ya se saben salen aquí, antes de pedir el sí. Lo que cambie después lo decide `resolverRetenido`.
 */
export async function revisarRetenido(p: {
  retenidoId: string
  organizationId: string
  accion: 'APLICAR' | 'DESCARTAR'
  venueIds?: string[]
}) {
  const { organizationId } = p
  const r = await prisma.envioRetenidoDeCampo.findFirst({ where: { id: p.retenidoId, organizationId, ...enElAlcance(p.venueIds) } })
  if (!r) throw new NotFoundError('No encontramos ese envío.', 'RETENIDO_NO_ENCONTRADO')
  if (enVuelo(r)) throw enCurso()
  const aplicar = p.accion === 'APLICAR'
  if (r.estado === 'APLICADO' && !aplicar) throw new ConflictError('Este envío ya se aplicó.', 'YA_APLICADO')
  if (!aplicar && r.estado === 'APLICANDO') throw aMediasError()
  if (!aplicar && r.estado === 'PENDIENTE' && Date.now() - r.createdAt.getTime() < VENTANA_EN_VUELO_MS) throw descarteMuyPronto()

  const tipo = r.tipo as TipoDeEnvio
  const ctx = { venueId: r.venueId, orgId: organizationId, staffId: r.staffId, celularId: r.celularId }
  const cuerpo = leerJson(r.cuerpoJson)
  const mando = contenidoDelEnvio(tipo, cuerpo)
  const ya = await efectoYaHecho(tipo, ctx, cuerpo, r.createdAt)
  const venta = tipo === 'EVIDENCIA' ? await ventaDeLaEvidencia(ctx, cuerpo) : null
  const entrada =
    (tipo === 'SALIDA' || tipo === 'COMIDA_INICIO') && mando
      ? await prisma.timeEntry.findFirst({
          where: {
            staffId: r.staffId,
            venueId: r.venueId,
            ...(mando.timeEntryId ? { id: mando.timeEntryId } : { llaveEntrada: mando.llaveEntrada }),
          },
          select: { id: true, clockInTime: true },
        })
      : null
  // Registrar una checada cierra antes, como «salida olvidada», el turno de otro día que siga abierto.
  const abierto =
    aplicar && !ya.hecho && (tipo === 'ENTRADA' || tipo === 'SALIDA')
      ? await prisma.timeEntry.findFirst({
          where: { staffId: r.staffId, status: { in: ['CLOCKED_IN', 'ON_BREAK'] }, ...(entrada && { id: { not: entrada.id } }) },
          orderBy: { clockInTime: 'asc' },
          select: { clockInTime: true, venueId: true },
        })
      : null
  // La hora de un turno en una sucursal que quien pregunta no puede ver no se dice (Codex dinero r1 B16).
  const fueraDelAlcance = !!abierto && !!p.venueIds && !p.venueIds.includes(abierto.venueId)

  if (!ya.hecho && r.estado !== 'APLICADO') {
    if (r.estado === 'DESCARTADO' && aplicar) throw new ConflictError('Este envío ya se descartó.', 'YA_RESUELTO')
    if (!aplicar && estaAMedias(ya)) throw aMediasError()
    if (aplicar) {
      const noProcede = await porQueNoSeAplica(r, organizationId)
      if (noProcede) throw noSePudo(noProcede)
      const rechazo = !mando
        ? { code: 'CUERPO_INVALIDO', message: 'Lo que mandó el celular no es válido para esta acción.' }
        : tipo === 'EVIDENCIA' && !venta
          ? { code: 'VENTA_PENDIENTE', message: 'La venta de esta evidencia todavía no está completa.' }
          : (tipo === 'SALIDA' || tipo === 'COMIDA_INICIO') && !entrada
            ? { code: 'ENTRADA_NO_ENCONTRADA', message: 'No encontramos esa entrada.' }
            : (venta?.revision?.rechazo ?? null)
      if (rechazo) throw noSePudo({ rechazo })
    }
  }
  const [persona, sucursal] = await Promise.all([
    prisma.staff.findUnique({ where: { id: r.staffId }, select: { firstName: true, lastName: true } }),
    prisma.venue.findUniqueOrThrow({ where: { id: r.venueId }, select: { name: true, timezone: true } }),
  ])
  return {
    id: r.id,
    tipo,
    estado: r.estado as EstadoDelRetenido,
    recibido: r.createdAt,
    persona: `${persona?.firstName ?? ''} ${persona?.lastName ?? ''}`.trim(),
    staffId: r.staffId,
    sucursal,
    mando,
    venta,
    entrada: entrada?.clockInTime ?? null,
    turnoAbierto: fueraDelAlcance ? null : (abierto?.clockInTime ?? null),
    turnoEnOtraSucursal: fueraDelAlcance,
    yaHecho: ya.hecho,
    /** De una respuesta que ya se registró, las SIM de las que no consta (Codex dinero r1 B15). */
    faltan: ((ya.hecho && (ya.resultado as { faltan?: string[] } | null)?.faltan) || []) as string[],
    aMedias: estaAMedias(ya),
  }
}
export type RetenidoRevisado = Awaited<ReturnType<typeof revisarRetenido>>

export async function resolverRetenido(p: {
  retenidoId: string
  organizationId: string
  accion: 'APLICAR' | 'DESCARTAR'
  nota?: string
  porStaffId: string
  /** El alcance de quien resuelve (el MCP, S3): uno de otra sucursal no se encuentra. El panel no lo pasa. */
  venueIds?: string[]
}): Promise<{ estado: 'APLICADO' | 'DESCARTADO'; resultado?: unknown; repetida: boolean; yaEstabaHecho?: true }> {
  const { retenidoId: id, organizationId } = p
  const alcance = enElAlcance(p.venueIds)
  const bitacora = (r: EnvioRetenidoDeCampo, action: string, extra: object = {}) =>
    void logAction({
      staffId: p.porStaffId,
      venueId: r.venueId,
      organizationId,
      action,
      entity: 'EnvioRetenidoDeCampo',
      entityId: r.id,
      data: { tipo: r.tipo, celularId: r.celularId, personaId: r.staffId, nota: p.nota ?? null, ...extra },
    })

  const r = await prisma.envioRetenidoDeCampo.findFirst({ where: { id, organizationId, ...alcance } })
  if (!r) throw new NotFoundError('No encontramos ese envío.', 'RETENIDO_NO_ENCONTRADO')
  if (enVuelo(r)) throw enCurso() // I2: alguien la está aplicando
  if (r.estado === 'APLICADO') {
    if (p.accion === 'APLICAR') return { estado: 'APLICADO', resultado: r.resultado, repetida: true }
    throw new ConflictError('Este envío ya se aplicó.', 'YA_APLICADO')
  }
  const ctx = { venueId: r.venueId, orgId: organizationId, staffId: r.staffId, celularId: r.celularId }
  const cuerpo = leerJson(r.cuerpoJson)
  const tipo = r.tipo as TipoDeEnvio

  // I4: lo aplicado gana sobre cualquier otro estado (también un DESCARTADO en el hueco), con la bitácora.
  const marcarAplicado = async (resultado: Prisma.InputJsonValue, recuperado: boolean, extra: { yaEstabaHecho?: true } = {}) => {
    const datos = { resultado, resueltoPor: p.porStaffId, ...(p.nota !== undefined && { nota: p.nota }) }
    if (!(await marcarHecho(r, datos, p.porStaffId))) {
      // Otro la terminó primero: lo suyo.
      const hoy = await prisma.envioRetenidoDeCampo.findFirst({ where: { id, organizationId } })
      return { estado: 'APLICADO' as const, resultado: hoy?.resultado, repetida: true, ...extra }
    }
    bitacora(r, 'CAMPO_RETENIDO_APLICADO', recuperado ? { recuperado: true, ...(extra.yaEstabaHecho && { alDescartar: true }) } : {})
    return { estado: 'APLICADO' as const, resultado, repetida: false, ...extra }
  }

  const yaEstabaHecho = p.accion === 'DESCARTAR' ? { yaEstabaHecho: true as const } : {}

  // Un DESCARTADO no se toma: sólo lo que pasó lo cambia (I1/I4 escriben APLICADO, nunca «no se hizo»).
  if (r.estado === 'DESCARTADO') {
    const ya = await efectoYaHecho(tipo, ctx, cuerpo, r.createdAt)
    if (ya.hecho) return marcarAplicado(comoJson(ya.resultado), true, yaEstabaHecho)
    if (p.accion === 'DESCARTAR') return { estado: 'DESCARTADO', repetida: true }
    throw new ConflictError('Este envío ya se descartó.', 'YA_RESUELTO')
  }

  // PENDIENTE, o APLICANDO sin dueño.
  if (p.accion === 'DESCARTAR') {
    if (r.estado === 'APLICANDO') throw aMediasError() // sin dueño y sin efecto conocido: «Aplicar» la termina
    // I6 (R4-1): lo que ya venía en camino (una petición normal admitida antes de desvincular) termina antes de descartar.
    if (Date.now() - r.createdAt.getTime() < VENTANA_EN_VUELO_MS) throw descarteMuyPronto()
  }

  // APLICAR: si la persona sigue asignada no depende del efecto: va ANTES del candado (sus consultas no van por la
  // transacción) y sólo cuenta si no hay efecto (recuperar no pide asignación).
  const noProcede = p.accion === 'APLICAR' ? await porQueNoSeAplica(r, organizationId) : null

  // I5 + I8: se TOMA la fila tal como se leyó (CAS exacto: así se sabe en qué estado se tomó) y DESPUÉS se pregunta, todo
  // con el candado del celular: el gancho de la ruta normal nunca ve esta decisión a medias. Lanzar dentro deshace la toma.
  const d = await conElCandadoDelCelular(r.celularId, async db => {
    const marca = await tomar(id, { organizationId, ...alcance, estado: r.estado, updatedAt: r.updatedAt }, db)
    if (!marca) return { otra: await segunComoQuedo(p, db) }
    // I1: lo que pasó manda, antes de descartar o de ejecutar.
    const ya = await efectoYaHecho(tipo, ctx, cuerpo, r.createdAt, db)
    if (ya.hecho) return { resultado: comoJson(ya.resultado) }
    if (p.accion === 'DESCARTAR') {
      if (estaAMedias(ya)) {
        await soltar(id, marca, {}, db) // I1: a medias no se descarta: APLICANDO sin dueño, «Aplicar» la termina
        return { error: aMediasError() }
      }
      const { count } = await db.envioRetenidoDeCampo.updateMany({
        where: deQuienLaTomo(id, marca),
        data: { estado: 'DESCARTADO', resueltoAt: new Date(), resueltoPor: p.porStaffId, nota: p.nota ?? null },
      })
      return count ? { descartada: true as const } : { otra: await segunComoQuedo(p, db) }
    }
    if (noProcede) {
      // S10: el porqué queda en la fila, así «Por revisar» lo dice aunque se recargue. Vuelve como la tomó (I3/I5).
      const conRechazo = noProcede.rechazo ? { rechazo: noProcede.rechazo } : {}
      await regresar(id, marca, r.estado === 'APLICANDO' || estaAMedias(ya), conRechazo, db)
      return { error: noSePudo(noProcede) }
    }
    return { marca }
  })
  if (d.otra) {
    if (!('organizationId' in d.otra)) return d.otra
    throw enProceso() // cambió entre la lectura y el CAS y no quedó resuelto: nunca se decide sin haberlo tomado
  }
  if (d.error) throw d.error
  if (d.resultado !== undefined) return marcarAplicado(d.resultado, true, yaEstabaHecho)
  if (d.descartada) {
    bitacora(r, 'CAMPO_RETENIDO_DESCARTADO')
    return { estado: 'DESCARTADO', repetida: false }
  }
  const { marca } = d

  // Desde aquí ya no se descarta. A nombre de la persona y de SU celular, sin revisar sus permisos (lo autoriza el
  // supervisor), con todas las reglas de los servicios. Lo reintentable se lanza y la fila queda APLICANDO, soltada.
  let res: ResultadoDelEnvio
  try {
    res = await aplicarEnvio(ctx, tipo, cuerpo, r.createdAt)
  } catch (error) {
    await soltar(id, marca)
    throw error
  }
  if (res.tipo === 'APLICADO') return marcarAplicado(comoJson(res.body), false)
  if (aceptadaEnParte(r.tipo, res)) return marcarAplicado(comoJson(res.rechazo.detalle), false)
  // I1 + I8: el rechazo de CUALQUIER intento no se cree a ciegas, y se decide con el candado.
  const rechazo = comoJson(res.rechazo)
  const fin = await conElCandadoDelCelular(r.celularId, async db => {
    const despues = await efectoYaHecho(tipo, ctx, cuerpo, r.createdAt, db)
    if (despues.hecho) return { resultado: comoJson(despues.resultado) }
    // U2: la venta quedó a medias: sigue APLICANDO (no se descarta) con su rechazo, soltada; tocar «Aplicar» otra vez la termina.
    if (estaAMedias(despues)) return { aMedias: await soltar(id, marca, { rechazo }, db) }
    // I3: rechazo definitivo sin efecto: vuelve a PENDIENTE, sólo si sigue siendo suya.
    const vuelta = await db.envioRetenidoDeCampo.updateMany({ where: deQuienLaTomo(id, marca), data: { estado: 'PENDIENTE', rechazo } })
    return { vuelta: vuelta.count }
  })
  if (fin.resultado !== undefined) return marcarAplicado(fin.resultado, true)
  if (fin.aMedias !== undefined) throw noSePudo({ rechazo, aMedias: true })
  if (fin.vuelta === 0) {
    // Otro ya la resolvió (p. ej. APLICADO) o la retomó tras la ventana: se contesta eso, no un falso 422.
    const otra = await segunComoQuedo(p)
    if (!('organizationId' in otra)) return otra
  }
  throw noSePudo({ rechazo })
}
