import { Prisma } from '@prisma/client'
import logger from '@/config/logger'
import AppError from '@/errors/AppError'
import { writeLegacyActivityAuditTx } from '@/services/activityAudit.service'
import { otrasClases } from '@/services/credits/coberturaDelSaldo'
import { candadoDelTelefono } from '@/services/customers/candadoDelTelefono'
import { exigirClienteVivo } from '@/services/customers/clienteVivo'
import { grantPackInTx } from '@/services/mobile/creditPack.mobile.service'
import { backfillLegacyReferralCodes } from '@/services/referrals/referralProgram.service'
import { canonicalPhoneE164 } from '@/utils/phone'
import prisma from '@/utils/prismaClient'
import { isDatabaseUnavailableError, withDeadlockRetry, type TxConReintento } from '@/utils/serializableRetry'
import { assertVenueSalesEnabledInTx } from '@/utils/ventasApagadas'
import { paraLaPantalla, revisarRenglones, type Aviso, type Decision, type RenglonPedido, type RenglonRevisado } from './revisarRenglones'

/** El renglón, con lo que se vio en la vista previa y los avisos que quien importa aceptó con su palomita. */
export type RenglonConfirmado = RenglonPedido & { huella: string; aceptados: Aviso[] }

export type Resultado = {
  fila: number
  resultado: 'IMPORTADA' | 'YA_ESTABA' | 'CAMBIO' | 'ERROR'
  error?: string
  /** CAMBIO: lo que se ve ahora, para volver a preguntar. */
  ahora?: RenglonRevisado
}

type Quien = { staffId: string; origen: 'PANEL' | 'MCP' }

/** `sinContacto` (hz:e255fb63:D1): quien importa no ve teléfonos ni correos: los avisos no le dicen el que ya está en otra ficha. */
type Opciones = { sinContacto?: boolean }

export async function previsualizar(venueId: string, renglones: RenglonPedido[], opciones: Opciones = {}): Promise<RenglonRevisado[]> {
  const revisados = (await revisarRenglones(prisma, venueId, renglones)).map(paraLaPantalla)
  return opciones.sinContacto ? revisados.map(sinDecirElContacto) : revisados
}

const HABLAN_DE_OTRA_FICHA: readonly Aviso[] = ['MISMO_NOMBRE', 'OTROS_DATOS']
const callar = (texto: string) => texto.replace(/[^\s@«»()]+@[^\s@«»()]+\.[^\s@«»()]+|\+?\d(?:[\s().-]*\d){9,}/g, '(oculto)')

function sinDecirElContacto(r: RenglonRevisado): RenglonRevisado {
  return {
    ...r,
    ...(r.error ? { error: callar(r.error) } : {}),
    avisos: r.avisos.map(a => (HABLAN_DE_OTRA_FICHA.includes(a.codigo) ? { ...a, texto: callar(a.texto) } : a)),
  }
}

/**
 * Guarda cada persona con todos sus renglones en UNA transacción: o entra completa, o no entra nada de ella y las demás siguen. Repetir la petición es
 * seguro (la compra se reconoce por lo que dice el Excel). No es una venta: no cobra, no suma a lo gastado y no manda correos ni WhatsApp.
 */
export async function importarClientas(
  venueId: string,
  renglones: RenglonConfirmado[],
  quien: Quien,
  opciones: Opciones = {},
): Promise<Resultado[]> {
  const asignacion = await prisma.staffVenue.findUnique({
    where: { staffId_venueId: { staffId: quien.staffId, venueId } },
    select: { id: true },
  })
  const personas = new Map<string, RenglonConfirmado[]>()
  for (const r of renglones) {
    const llave = canonicalPhoneE164(r.telefono) ?? `fila:${r.fila}`
    personas.set(llave, [...(personas.get(llave) ?? []), r])
  }

  const resultados = new Map<number, Resultado>()
  const nuevas: string[] = []
  for (const suyos of personas.values()) {
    const guardar = () =>
      withDeadlockRetry(tx => guardarPersona(tx, venueId, suyos, quien, asignacion?.id ?? null), {
        etiqueta: 'importarClientas',
        timeout: 15_000,
      })
    try {
      // Otro camino creó a la misma persona (o la misma compra) en ese instante: la segunda vuelta ya la encuentra.
      const guardado = await guardar().catch(e => (esRepetido(e) ? guardar() : Promise.reject(e)))
      for (const r of guardado.resultados) resultados.set(r.fila, r)
      if (guardado.nueva) nuevas.push(guardado.nueva)
    } catch (e) {
      if (isDatabaseUnavailableError(e)) throw e
      logger.error('[importar clientas] no se pudo guardar una persona', { venueId, filas: suyos.map(r => r.fila), error: e })
      const error = e instanceof AppError && e.statusCode < 500 ? e.message : 'No se pudo guardar; vuelve a intentar'
      for (const { fila } of suyos) resultados.set(fila, { fila, resultado: 'ERROR', error })
    }
  }
  if (nuevas.length > 0) await darCodigosDeReferido(venueId, nuevas)
  return renglones.map(({ fila }) => {
    const r = resultados.get(fila)!
    if (!opciones.sinContacto) return r
    return { ...r, ...(r.error ? { error: callar(r.error) } : {}), ...(r.ahora ? { ahora: sinDecirElContacto(r.ahora) } : {}) }
  })
}

const esRepetido = (e: unknown) => e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002'

async function guardarPersona(
  tx: TxConReintento,
  venueId: string,
  suyos: RenglonConfirmado[],
  quien: Quien,
  asignacionId: string | null,
): Promise<{ resultados: Resultado[]; nueva?: string }> {
  await candadoDelTelefono(tx, venueId, suyos[0].telefono)
  const decisiones = await revisarRenglones(tx, venueId, suyos)
  const pendientes = decisiones.filter(d => d.estado !== 'YA_ESTABA')
  const pedido = new Map(suyos.map(r => [r.fila, r]))
  const comoSeVio = (d: Decision) => {
    const { huella, aceptados } = pedido.get(d.fila)!
    return d.estado !== 'ERROR' && d.huella === huella && d.avisos.every(a => aceptados.includes(a.codigo))
  }
  const seGuarda = pendientes.every(comoSeVio)
  const resultados = decisiones.map((d): Resultado => {
    if (d.estado === 'YA_ESTABA') return { fila: d.fila, resultado: 'YA_ESTABA' }
    if (d.estado === 'ERROR') return { fila: d.fila, resultado: 'ERROR', error: d.error }
    return seGuarda ? { fila: d.fila, resultado: 'IMPORTADA' } : { fila: d.fila, resultado: 'CAMBIO', ahora: paraLaPantalla(d) }
  })
  if (!seGuarda || pendientes.length === 0) return { resultados }

  const conPaquete = pendientes.filter(d => d.compra)
  if (conPaquete.length > 0) await assertVenueSalesEnabledInTx(tx, venueId)

  const { customerId: existente } = pendientes[0]
  if (existente) await exigirClienteVivo(tx, venueId, existente)
  const customerId = existente ?? (await crearFicha(tx, venueId, pendientes, pedido, quien))

  for (const d of conPaquete) {
    const compra = await grantPackInTx(tx, {
      pack: { ...d.pack!, items: d.pack!.items.map(i => ({ ...i, alsoProductIds: otrasClases(i) })) },
      venueId,
      customerId,
      staffId: asignacionId,
      amountPaid: new Prisma.Decimal(0),
      deliveryKey: d.llave,
      note: ['Traído de otro sistema', d.nota].filter(Boolean).join(' · '),
      countSpend: false,
      topeSoloAviso: true,
      traido: d.compra!,
    })
    await writeLegacyActivityAuditTx(tx, {
      staffId: quien.staffId,
      venueId,
      action: 'CREDIT_PACK_IMPORTED',
      entity: 'CreditPackPurchase',
      entityId: compra.id,
      // `productTypes` sólo sirve para elegir la palabra en pantalla (hz:05efe1a4:D2): la bitácora guarda lo de siempre.
      data: { origen: quien.origen, customerId, ...d.paquete!, productTypes: undefined, avisosAceptados: d.avisos.map(a => a.codigo) },
    })
  }
  return { resultados, ...(existente ? {} : { nueva: customerId }) }
}

async function crearFicha(
  tx: TxConReintento,
  venueId: string,
  pendientes: Decision[],
  pedido: Map<number, RenglonConfirmado>,
  quien: Quien,
): Promise<string> {
  const [{ fila, persona }] = pendientes
  const { nombre, apellidos } = pedido.get(fila)!
  const email = pendientes.find(d => d.correo)?.correo ?? null
  const { id } = await tx.customer.create({
    data: { venueId, firstName: nombre.trim(), lastName: apellidos?.trim() || null, phone: persona, email },
    select: { id: true },
  })
  await writeLegacyActivityAuditTx(tx, {
    staffId: quien.staffId,
    venueId,
    action: 'CUSTOMER_CREATED',
    entity: 'Customer',
    entityId: id,
    data: { email, phone: persona, source: 'IMPORT', origen: quien.origen },
  })
  return id
}

/** Como en el alta normal, sin el correo de bienvenida. Si falla, «Activar código ahora» lo recupera. */
async function darCodigosDeReferido(venueId: string, ids: string[]) {
  try {
    const cfg = await prisma.referralProgramConfig.findUnique({
      where: { venueId },
      select: { active: true, codePrefix: true, venue: { select: { slug: true } } },
    })
    if (cfg?.active) await backfillLegacyReferralCodes(venueId, cfg.codePrefix ?? cfg.venue.slug, ids)
  } catch (error) {
    logger.error('[importar clientas] sin código de referido', { venueId, clientas: ids.length, error })
  }
}
