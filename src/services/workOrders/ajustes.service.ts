/**
 * Ajustes de Encargos: una fila por sucursal (sin fila = apagada) y sus etapas.
 *
 * Guardar toma la fila `FOR UPDATE`; quien va a escoger una etapa o a crear la toma antes `FOR SHARE` con `ajustesParaEscribir`.
 * Así ninguna pieza entra a una etapa que se está archivando.
 */
import { Prisma, type WorkOrderSettings } from '@prisma/client'
import { BadRequestError, ConflictError } from '@/errors/AppError'
import { CLAVES_DEL_SAT_JUNTAS } from '@/schemas/dashboard/workOrder.schema'
import { writeLegacyActivityAuditTx } from '@/services/activityAudit.service'
import { canonicalPhoneE164 } from '@/utils/phone'
import prisma from '@/utils/prismaClient'
import { SIN_CERRAR } from './cuenta'
import { PLANTILLAS } from './plantillas'
import { claveDeCampo, sinRepetir } from './reglas'
import type { AjustesInput, AjustesVista, CampoDeAjustes, Plantilla, TasaDeEncargo } from './tipos'

type Db = Prisma.TransactionClient

const MAX_ETAPAS = 10
const MAX_DATOS = 12

/** Un dato conserva su clave aunque cambie de nombre; el nuevo la estrena aquí. */
function conClaves(campos: AjustesInput['fields']): CampoDeAjustes[] {
  const usadas = new Set(campos.flatMap(c => c.key ?? []))
  return campos.map(({ key, label, visibleToCustomer }) => {
    const clave = key ?? claveDeCampo(label, usadas)
    usadas.add(clave)
    return { key: clave, label, visibleToCustomer }
  })
}

const [GENERAL] = PLANTILLAS
const DE_FABRICA = {
  version: 0,
  enabled: false,
  preset: GENERAL.key,
  itemNoun: GENERAL.itemNoun,
  depositPercent: new Prisma.Decimal(50),
  markupPercent: new Prisma.Decimal(30),
  validityDays: 7,
  ivaTratamiento: 'IVA_16',
  terms: null,
  howToPay: null,
  contactPhone: null,
  satProductKey: null,
  satUnitKey: null,
  fields: conClaves(GENERAL.fields),
}

/** Las vivas, en su orden. */
export const etapasVivas = (db: Db, venueId: string) =>
  db.workOrderStage.findMany({ where: { venueId, archivedAt: null }, orderBy: [{ position: 'asc' }, { id: 'asc' }], take: MAX_ETAPAS })

/** Con la ganancia puesta: quien la llama la tapa si la persona no puede ver costos. */
async function leer(db: Db, venueId: string): Promise<AjustesVista> {
  // La fila va primero: si alguien guarda en medio, sale la versión vieja y el siguiente guardado recibe 409.
  const fila = await db.workOrderSettings.findUnique({ where: { venueId } })
  const [etapas, vivo] = await Promise.all([
    etapasVivas(db, venueId),
    db.workOrder.findFirst({
      where: { venueId, OR: [{ status: { in: ['QUOTED', 'ACCEPTED'] } }, { status: 'DELIVERED', orders: { some: SIN_CERRAR } }] },
      select: { id: true },
    }),
  ])
  const piezas = await db.workOrderItem.groupBy({
    by: ['stageId'],
    where: {
      stageId: { in: etapas.map(e => e.id) },
      addedAt: { not: null },
      removedAt: null,
      readyAt: null,
      workOrder: { venueId, status: 'ACCEPTED' },
    },
    _count: true,
  })
  const a = fila ?? DE_FABRICA
  return {
    configured: fila !== null,
    enabled: a.enabled,
    hasLive: vivo !== null,
    version: a.version,
    preset: a.preset as Plantilla['key'],
    itemNoun: a.itemNoun,
    depositPercent: a.depositPercent.toNumber(),
    markupPercent: a.markupPercent.toNumber(),
    validityDays: a.validityDays,
    ivaTratamiento: a.ivaTratamiento as TasaDeEncargo,
    terms: a.terms,
    howToPay: a.howToPay,
    contactPhone: a.contactPhone,
    satProductKey: a.satProductKey,
    satUnitKey: a.satUnitKey,
    fields: a.fields as unknown as CampoDeAjustes[],
    stages: etapas.map(({ id, name, position }) => ({ id, name, position, pieces: piezas.find(p => p.stageId === id)?._count ?? 0 })),
    presets: [...PLANTILLAS],
  }
}

const paraVer = (ajustes: AjustesVista, verCostos: boolean): AjustesVista => (verCostos ? ajustes : { ...ajustes, markupPercent: null })

export async function leerAjustes(venueId: string, { verCostos }: { verCostos: boolean }): Promise<AjustesVista> {
  return paraVer(await leer(prisma, venueId), verCostos)
}

/** La fila de ajustes tomada `FOR SHARE`, o `null` si la sucursal nunca los guardó. */
export async function ajustesParaEscribir(tx: Db, venueId: string): Promise<WorkOrderSettings | null> {
  const tomada = await tx.$queryRaw<unknown[]>`SELECT 1 FROM "WorkOrderSettings" WHERE "venueId" = ${venueId} FOR SHARE`
  return tomada.length > 0 ? tx.workOrderSettings.findUnique({ where: { venueId } }) : null
}

const comparable = (nombre: string) =>
  nombre
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()

/** Los nombres de lo que cambió, para la bitácora: nunca sus valores (la ganancia es privada). */
function loQueCambio(antes: AjustesVista, despues: AjustesVista): string[] {
  const { configured: _c, hasLive: _h, version: _v, presets: _p, ...editables } = despues
  const valor = (a: AjustesVista, campo: keyof typeof editables) =>
    JSON.stringify(campo === 'stages' ? a.stages.map(e => [e.id, e.name]) : a[campo])
  return (Object.keys(editables) as (keyof typeof editables)[]).filter(campo => valor(antes, campo) !== valor(despues, campo))
}

export async function guardarAjustes(
  venueId: string,
  input: AjustesInput,
  actor: { staffId: string; verCostos: boolean },
): Promise<AjustesVista> {
  if (input.stages.length > MAX_ETAPAS) throw new BadRequestError(`Puedes tener hasta ${MAX_ETAPAS} etapas.`)
  if (input.fields.length > MAX_DATOS) throw new BadRequestError(`Puedes pedir hasta ${MAX_DATOS} datos.`)
  if (!sinRepetir(input.stages.map(e => comparable(e.name)))) throw new BadRequestError('Hay dos etapas con el mismo nombre.')
  const contactPhone = input.contactPhone ? canonicalPhoneE164(input.contactPhone) : null
  if (input.contactPhone && !contactPhone) throw new BadRequestError('Escribe un teléfono de 10 dígitos.')
  if (!input.satProductKey !== !input.satUnitKey) throw new BadRequestError(CLAVES_DEL_SAT_JUNTAS)

  return prisma.$transaction(async tx => {
    // El candado cubre el primer guardado, cuando todavía no hay fila que tomar.
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`work-order-settings:${venueId}`}, 0))::text`
    await tx.$queryRaw`SELECT 1 FROM "WorkOrderSettings" WHERE "venueId" = ${venueId} FOR UPDATE`
    const antes = await leer(tx, venueId)
    if (antes.version !== input.expectedVersion)
      throw new ConflictError('Alguien más cambió esta configuración. Recarga la página.', 'WORK_ORDER_SETTINGS_CHANGED')
    if (input.stages.length === 0 && (input.enabled || antes.hasLive)) throw new BadRequestError('Deja al menos una etapa.')

    const etapas = input.stages.flatMap(e => e.id ?? [])
    if (!sinRepetir(etapas) || etapas.some(id => !antes.stages.some(e => e.id === id)))
      throw new BadRequestError('Una de las etapas ya no existe. Recarga la página.')
    const claves = input.fields.flatMap(c => c.key ?? [])
    if (!sinRepetir(claves) || claves.some(key => !antes.fields.some(c => c.key === key)))
      throw new BadRequestError('Uno de los datos ya no existe. Recarga la página.')

    const datos = {
      enabled: input.enabled,
      preset: input.preset,
      itemNoun: input.itemNoun,
      depositPercent: new Prisma.Decimal(input.depositPercent),
      ...(actor.verCostos && input.markupPercent !== undefined ? { markupPercent: new Prisma.Decimal(input.markupPercent) } : {}),
      validityDays: input.validityDays,
      ivaTratamiento: input.ivaTratamiento,
      terms: input.terms,
      howToPay: input.howToPay,
      contactPhone,
      satProductKey: input.satProductKey,
      satUnitKey: input.satUnitKey,
      fields: conClaves(input.fields) as unknown as Prisma.InputJsonValue,
    }
    const { id } = await tx.workOrderSettings.upsert({
      where: { venueId },
      create: { venueId, markupPercent: DE_FABRICA.markupPercent, ...datos },
      update: { ...datos, version: { increment: 1 } },
      select: { id: true },
    })
    await tx.workOrderStage.updateMany({
      where: { venueId, archivedAt: null, id: { notIn: etapas } },
      data: { archivedAt: new Date() },
    })
    for (const [position, etapa] of input.stages.entries()) {
      if (etapa.id) await tx.workOrderStage.update({ where: { id: etapa.id, venueId }, data: { name: etapa.name, position } })
      else await tx.workOrderStage.create({ data: { venueId, name: etapa.name, position } })
    }

    const despues = await leer(tx, venueId)
    const cambios = loQueCambio(antes, despues)
    if (cambios.length > 0)
      await writeLegacyActivityAuditTx(tx, {
        staffId: actor.staffId,
        venueId,
        action: 'WORK_ORDER_SETTINGS_UPDATED',
        entity: 'WorkOrderSettings',
        entityId: id,
        data: { cambios },
      })
    return paraVer(despues, actor.verCostos)
  })
}
