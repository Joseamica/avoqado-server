/**
 * La comida que marca el promotor en la app de campo (hz:c2377907): una por turno, 45 minutos a lo más, con su ubicación y sin foto.
 *
 * Es un descanso cuyo inicio trae `tope`: si nadie marca el fin, acaba ahí, y no hace falta ningún job. Las horas las calcula
 * `toquesDeDescanso.ts`, como las de cualquier descanso. El SERVIDOR no rechaza una venta por la comida (esa SIM ya se entregó): quien no deja
 * vender es la app. Tampoco mira si el ajuste está prendido: lo que subió ya pasó.
 */
import type { Prisma } from '@prisma/client'
import { ConflictError, NotFoundError, ValidationError } from '@/errors/AppError'
import type { FinDeComidaBody, InicioDeComidaBody } from '@/schemas/tpv/campo.schema'
import { registrarToque, type ToqueNuevo } from '@/services/shared/toquesDeDescanso'
import prisma from '@/utils/prismaClient'
import { candadoDeLaChecada, horaDe, llaveReusada, yaTieneSalida } from './checadaDeCampo.service'

export const TOPE_DE_COMIDA_MS = 45 * 60_000

interface Quien {
  venueId: string
  staffId: string
}

/**
 * Lo que ya quedó guardado con esa llave: `null` = nada; `false` = la usó otra checada. No compara la entrada que nombra: la comida se va sola con
 * el turno de su hora, y la misma llave es el mismo toque.
 */
export async function comidaGuardada(db: Prisma.TransactionClient, q: Quien, v: { llave: string; llaveInicio?: string }) {
  const t = await db.toqueDeDescanso.findUnique({ where: { llave: v.llave } })
  if (!t) return null
  const esEsta = v.llaveInicio ? t.tipo === 'REGRESO' && t.nombra === v.llaveInicio : t.tipo === 'INICIO' && t.tope !== null
  const e = await turnoDe(db, q, v.llaveInicio ?? v.llave)
  return t.staffId === q.staffId && t.venueId === q.venueId && esEsta && e ? { timeEntryId: e.id, hora: t.hora } : false
}

/** El turno donde está el renglón de esa comida. */
const turnoDe = async (db: Prisma.TransactionClient, q: Quien, llaveInicio: string) =>
  (
    await db.timeEntryBreak.findFirst({
      where: { llaveInicio, timeEntry: q },
      select: { timeEntry: { select: { id: true, clockOutTime: true } } },
    })
  )?.timeEntry

/** Lo mismo para las dos: el candado de la persona, y la misma llave contesta lo mismo antes que cualquier otra regla. */
const registrar = <V extends { llave: string; llaveInicio?: string }>(
  q: Quien,
  v: V,
  hacer: (tx: Prisma.TransactionClient) => Promise<{ timeEntryId: string; hora: Date }>,
) =>
  prisma.$transaction(async tx => {
    await candadoDeLaChecada(tx, q.staffId)
    const ya = await comidaGuardada(tx, q, v)
    if (ya === false) throw llaveReusada()
    const { timeEntryId, hora } = ya ?? (await hacer(tx))
    return { timeEntryId, repetida: !!ya, hora: hora.toISOString() }
  })

/** El toque, como lo guarda `registrarToque`. */
function toqueDe(v: InicioDeComidaBody | FinDeComidaBody, ahora: Date) {
  const { hora, origen } = horaDe(v, ahora)
  const { llave, latitude, longitude, accuracy, ubicacionFalsa } = v
  const donde = { latitude, longitude, accuracy, ubicacionFalsa }
  return { llave, hora, horaDelAparato: origen === 'RELOJ_DEL_CELULAR', ...donde } satisfies Partial<ToqueNuevo>
}

/** POST …/checadas/comida/inicio. Nombra su entrada, como la salida. */
export const registrarInicioDeComida = (q: Quien, v: InicioDeComidaBody, ahora = new Date()) =>
  registrar(q, v, async tx => {
    const toque = toqueDe(v, ahora)
    const e = await tx.timeEntry.findFirst({
      where: { ...q, ...(v.timeEntryId ? { id: v.timeEntryId } : { llaveEntrada: v.llaveEntrada }) },
      select: { id: true, clockInTime: true, clockOutTime: true, breaks: { select: { llaveInicio: true } } },
    })
    if (!e) throw new NotFoundError('No encontramos esa entrada.', 'ENTRADA_NO_ENCONTRADA')
    if (toque.hora < e.clockInTime) throw new ValidationError('La comida es antes que la entrada.', 'COMIDA_FUERA_DE_TURNO')
    // Desde su entrada: la que el gerente corrió de un turno anterior a la hora de éste también está aquí, y no es la de este turno.
    const suyas = { llave: { in: e.breaks.flatMap(b => b.llaveInicio ?? []) }, tope: { not: null }, hora: { gte: e.clockInTime } }
    const otra = await tx.toqueDeDescanso.findFirst({ where: { ...q, ...suyas }, select: { id: true } })
    if (otra) throw new ConflictError('Ya registraste tu comida en este turno.', 'COMIDA_YA_REGISTRADA', { timeEntryId: e.id })

    const tope = new Date(+toque.hora + TOPE_DE_COMIDA_MS)
    const r = await registrarToque(tx, q, { ...toque, tipo: 'INICIO', nombra: null, tope })
    // A esa hora ya había salido, o ya estaba en otro turno: no se guarda (el error deshace todo).
    if (r.turno?.id !== e.id) throw yaTieneSalida(e)
    return { timeEntryId: e.id, hora: toque.hora }
  })

/**
 * POST …/checadas/comida/fin. Nombra su inicio. Si a esa hora la comida ya había acabado (llegó a los 45 minutos, o marcó su salida en otro
 * aparato), se guarda la hora real y la comida no cambia: no hay nada que la persona tenga que corregir.
 */
export const registrarFinDeComida = (q: Quien, v: FinDeComidaBody, ahora = new Date()) =>
  registrar(q, v, async tx => {
    const toque = toqueDe(v, ahora)
    const e = (await tx.toqueDeDescanso.findFirst({ where: { ...q, llave: v.llaveInicio, tope: { not: null } }, select: { id: true } }))
      ? await turnoDe(tx, q, v.llaveInicio)
      : null
    if (!e) throw new NotFoundError('No encontramos el inicio de esa comida.', 'COMIDA_NO_ENCONTRADA')
    await registrarToque(tx, q, { ...toque, tipo: 'REGRESO', nombra: v.llaveInicio })
    return { timeEntryId: e.id, hora: toque.hora }
  })
