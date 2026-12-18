/**
 * Planes libres C6-1: «Confirmar» un aviso de pago (`confirmarIntento`). Lo que se decide en el servicio, sin la base: los 400 de
 * antes de escribir, el estreno, el orden de las negativas de `revisar`, cómo se traducen los rechazos de Stripe, el correo después del
 * commit y la respuesta perdida sin candados ni correo. `cambiarElPlan` (C1) se simula corriendo `revisar` y `escribir` con la base
 * falsa; el dinero de verdad (CAS, carreras, el prepago, los casos) se prueba en `confirmar.integration.test.ts`.
 */
import { prismaMock } from '@tests/__helpers__/setup'

jest.mock('@/services/stripe.service', () => ({ ...jest.requireActual('@/services/stripe.service'), stripe: {} }))
jest.mock('stripe')
jest.mock('@/services/privateStorage.service', () => ({ PRIVATE_PREFIX: 'private', signPrivateFileUrl: jest.fn() }))
jest.mock('@/services/superadmin/platformSettings.service', () => ({ getDestinatariosDelAlta: jest.fn() }))
jest.mock('@/services/planesLibres/sinPlanQueStripeCobre', () => ({ stripeCobraUnPlan: jest.fn() }))
jest.mock('@/services/email.service', () => ({
  __esModule: true,
  default: { sendPagoConfirmadoEmail: jest.fn(), sendPagoNoLlegoEmail: jest.fn() },
}))
jest.mock('@/services/activityAudit.service', () => ({ writeLegacyActivityAuditTx: jest.fn().mockResolvedValue(undefined) }))
jest.mock('@/services/access/planNotification.service', () => ({ resolvePlanNotificationTarget: jest.fn() }))
jest.mock('@/services/planesLibres/cortesia.service', () => ({ cambiarElPlan: jest.fn() }))
// Ola 6b: «No llegó» toma el candado de obligaciones con la función real (sus esperas y su 409); sólo se simula `planQueManda`.
jest.mock('@/services/planesLibres/planQueManda', () => ({
  ...jest.requireActual('@/services/planesLibres/planQueManda'),
  planQueManda: jest.fn(),
}))
jest.mock('@/services/planesLibres/contratoLocal.service', () => ({ crearContratoLocal: jest.fn(), terminarContratoLocal: jest.fn() }))
jest.mock('@/services/depositos/depositos.service', () => ({
  ...jest.requireActual('@/services/depositos/depositos.service'),
  registroEstrenado: jest.fn(),
  bancoDeAvoqado: jest.fn(),
  registrarAbono: jest.fn(),
  porQueNoSePuede: jest.fn(),
  darDestino: jest.fn(),
}))
jest.mock('@/services/planesLibres/pagoManual/cotizacion', () => ({
  ...jest.requireActual('@/services/planesLibres/pagoManual/cotizacion'),
  finPagado: jest.fn(),
  otroPrepagoVivo: jest.fn(),
}))
jest.mock('@/services/planesLibres/pagoManual/avisosDePago.service', () => ({
  ...jest.requireActual('@/services/planesLibres/pagoManual/avisosDePago.service'),
  intentosDelAviso: jest.fn(),
}))
// Codex b1d r5 #2 y r6 #3: el aviso del día que registra «No llegó» dentro de su transacción.
jest.mock('@/services/planesLibres/avisosDelPlan.service', () => ({ registrarAvisoDelDia: jest.fn().mockResolvedValue(undefined) }))

import { ConflictError, ServiceUnavailableError } from '@/errors/AppError'
import { resolvePlanNotificationTarget } from '@/services/access/planNotification.service'
import { writeLegacyActivityAuditTx } from '@/services/activityAudit.service'
import {
  bancoDeAvoqado,
  ConflictoConCaso,
  darDestino,
  porQueNoSePuede,
  registrarAbono,
  registroEstrenado,
} from '@/services/depositos/depositos.service'
import emailService from '@/services/email.service'
import * as abrirCasosMod from '@/services/moneyCases/abrirCasos'
import { crearContratoLocal, terminarContratoLocal } from '@/services/planesLibres/contratoLocal.service'
import { cambiarElPlan } from '@/services/planesLibres/cortesia.service'
import { registrarAvisoDelDia } from '@/services/planesLibres/avisosDelPlan.service'
import { intentosDelAviso } from '@/services/planesLibres/pagoManual/avisosDePago.service'
import {
  confirmarIntento,
  devolverAviso,
  marcarNoLlego,
  MENSAJE_CONFIRMAR_CON_SUELTA,
  MENSAJE_CONFIRMAR_CON_TARJETA,
  type Confirmacion,
} from '@/services/planesLibres/pagoManual/confirmar.service'
import { finPagado, otroPrepagoVivo, type Cotizacion } from '@/services/planesLibres/pagoManual/cotizacion'
import { MENSAJE_CONFIRMAR_CON_TARJETA as DE_C4 } from '@/services/planesLibres/pagoManual/intentos.service'
import { planQueManda } from '@/services/planesLibres/planQueManda'

const VENUE = 'cvenue000000000000000000a'
const OTRO = 'cvenue000000000000000000b'
const STAFF = 'cstaff000000000000000000a'
const INTENTO = 'cintento00000000000000001'
const ABONO = 'cdeposito0000000000000001'
const COMPROBANTE = 'ccomprobante0000000000001'
const AHORA = new Date('2027-01-10T18:00:00.000Z')
const DIA = 86_400_000

const cotizacion = (o: Partial<Cotizacion> = {}): Cotizacion => ({
  motivo: 'NUEVO',
  planId: 'BASICO_2',
  planName: 'Básico',
  ofertaNumero: 7,
  fuente: 'OFERTA_VIGENTE',
  featureCodes: ['LOYALTY_PROGRAM', 'RESERVATIONS'],
  seatCap: 3,
  opcion: 'MES',
  cambio: null,
  importeCents: 49900,
  cotizadaEn: '2027-01-04T18:00:00.000Z',
  ...o,
})
const intento = (o: Record<string, unknown> = {}) => ({
  id: INTENTO,
  venueId: VENUE,
  folio: 'AVQ-7K2M9Q',
  motivo: 'NUEVO',
  estado: 'AVISADO',
  cotizacion: cotizacion(),
  importeCents: 49900,
  origenContratoId: null,
  keepStaffVenueIds: ['csv00000000000000000keep1'],
  ligadoAId: null,
  revision: 2,
  creadoPorId: 'cstaff00000000000000duena',
  contratoId: null,
  cerradoPorId: null,
  cerradoEn: null,
  ...o,
})
const abono = (o: Record<string, unknown> = {}) => ({
  id: ABONO,
  venueId: VENUE,
  bancoEmisor: '40012',
  fechaOperacion: new Date('2026-12-14T00:00:00.000Z'),
  clave: 'ABC123',
  montoCents: 49900,
  destino: 'SIN_APLICAR',
  intentoId: null,
  revision: 1,
  ...o,
})
const confirmacion = (o: Partial<Confirmacion> = {}): Confirmacion => ({
  revision: 2,
  deposito: { bancoEmisor: '40012', fechaOperacion: '2026-12-14', clave: 'ABC123', montoCents: 49900 },
  mismoAbono: [COMPROBANTE],
  ...o,
})

/** `cambiarElPlan` de mentiras: corre `revisar` y `escribir` con la base falsa, como el de C1 pero sin candados ni Stripe. */
let errorDeStripe: Error | null = null
let llamadasAStripe = 0
function cambiarElPlanFalso() {
  ;(cambiarElPlan as jest.Mock).mockImplementation(async (_venueId, revisar, escribir) => {
    const revisado = await revisar(prismaMock)
    if (revisado.daCobertura) {
      llamadasAStripe++
      if (errorDeStripe) throw errorDeStripe
    }
    const { resultado, auditar } = await escribir(prismaMock, AHORA, 3, revisado)
    await auditar(3)
    return resultado
  })
}

const modelo = () =>
  Object.fromEntries(
    ['findUnique', 'findUniqueOrThrow', 'findFirst', 'findMany', 'count', 'create', 'update', 'updateMany'].map(m => [m, jest.fn()]),
  )

beforeEach(() => {
  // Los modelos de planes libres no vienen en el prismaMock común.
  const p = prismaMock as Record<string, unknown>
  for (const m of ['intentoDePago', 'depositoRecibido', 'comprobanteDePago', 'contratoLocal', 'hybridContract']) p[m] = modelo()
  errorDeStripe = null
  llamadasAStripe = 0
  cambiarElPlanFalso()
  ;(registroEstrenado as jest.Mock).mockResolvedValue({ estrenadoEn: new Date('2026-12-01T00:00:00.000Z') })
  prismaMock.$transaction.mockImplementation((cb: (tx: unknown) => unknown) => cb(prismaMock))
  prismaMock.$queryRaw.mockResolvedValue([{ id: INTENTO }])
  prismaMock.intentoDePago.findUnique.mockResolvedValue(intento())
  prismaMock.intentoDePago.findUniqueOrThrow.mockResolvedValue(intento())
  prismaMock.intentoDePago.updateMany.mockResolvedValue({ count: 1 })
  prismaMock.intentoDePago.update.mockImplementation(({ data }: { data: object }) =>
    Promise.resolve(intento({ estado: 'CONFIRMADO', ...data })),
  )
  prismaMock.depositoRecibido.findUnique.mockResolvedValue(null)
  prismaMock.depositoRecibido.findUniqueOrThrow.mockResolvedValue(abono())
  prismaMock.comprobanteDePago.findMany.mockResolvedValue([{ id: COMPROBANTE, montoCents: 49900 }])
  prismaMock.comprobanteDePago.count.mockResolvedValue(0)
  prismaMock.comprobanteDePago.updateMany.mockResolvedValue({ count: 0 })
  prismaMock.venue.findUnique.mockResolvedValue({ slug: 'tienda-centro', timezone: 'America/Mexico_City' })
  ;(registrarAbono as jest.Mock).mockResolvedValue(abono())
  ;(porQueNoSePuede as jest.Mock).mockResolvedValue(null)
  ;(darDestino as jest.Mock).mockResolvedValue(abono({ destino: 'PLAN', intentoId: INTENTO }))
  ;(intentosDelAviso as jest.Mock).mockResolvedValue([INTENTO])
  ;(finPagado as jest.Mock).mockResolvedValue(null)
  ;(otroPrepagoVivo as jest.Mock).mockResolvedValue(null)
  ;(crearContratoLocal as jest.Mock).mockImplementation(c =>
    Promise.resolve({ id: 'ccontrato0000000000000001', ...c, revision: 1, endedAt: null }),
  )
  ;(resolvePlanNotificationTarget as jest.Mock).mockResolvedValue({
    email: 'duena@example.com',
    locale: 'es',
    venueName: 'Tienda Centro',
    ownerName: 'Dueña',
  })
  ;(emailService.sendPagoConfirmadoEmail as jest.Mock).mockResolvedValue(true)
  ;(emailService.sendPagoNoLlegoEmail as jest.Mock).mockResolvedValue(true)
  ;(bancoDeAvoqado as jest.Mock).mockReturnValue('40012')
  prismaMock.depositoRecibido.findFirst.mockResolvedValue(null)
  prismaMock.cobroAlVencer.updateMany.mockResolvedValue({ count: 0 })
})

describe('confirmarIntento · antes de escribir', () => {
  it('sin estreno: 409 REGISTRO_SIN_ESTRENO (fallo #7) y no registra nada', async () => {
    ;(registroEstrenado as jest.Mock).mockResolvedValue(null)
    await expect(confirmarIntento(INTENTO, STAFF, confirmacion())).rejects.toMatchObject({
      statusCode: 409,
      code: 'REGISTRO_SIN_ESTRENO',
      message: 'Esto se abre al publicar la primera oferta v2',
    })
    expect(registrarAbono).not.toHaveBeenCalled()
    expect(cambiarElPlan).not.toHaveBeenCalled()
  })

  it('sin un comprobante marcado: 400 FALTA_MARCAR_EL_ABONO, sin registrar el abono', async () => {
    await expect(confirmarIntento(INTENTO, STAFF, confirmacion({ mismoAbono: [] }))).rejects.toMatchObject({
      statusCode: 400,
      code: 'FALTA_MARCAR_EL_ABONO',
      message: 'Marca qué comprobante es de este abono',
    })
    expect(registrarAbono).not.toHaveBeenCalled()
  })

  it('(Codex C r7 #2) diferencia sin motivo: 400 FALTA_MOTIVO después de revisar el destino (el abono ya quedó registrado), sin Stripe ni escritura; con el abono en OTRO destino, ese 409 con su caso', async () => {
    const aceptarDiferencia = { cotizadoCents: 49900, recibidoCents: 50000, motivo: '   ' }
    await expect(confirmarIntento(INTENTO, STAFF, confirmacion({ aceptarDiferencia }))).rejects.toMatchObject({
      statusCode: 400,
      code: 'FALTA_MOTIVO',
    })
    expect(registrarAbono).toHaveBeenCalledTimes(1)
    expect(llamadasAStripe).toBe(0)
    expect(darDestino).not.toHaveBeenCalled()

    const caso = { category: 'SPEI_DESTINO_EN_CONFLICTO', key: `spei-destino-en-conflicto:${ABONO}:${INTENTO}`, venueId: OTRO }
    ;(porQueNoSePuede as jest.Mock).mockResolvedValue(
      new ConflictoConCaso('Este depósito ya se aplicó a Otra el 14-dic', 'DEPOSITO_YA_APLICADO', caso as any),
    )
    const abrir = jest.spyOn(abrirCasosMod, 'abrirCasos').mockResolvedValueOnce(1)
    await expect(confirmarIntento(INTENTO, STAFF, confirmacion({ aceptarDiferencia }))).rejects.toMatchObject({
      code: 'DEPOSITO_YA_APLICADO',
    })
    expect(abrir).toHaveBeenCalledWith(prismaMock, [caso])
    abrir.mockRestore()
  })

  it('un SPEI mal escrito: el 400 de C2 (normalizarDeposito), sin registrar el abono', async () => {
    const deposito = { bancoEmisor: '40012', fechaOperacion: '2026-12-14', clave: 'ABC123', montoCents: 0 }
    await expect(confirmarIntento(INTENTO, STAFF, confirmacion({ deposito }))).rejects.toMatchObject({ statusCode: 400 })
    expect(registrarAbono).not.toHaveBeenCalled()
  })

  it('un aviso que no existe: 404 AVISO_NO_ENCONTRADO', async () => {
    prismaMock.intentoDePago.findUnique.mockResolvedValue(null)
    await expect(confirmarIntento(INTENTO, STAFF, confirmacion())).rejects.toMatchObject({
      statusCode: 404,
      code: 'AVISO_NO_ENCONTRADO',
    })
  })
})

describe('confirmarIntento · registrar el abono (r9, familia A)', () => {
  it('aviso AVISADO: registra el abono ligado a ESE aviso, con el SPEI normalizado, antes de los candados del plan', async () => {
    await confirmarIntento(INTENTO, STAFF, confirmacion())
    expect(registrarAbono).toHaveBeenCalledWith(
      prismaMock,
      { bancoEmisor: '40012', fechaOperacion: new Date('2026-12-14T00:00:00.000Z'), clave: 'ABC123', montoCents: 49900 },
      { venueId: VENUE, staffId: STAFF, registradoEnIntentoId: INTENTO },
    )
    expect((registrarAbono as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan((cambiarElPlan as jest.Mock).mock.invocationCallOrder[0])
  })

  it('respuesta perdida: ya CONFIRMADO con ESE depósito → yaEstaba sin candados, sin Stripe y sin correo', async () => {
    prismaMock.intentoDePago.findUnique.mockResolvedValue(intento({ estado: 'CONFIRMADO', revision: 3 }))
    prismaMock.depositoRecibido.findUnique.mockResolvedValue(abono({ destino: 'PLAN', intentoId: INTENTO }))
    const r = await confirmarIntento(INTENTO, STAFF, confirmacion({ revision: 2 }))
    expect(r).toMatchObject({ yaEstaba: true, intento: { id: INTENTO, estado: 'CONFIRMADO' } })
    expect(registrarAbono).not.toHaveBeenCalled()
    expect(cambiarElPlan).not.toHaveBeenCalled()
    expect(emailService.sendPagoConfirmadoEmail).not.toHaveBeenCalled()
  })

  it('ya CONFIRMADO y la misma llave con otro importe: DEPOSITO_IMPORTE_DISTINTO, nunca yaEstaba', async () => {
    prismaMock.intentoDePago.findUnique.mockResolvedValue(intento({ estado: 'CONFIRMADO' }))
    prismaMock.depositoRecibido.findUnique.mockResolvedValue(abono({ destino: 'PLAN', intentoId: INTENTO, montoCents: 50000 }))
    // Codex C r3 #4: el caso tiene que guardarse para que salga el 409 (si no, es un 503 para reintentar).
    const abrir = jest.spyOn(abrirCasosMod, 'abrirCasos').mockResolvedValueOnce(1)
    await expect(confirmarIntento(INTENTO, STAFF, confirmacion())).rejects.toMatchObject({ code: 'DEPOSITO_IMPORTE_DISTINTO' })
    expect(abrir).toHaveBeenCalledTimes(1)
    abrir.mockRestore()
  })

  it('resuelto de otra forma (otro depósito, NO_LLEGO o LIGADO): 409 AVISO_RESUELTO sin escribir', async () => {
    for (const [estado, deposito] of [
      ['CONFIRMADO', abono({ destino: 'PLAN', intentoId: 'cotrointento0000000000001' })],
      ['NO_LLEGO', null],
      ['LIGADO', null],
    ] as const) {
      prismaMock.intentoDePago.findUnique.mockResolvedValue(intento({ estado }))
      prismaMock.depositoRecibido.findUnique.mockResolvedValue(deposito)
      await expect(confirmarIntento(INTENTO, STAFF, confirmacion())).rejects.toMatchObject({
        statusCode: 409,
        code: 'AVISO_RESUELTO',
        message: 'Este aviso ya se resolvió',
      })
    }
    expect(registrarAbono).not.toHaveBeenCalled()
    expect(cambiarElPlan).not.toHaveBeenCalled()
  })

  it('(Codex C r7 #2) resuelto de otra forma y ESE depósito ya tiene OTRO destino: el 409 con su caso, no AVISO_RESUELTO', async () => {
    prismaMock.intentoDePago.findUnique.mockResolvedValue(intento({ estado: 'NO_LLEGO' }))
    prismaMock.depositoRecibido.findUnique.mockResolvedValue(abono({ destino: 'PEDIDO_TERMINAL', venueId: OTRO }))
    const caso = { category: 'SPEI_DESTINO_EN_CONFLICTO', key: `spei-destino-en-conflicto:${ABONO}:${INTENTO}`, venueId: OTRO }
    ;(porQueNoSePuede as jest.Mock).mockResolvedValue(
      new ConflictoConCaso('Este depósito ya se aplicó a Otra el 14-dic', 'DEPOSITO_YA_APLICADO', caso as any),
    )
    const abrir = jest.spyOn(abrirCasosMod, 'abrirCasos').mockResolvedValueOnce(1)
    await expect(confirmarIntento(INTENTO, STAFF, confirmacion())).rejects.toMatchObject({ statusCode: 409, code: 'DEPOSITO_YA_APLICADO' })
    expect(porQueNoSePuede).toHaveBeenCalledWith(prismaMock, ABONO, VENUE, { tipo: 'PLAN', id: INTENTO, venueId: VENUE })
    expect(abrir).toHaveBeenCalledWith(prismaMock, [caso])
    abrir.mockRestore()
    expect(registrarAbono).not.toHaveBeenCalled()
    expect(cambiarElPlan).not.toHaveBeenCalled()
  })
})

describe('confirmarIntento · revisar (antes de Stripe)', () => {
  const sinStripeNiEscritura = () => {
    expect(llamadasAStripe).toBe(0)
    expect(prismaMock.intentoDePago.updateMany).not.toHaveBeenCalled()
    expect(darDestino).not.toHaveBeenCalled()
    expect(crearContratoLocal).not.toHaveBeenCalled()
  }

  it('otra revisión: 409 AVISO_CAMBIO «Llegó un comprobante nuevo: revísalo»', async () => {
    await expect(confirmarIntento(INTENTO, STAFF, confirmacion({ revision: 1 }))).rejects.toMatchObject({
      code: 'AVISO_CAMBIO',
      message: 'Llegó un comprobante nuevo: revísalo',
    })
    sinStripeNiEscritura()
  })

  it('(Codex C r7 #2) otra revisión, sin elegir o un marcado ajeno, con el depósito en OTRO destino: el 409 de porQueNoSePuede antes que el del aviso', async () => {
    ;(porQueNoSePuede as jest.Mock).mockResolvedValue(new ConflictError('Ya se aplicó en otra sucursal', 'DEPOSITO_YA_APLICADO'))
    await expect(confirmarIntento(INTENTO, STAFF, confirmacion({ revision: 1 }))).rejects.toMatchObject({ code: 'DEPOSITO_YA_APLICADO' })
    const sinElegir = intento({ motivo: 'SIN_INSTRUCCION', cotizacion: null, importeCents: null })
    prismaMock.intentoDePago.findUniqueOrThrow.mockResolvedValue(sinElegir)
    await expect(confirmarIntento(INTENTO, STAFF, confirmacion())).rejects.toMatchObject({ code: 'DEPOSITO_YA_APLICADO' })
    prismaMock.intentoDePago.findUniqueOrThrow.mockResolvedValue(intento())
    prismaMock.comprobanteDePago.findMany.mockResolvedValue([])
    await expect(confirmarIntento(INTENTO, STAFF, confirmacion())).rejects.toMatchObject({ code: 'DEPOSITO_YA_APLICADO' })
    sinStripeNiEscritura()
  })

  it('(ajuste de r7) el depósito ya se está devolviendo por ESTE mismo aviso: 409 AVISO_RESUELTO como antes, sin consultar el destino ni abrir caso', async () => {
    ;(porQueNoSePuede as jest.Mock).mockResolvedValue(new ConflictError('Se está devolviendo', 'DEPOSITO_EN_DEVOLUCION'))
    prismaMock.intentoDePago.findUnique.mockResolvedValue(intento({ estado: 'EN_DEVOLUCION', revision: 3 }))
    prismaMock.intentoDePago.findUniqueOrThrow.mockResolvedValue(intento({ estado: 'EN_DEVOLUCION', revision: 3 }))
    prismaMock.depositoRecibido.findUnique.mockResolvedValue(abono({ destino: 'DEVOLUCION', intentoId: INTENTO }))
    prismaMock.depositoRecibido.findUniqueOrThrow.mockResolvedValue(abono({ destino: 'DEVOLUCION', intentoId: INTENTO }))
    await expect(confirmarIntento(INTENTO, STAFF, confirmacion({ revision: 3 }))).rejects.toMatchObject({
      statusCode: 409,
      code: 'AVISO_RESUELTO',
    })
    expect(porQueNoSePuede).not.toHaveBeenCalled()
    sinStripeNiEscritura()
  })

  it('SIN_INSTRUCCION sin elegir: 409 FALTA_ELECCION', async () => {
    const sinElegir = intento({ motivo: 'SIN_INSTRUCCION', cotizacion: null, importeCents: null })
    prismaMock.intentoDePago.findUnique.mockResolvedValue(sinElegir)
    prismaMock.intentoDePago.findUniqueOrThrow.mockResolvedValue(sinElegir)
    await expect(confirmarIntento(INTENTO, STAFF, confirmacion())).rejects.toMatchObject({
      code: 'FALTA_ELECCION',
      message: 'Elige qué aplicar antes de confirmar',
    })
    sinStripeNiEscritura()
  })

  it('un comprobante marcado que no es del aviso ni de sus ligados: 409 AVISO_CAMBIO', async () => {
    ;(intentosDelAviso as jest.Mock).mockResolvedValue([INTENTO, 'cligado000000000000000001'])
    await expect(
      confirmarIntento(INTENTO, STAFF, confirmacion({ mismoAbono: [COMPROBANTE, 'cajeno0000000000000000001'] })),
    ).rejects.toMatchObject({ code: 'AVISO_CAMBIO' })
    expect(prismaMock.comprobanteDePago.findMany).toHaveBeenCalledWith({
      where: { id: { in: [COMPROBANTE, 'cajeno0000000000000000001'] }, intentoId: { in: [INTENTO, 'cligado000000000000000001'] } },
      select: { id: true, montoCents: true },
      take: 2,
    })
    sinStripeNiEscritura()
  })

  it('(r10 #1) el abono se corrigió entre el registro y revisar (sólo la clave): 409 ABONO_CAMBIO, sin Stripe ni escritura', async () => {
    prismaMock.depositoRecibido.findUniqueOrThrow.mockResolvedValue(abono({ revision: 2, clave: 'ABC124' }))
    await expect(confirmarIntento(INTENTO, STAFF, confirmacion())).rejects.toMatchObject({
      statusCode: 409,
      code: 'ABONO_CAMBIO',
      message: 'Corrigieron este abono: vuelve a cotejarlo',
    })
    sinStripeNiEscritura()
  })

  it('(r10 #1) el abono cambió de revisión porque otro lo aplicó: dice la razón de C2 (DEPOSITO_YA_APLICADO), no ABONO_CAMBIO', async () => {
    prismaMock.depositoRecibido.findUniqueOrThrow.mockResolvedValue(abono({ revision: 2, destino: 'PEDIDO_TERMINAL' }))
    ;(porQueNoSePuede as jest.Mock).mockResolvedValue(new ConflictError('Ya se aplicó en otra sucursal', 'DEPOSITO_YA_APLICADO'))
    await expect(confirmarIntento(INTENTO, STAFF, confirmacion())).rejects.toMatchObject({ code: 'DEPOSITO_YA_APLICADO' })
    sinStripeNiEscritura()
  })

  it('depósito ya aplicado o de otro negocio: el 409 de C2 (porQueNoSePuede) antes de Stripe', async () => {
    ;(porQueNoSePuede as jest.Mock).mockResolvedValue(new ConflictError('Este depósito se registró en Otra', 'DEPOSITO_EN_OTRO_NEGOCIO'))
    await expect(confirmarIntento(INTENTO, STAFF, confirmacion())).rejects.toMatchObject({ code: 'DEPOSITO_EN_OTRO_NEGOCIO' })
    expect(porQueNoSePuede).toHaveBeenCalledWith(prismaMock, ABONO, VENUE, { tipo: 'PLAN', id: INTENTO, venueId: VENUE })
    sinStripeNiEscritura()
  })

  it('(Codex C r4 #1) el depósito ya tiene OTRO destino: el 409 con su caso, que se abre después del rollback y antes de Stripe', async () => {
    const caso = { category: 'SPEI_DESTINO_EN_CONFLICTO', key: `spei-destino-en-conflicto:${ABONO}:${INTENTO}`, venueId: OTRO }
    ;(porQueNoSePuede as jest.Mock).mockResolvedValue(
      new ConflictoConCaso('Este depósito ya se aplicó a Otra el 14-dic', 'DEPOSITO_YA_APLICADO', caso as any),
    )
    const abrir = jest.spyOn(abrirCasosMod, 'abrirCasos').mockResolvedValueOnce(1)
    await expect(confirmarIntento(INTENTO, STAFF, confirmacion())).rejects.toMatchObject({
      statusCode: 409,
      code: 'DEPOSITO_YA_APLICADO',
      message: 'Este depósito ya se aplicó a Otra el 14-dic. Quedó un caso en «Casos de dinero» para revisarlo',
    })
    expect(abrir).toHaveBeenCalledWith(prismaMock, [caso])
    abrir.mockRestore()
    sinStripeNiEscritura()
  })

  it('importe distinto sin aceptarlo, o con otros montos: 409 IMPORTE_NO_CUADRA con los dos importes', async () => {
    ;(registrarAbono as jest.Mock).mockResolvedValue(abono({ montoCents: 50000 }))
    prismaMock.depositoRecibido.findUniqueOrThrow.mockResolvedValue(abono({ montoCents: 50000 }))
    prismaMock.comprobanteDePago.findMany.mockResolvedValue([{ id: COMPROBANTE, montoCents: 50000 }])
    for (const aceptarDiferencia of [undefined, { cotizadoCents: 49900, recibidoCents: 49999, motivo: 'pagó de más' }]) {
      await expect(confirmarIntento(INTENTO, STAFF, confirmacion({ aceptarDiferencia }))).rejects.toMatchObject({
        statusCode: 409,
        code: 'IMPORTE_NO_CUADRA',
        message: 'El depósito es de $500.00 y se cotizaron $499.00: acepta la diferencia o devuélvelo',
        details: { cotizadoCents: 49900, recibidoCents: 50000 },
      })
    }
    sinStripeNiEscritura()
  })

  it('(Codex C r1 #2) ningún comprobante marcado dice lo capturado: 409 IMPORTE_DISTINTO_AL_AVISO con los dos importes, antes de IMPORTE_NO_CUADRA y de Stripe', async () => {
    ;(registrarAbono as jest.Mock).mockResolvedValue(abono({ montoCents: 50000 }))
    prismaMock.depositoRecibido.findUniqueOrThrow.mockResolvedValue(abono({ montoCents: 50000 }))
    const diferencia = { cotizadoCents: 49900, recibidoCents: 50000, motivo: 'Pagó de más' }
    for (const o of [{}, { aceptarDiferencia: diferencia }, { aceptarDiferencia: diferencia, importeDelBanco: { recibidoCents: 49900 } }]) {
      await expect(
        confirmarIntento(INTENTO, STAFF, confirmacion({ deposito: { ...confirmacion().deposito, montoCents: 50000 }, ...o })),
      ).rejects.toMatchObject({
        statusCode: 409,
        code: 'IMPORTE_DISTINTO_AL_AVISO',
        message: 'La dueña avisó $499.00 y capturaste $500.00: revisa el estado de cuenta. Si el banco dice $500.00, confírmalo',
        details: { avisadosCents: [49900], capturadoCents: 50000 },
      })
    }
    sinStripeNiEscritura()
  })

  it('(Codex C r1 #2) con importeDelBanco igual a lo capturado, o con UN marcado que lo dice, sigue: confirma y la bitácora guarda importeDelBanco', async () => {
    ;(registrarAbono as jest.Mock).mockResolvedValue(abono({ montoCents: 50000 }))
    prismaMock.depositoRecibido.findUniqueOrThrow.mockResolvedValue(abono({ montoCents: 50000 }))
    const deposito = { ...confirmacion().deposito, montoCents: 50000 }
    const aceptarDiferencia = { cotizadoCents: 49900, recibidoCents: 50000, motivo: 'Pagó de más' }
    await confirmarIntento(INTENTO, STAFF, confirmacion({ deposito, aceptarDiferencia, importeDelBanco: { recibidoCents: 50000 } }))
    expect(writeLegacyActivityAuditTx).toHaveBeenCalledWith(
      prismaMock,
      expect.objectContaining({
        action: 'PLAN_PAGO_MANUAL_CONFIRMADO',
        data: expect.objectContaining({ importeDelBanco: { recibidoCents: 50000 } }),
      }),
    )
    prismaMock.comprobanteDePago.findMany.mockResolvedValue([
      { id: COMPROBANTE, montoCents: 49900 },
      { id: 'ccomprobante0000000000002', montoCents: 50000 },
    ])
    await expect(
      confirmarIntento(
        INTENTO,
        STAFF,
        confirmacion({ deposito, aceptarDiferencia, mismoAbono: [COMPROBANTE, 'ccomprobante0000000000002'] }),
      ),
    ).resolves.toMatchObject({ yaEstaba: false })
  })

  it('CAMBIO cuyo origen ya no manda: 409 CAMBIO_ORIGEN_CAMBIO «Ya se le aplicó <plan> el <fecha>», antes de Stripe', async () => {
    const cambio = cotizacion({
      motivo: 'CAMBIO',
      opcion: null,
      cambio: {
        origenContratoId: 'corigen000000000000000001',
        origenRevision: 1,
        dias: 42,
        referencia: 'MES',
        destinoCents: 70000,
        origenPagadoCents: 0,
        diasDelOrigen: 30,
        creditoCents: 0,
      },
    })
    prismaMock.intentoDePago.findUniqueOrThrow.mockResolvedValue(intento({ motivo: 'CAMBIO', cotizacion: cambio }))
    ;(planQueManda as jest.Mock).mockResolvedValue({
      fuente: 'LOCAL',
      contratoId: 'cotro00000000000000000001',
      planId: 'PRO',
      planName: 'Pro',
    })
    prismaMock.contratoLocal.findUnique.mockImplementation(({ where }: { where: { id: string } }) =>
      Promise.resolve(
        where.id === 'cotro00000000000000000001'
          ? { startsAt: new Date('2027-01-05T18:00:00.000Z') }
          : { id: where.id, revision: 1, endedAt: new Date('2027-01-05T18:00:00.000Z') },
      ),
    )
    await expect(confirmarIntento(INTENTO, STAFF, confirmacion())).rejects.toMatchObject({
      code: 'CAMBIO_ORIGEN_CAMBIO',
      message: 'Ya se le aplicó Pro el 5-ene',
    })
    sinStripeNiEscritura()
  })
})

describe('confirmarIntento · Stripe (C1) con el texto del founder', () => {
  it('pide la revisión con las ligas vivas, la oferta tomada y las funciones del plan', async () => {
    await confirmarIntento(INTENTO, STAFF, confirmacion())
    expect(cambiarElPlan).toHaveBeenCalledWith(VENUE, expect.any(Function), expect.any(Function), {
      sinVencerCompras: true,
      conLaOferta: true,
    })
  })

  it('tarjeta viva: 409 PLAN_CLASICO_CON_TARJETA con MENSAJE_CONFIRMAR_CON_TARJETA (el de C4, re-exportado)', async () => {
    expect(MENSAJE_CONFIRMAR_CON_TARJETA).toBe(DE_C4)
    errorDeStripe = new ConflictError('Pagas tu plan con tarjeta…', 'PLAN_CLASICO_CON_TARJETA')
    await expect(confirmarIntento(INTENTO, STAFF, confirmacion())).rejects.toMatchObject({
      statusCode: 409,
      code: 'PLAN_CLASICO_CON_TARJETA',
      message: 'Este negocio paga su plan con tarjeta. Espera a que termine su plan para confirmar esta transferencia, o devuélvela.',
    })
    expect(prismaMock.intentoDePago.updateMany).not.toHaveBeenCalled()
    expect(emailService.sendPagoConfirmadoEmail).not.toHaveBeenCalled()
  })

  it('una suelta que el plan absorbe: 409 PLAN_ABSORBE_SUELTA con MENSAJE_CONFIRMAR_CON_SUELTA y los nombres de C1', async () => {
    errorDeStripe = new ConflictError('Ya pagas Inventario aparte…', 'PLAN_ABSORBE_SUELTA', { nombres: ['Inventario', 'Reservaciones'] })
    await expect(confirmarIntento(INTENTO, STAFF, confirmacion())).rejects.toMatchObject({
      code: 'PLAN_ABSORBE_SUELTA',
      message: MENSAJE_CONFIRMAR_CON_SUELTA.replace('<función>', 'Inventario, Reservaciones'),
    })
    expect(MENSAJE_CONFIRMAR_CON_SUELTA).toBe(
      'Este negocio paga <función> aparte con tarjeta y este plan la incluye. Cuando la quite y termine lo que ya pagó de ella, podrás confirmar; si no, devuelve la transferencia.',
    )
  })

  it('los demás rechazos pasan como los dice C1 (FACTURA_SIN_PAGAR, COMPRA_CON_TARJETA_ABIERTA, 503)', async () => {
    for (const e of [
      new ConflictError('Hay una factura sin pagar', 'FACTURA_SIN_PAGAR'),
      new ConflictError('Espera el resultado del cobro con tarjeta', 'COMPRA_CON_TARJETA_ABIERTA'),
    ]) {
      errorDeStripe = e
      await expect(confirmarIntento(INTENTO, STAFF, confirmacion())).rejects.toBe(e)
    }
  })
})

describe('confirmarIntento · escribir', () => {
  it('NUEVO: CAS del aviso, darDestino PLAN con lo cotizado, PREPAGO desde ahora con su llave y su selección, y la auditoría', async () => {
    const r = await confirmarIntento(INTENTO, STAFF, confirmacion())
    expect(prismaMock.intentoDePago.updateMany).toHaveBeenCalledWith({
      where: { id: INTENTO, revision: 2, estado: 'AVISADO' },
      data: { estado: 'CONFIRMADO', revision: { increment: 1 }, cerradoPorId: STAFF, cerradoEn: AHORA },
    })
    expect(darDestino).toHaveBeenCalledWith(
      prismaMock,
      ABONO,
      1,
      { venueId: VENUE, staffId: STAFF },
      {
        destino: 'PLAN',
        intentoId: INTENTO,
        aplicadoCents: 49900,
      },
    )
    expect(crearContratoLocal).toHaveBeenCalledWith(prismaMock, {
      venueId: VENUE,
      tipo: 'PREPAGO',
      planId: 'BASICO_2',
      ofertaNumero: 7,
      featureCodes: ['LOYALTY_PROGRAM', 'RESERVATIONS'],
      seatCap: 3,
      startsAt: AHORA,
      endsAt: new Date('2027-02-10T18:00:00.000Z'),
      clientKey: `transferencia:${INTENTO}`,
      creadoPorId: STAFF,
      keepStaffVenueIds: ['csv00000000000000000keep1'],
    })
    expect(prismaMock.intentoDePago.update).toHaveBeenCalledWith({
      where: { id: INTENTO },
      data: { contratoId: 'ccontrato0000000000000001' },
    })
    expect(writeLegacyActivityAuditTx).toHaveBeenCalledWith(
      prismaMock,
      expect.objectContaining({ action: 'PLAN_PAGO_MANUAL_CONFIRMADO', entity: 'IntentoDePago', entityId: INTENTO, staffId: STAFF }),
    )
    expect(r).toMatchObject({ yaEstaba: false, intento: { contratoId: 'ccontrato0000000000000001' } })
  })

  it('CAS perdido (otro lo resolvió o llegó otro comprobante): 409 AVISO_CAMBIO sin aplicar el depósito', async () => {
    prismaMock.intentoDePago.updateMany.mockResolvedValue({ count: 0 })
    await expect(confirmarIntento(INTENTO, STAFF, confirmacion())).rejects.toMatchObject({ code: 'AVISO_CAMBIO' })
    expect(darDestino).not.toHaveBeenCalled()
  })

  it('RENOVAR con días pagados por delante: empieza en finPagado, leído en la transacción', async () => {
    const fin = new Date(AHORA.getTime() + 10 * DIA)
    ;(finPagado as jest.Mock).mockResolvedValue(fin)
    await confirmarIntento(INTENTO, STAFF, confirmacion())
    expect(finPagado).toHaveBeenCalledWith(prismaMock, VENUE)
    expect(crearContratoLocal).toHaveBeenCalledWith(prismaMock, expect.objectContaining({ startsAt: fin }))
  })

  it('diferencia aceptada: faltante aplica lo recibido con el motivo; sobrante aplica lo cotizado', async () => {
    for (const [recibido, aplicado] of [
      [40000, 40000],
      [60000, 49900],
    ]) {
      ;(darDestino as jest.Mock).mockClear()
      ;(registrarAbono as jest.Mock).mockResolvedValue(abono({ montoCents: recibido }))
      prismaMock.depositoRecibido.findUniqueOrThrow.mockResolvedValue(abono({ montoCents: recibido }))
      prismaMock.comprobanteDePago.findMany.mockResolvedValue([{ id: COMPROBANTE, montoCents: recibido }])
      const aceptarDiferencia = { cotizadoCents: 49900, recibidoCents: recibido, motivo: ' Pagó con otra cuenta ' }
      await confirmarIntento(INTENTO, STAFF, confirmacion({ aceptarDiferencia }))
      expect(darDestino).toHaveBeenCalledWith(prismaMock, ABONO, 1, expect.anything(), {
        destino: 'PLAN',
        intentoId: INTENTO,
        aplicadoCents: aplicado,
        motivoDiferencia: 'Pagó con otra cuenta',
      })
    }
  })

  it('los comprobantes que no se marcan pasan a un aviso SIN_INSTRUCCION nuevo en AVISADO; los depósitos no se mueven', async () => {
    prismaMock.comprobanteDePago.count.mockResolvedValue(1)
    prismaMock.comprobanteDePago.updateMany.mockResolvedValue({ count: 1 })
    prismaMock.intentoDePago.findUnique.mockImplementation(({ where }: { where: { id?: string; folio?: string } }) =>
      Promise.resolve(where.folio ? null : intento()),
    )
    prismaMock.intentoDePago.create.mockImplementation(({ data }: { data: object }) =>
      Promise.resolve({ id: 'cavisonuevo00000000000001', ...data }),
    )
    await confirmarIntento(INTENTO, STAFF, confirmacion())
    expect(prismaMock.intentoDePago.create).toHaveBeenCalledWith({
      data: {
        venueId: VENUE,
        folio: expect.stringMatching(/^AVQ-[2-9A-HJ-NP-Z]{6}$/),
        motivo: 'SIN_INSTRUCCION',
        estado: 'AVISADO',
        creadoPorId: 'cstaff00000000000000duena',
      },
    })
    expect(prismaMock.comprobanteDePago.updateMany).toHaveBeenCalledWith({
      where: { intentoId: { in: [INTENTO] }, id: { notIn: [COMPROBANTE] } },
      data: { intentoId: 'cavisonuevo00000000000001' },
    })
    expect(prismaMock.depositoRecibido.updateMany).not.toHaveBeenCalled()
    expect(writeLegacyActivityAuditTx).toHaveBeenCalledWith(
      prismaMock,
      expect.objectContaining({ action: 'PLAN_AVISO_SEPARADO', entityId: 'cavisonuevo00000000000001' }),
    )
  })

  it('CAMBIO: termina el origen y el PREPAGO va desde ahora por los días cotizados', async () => {
    const cambio = cotizacion({
      motivo: 'CAMBIO',
      opcion: null,
      cambio: {
        origenContratoId: 'corigen000000000000000001',
        origenRevision: 1,
        dias: 42,
        referencia: 'MES',
        destinoCents: 70000,
        origenPagadoCents: 0,
        diasDelOrigen: 30,
        creditoCents: 0,
      },
    })
    prismaMock.intentoDePago.findUniqueOrThrow.mockResolvedValue(intento({ motivo: 'CAMBIO', cotizacion: cambio }))
    ;(planQueManda as jest.Mock).mockResolvedValue({ fuente: 'LOCAL', contratoId: 'corigen000000000000000001', planId: 'BASICO_2' })
    prismaMock.contratoLocal.findUnique.mockResolvedValue({ id: 'corigen000000000000000001', revision: 1, endedAt: null })
    await confirmarIntento(INTENTO, STAFF, confirmacion())
    expect(terminarContratoLocal).toHaveBeenCalledWith(prismaMock, 'corigen000000000000000001', AHORA, STAFF)
    expect(crearContratoLocal).toHaveBeenCalledWith(
      prismaMock,
      expect.objectContaining({ startsAt: AHORA, endsAt: new Date(AHORA.getTime() + 42 * DIA) }),
    )
    // Sólo la lectura del correo, después del commit: el inicio de un CAMBIO no lee finPagado.
    expect(finPagado).toHaveBeenCalledTimes(1)
  })

  it('(Codex b1e r1 #1) el plan confirmado reemplaza la tarjeta guardada de OTRO plan (y sube la revisión); la del mismo plan se queda', async () => {
    prismaMock.cobroAlVencer.updateMany.mockResolvedValue({ count: 1 })
    prismaMock.venue.update.mockResolvedValue({ revisionDeTarjeta: 4 })
    await confirmarIntento(INTENTO, STAFF, confirmacion())
    expect(prismaMock.cobroAlVencer.updateMany).toHaveBeenCalledWith({
      where: { venueId: VENUE, estado: { in: ['PENDIENTE', 'REVISAR'] }, planId: { not: 'BASICO_2' } },
      data: { estado: 'REEMPLAZADO', revision: { increment: 1 } },
    })
    expect(prismaMock.venue.update).toHaveBeenCalledWith({
      where: { id: VENUE },
      data: { revisionDeTarjeta: { increment: 1 } },
      select: { revisionDeTarjeta: true },
    })
    expect(writeLegacyActivityAuditTx).toHaveBeenCalledWith(
      prismaMock,
      expect.objectContaining({ action: 'PLAN_PAGO_MANUAL_CONFIRMADO', data: expect.objectContaining({ apuntesReemplazados: 1 }) }),
    )

    // Sin apunte de otro plan (una renovación del mismo): la tarjeta guardada se recorre sola y la revisión no se toca.
    prismaMock.cobroAlVencer.updateMany.mockClear().mockResolvedValue({ count: 0 })
    prismaMock.venue.update.mockClear()
    await confirmarIntento(INTENTO, STAFF, confirmacion())
    expect(prismaMock.cobroAlVencer.updateMany).toHaveBeenCalledTimes(1)
    expect(prismaMock.venue.update).not.toHaveBeenCalled()
  })

  it('CAMBIO con la revisión del origen movida: 409 CAMBIO_FECHAS_CAMBIARON (r12 #3)', async () => {
    const cambio = cotizacion({
      motivo: 'CAMBIO',
      opcion: null,
      cambio: {
        origenContratoId: 'corigen000000000000000001',
        origenRevision: 1,
        dias: 20,
        referencia: 'MES',
        destinoCents: 70000,
        origenPagadoCents: 60000,
        diasDelOrigen: 30,
        creditoCents: 40000,
      },
    })
    prismaMock.intentoDePago.findUniqueOrThrow.mockResolvedValue(intento({ motivo: 'CAMBIO', cotizacion: cambio }))
    ;(planQueManda as jest.Mock).mockResolvedValue({ fuente: 'LOCAL', contratoId: 'corigen000000000000000001', planId: 'BASICO_2' })
    prismaMock.contratoLocal.findUnique.mockResolvedValue({ id: 'corigen000000000000000001', revision: 2, endedAt: null })
    await expect(confirmarIntento(INTENTO, STAFF, confirmacion())).rejects.toMatchObject({
      code: 'CAMBIO_FECHAS_CAMBIARON',
      message: 'Cambiaron las fechas de tu plan: vuelve a cotizar',
    })
    expect(darDestino).not.toHaveBeenCalled()
  })

  it('CAMBIO con otro prepago vivo: 409 CAMBIO_CON_PAGO_FUTURO con el texto de C3', async () => {
    const cambio = cotizacion({
      motivo: 'CAMBIO',
      opcion: null,
      cambio: {
        origenContratoId: 'corigen000000000000000001',
        origenRevision: 1,
        dias: 20,
        referencia: 'MES',
        destinoCents: 70000,
        origenPagadoCents: 0,
        diasDelOrigen: 30,
        creditoCents: 0,
      },
    })
    prismaMock.intentoDePago.findUniqueOrThrow.mockResolvedValue(intento({ motivo: 'CAMBIO', cotizacion: cambio }))
    ;(planQueManda as jest.Mock).mockResolvedValue({ fuente: 'LOCAL', contratoId: 'corigen000000000000000001', planId: 'BASICO_2' })
    prismaMock.contratoLocal.findUnique.mockResolvedValue({ id: 'corigen000000000000000001', revision: 1, endedAt: null })
    ;(otroPrepagoVivo as jest.Mock).mockResolvedValue({
      contratoId: 'cbasico000000000000000001',
      startsAt: new Date('2027-01-20T18:00:00.000Z'),
      endsAt: new Date('2027-02-20T18:00:00.000Z'),
    })
    await expect(confirmarIntento(INTENTO, STAFF, confirmacion())).rejects.toMatchObject({
      code: 'CAMBIO_CON_PAGO_FUTURO',
      message: 'Ya tienes pagado otro periodo, del 20-ene al 20-feb: podrás cambiar de plan cuando sea tu plan activo',
    })
  })
})

describe('confirmarIntento · CAMBIO revisado otra vez bajo los candados (r8 #8)', () => {
  const ORIGEN = 'corigen000000000000000001'
  // Lo que cambia entre `revisar` (antes de Stripe) y `escribir` (bajo los candados): la segunda lectura es distinta de la primera.
  beforeEach(() => {
    const cambio = cotizacion({
      motivo: 'CAMBIO',
      opcion: null,
      cambio: {
        origenContratoId: ORIGEN,
        origenRevision: 1,
        dias: 42,
        referencia: 'MES',
        destinoCents: 70000,
        origenPagadoCents: 0,
        diasDelOrigen: 30,
        creditoCents: 0,
      },
    })
    prismaMock.intentoDePago.findUniqueOrThrow.mockResolvedValue(intento({ motivo: 'CAMBIO', cotizacion: cambio }))
    ;(planQueManda as jest.Mock).mockResolvedValue({ fuente: 'LOCAL', contratoId: ORIGEN, planId: 'BASICO_2', planName: 'Básico' })
    prismaMock.contratoLocal.findUnique.mockResolvedValue({ id: ORIGEN, revision: 1, endedAt: null })
  })
  const nadaEscritoTrasStripe = () => {
    expect(llamadasAStripe).toBe(1)
    expect(prismaMock.intentoDePago.updateMany).not.toHaveBeenCalled()
    expect(darDestino).not.toHaveBeenCalled()
    expect(terminarContratoLocal).not.toHaveBeenCalled()
    expect(crearContratoLocal).not.toHaveBeenCalled()
  }

  it('el origen dejó de mandar mientras Stripe contestaba: 409 CAMBIO_ORIGEN_CAMBIO, sin CAS ni darDestino', async () => {
    ;(planQueManda as jest.Mock)
      .mockResolvedValueOnce({ fuente: 'LOCAL', contratoId: ORIGEN, planId: 'BASICO_2', planName: 'Básico' })
      .mockResolvedValueOnce({ fuente: 'LOCAL', contratoId: 'cotro00000000000000000001', planId: 'PRO', planName: 'Pro' })
    prismaMock.contratoLocal.findUnique.mockImplementation(({ where }: { where: { id: string } }) =>
      Promise.resolve(
        where.id === ORIGEN ? { id: ORIGEN, revision: 1, endedAt: null } : { startsAt: new Date('2027-01-05T18:00:00.000Z') },
      ),
    )
    await expect(confirmarIntento(INTENTO, STAFF, confirmacion())).rejects.toMatchObject({
      statusCode: 409,
      code: 'CAMBIO_ORIGEN_CAMBIO',
      message: 'Ya se le aplicó Pro el 5-ene',
    })
    nadaEscritoTrasStripe()
  })

  it('apareció otro prepago vivo mientras Stripe contestaba: 409 CAMBIO_CON_PAGO_FUTURO, sin CAS ni darDestino', async () => {
    ;(otroPrepagoVivo as jest.Mock).mockResolvedValueOnce(null).mockResolvedValueOnce({
      contratoId: 'cbasico000000000000000001',
      startsAt: new Date('2027-01-20T18:00:00.000Z'),
      endsAt: new Date('2027-02-20T18:00:00.000Z'),
    })
    await expect(confirmarIntento(INTENTO, STAFF, confirmacion())).rejects.toMatchObject({
      statusCode: 409,
      code: 'CAMBIO_CON_PAGO_FUTURO',
    })
    nadaEscritoTrasStripe()
  })

  it('la revisión del origen subió mientras Stripe contestaba: 409 CAMBIO_FECHAS_CAMBIARON, sin CAS ni darDestino', async () => {
    prismaMock.contratoLocal.findUnique
      .mockResolvedValueOnce({ id: ORIGEN, revision: 1, endedAt: null })
      .mockResolvedValueOnce({ id: ORIGEN, revision: 2, endedAt: null })
    await expect(confirmarIntento(INTENTO, STAFF, confirmacion())).rejects.toMatchObject({
      statusCode: 409,
      code: 'CAMBIO_FECHAS_CAMBIARON',
    })
    nadaEscritoTrasStripe()
  })
})

describe('confirmarIntento · el correo de la dueña, después del commit', () => {
  it('«Confirmamos tu pago» con «pagado hasta» = finPagado leído después del commit (fallo #4) y su llave', async () => {
    ;(finPagado as jest.Mock).mockResolvedValueOnce(null).mockResolvedValueOnce(new Date('2027-02-10T18:00:00.000Z'))
    await confirmarIntento(INTENTO, STAFF, confirmacion())
    expect(emailService.sendPagoConfirmadoEmail).toHaveBeenCalledWith('duena@example.com', {
      venueName: 'Tienda Centro',
      planName: 'Básico',
      pagadoHasta: '10-feb',
      billingUrl: expect.stringContaining('/venues/tienda-centro/settings/billing/subscriptions'),
      idempotencyKey: `confirmado-${INTENTO}`,
    })
    expect((emailService.sendPagoConfirmadoEmail as jest.Mock).mock.invocationCallOrder[0]).toBeGreaterThan(
      (cambiarElPlan as jest.Mock).mock.invocationCallOrder[0],
    )
  })

  it('si el correo falla (false o truena), la confirmación ya quedó: responde igual', async () => {
    ;(finPagado as jest.Mock).mockResolvedValue(new Date('2027-02-10T18:00:00.000Z'))
    ;(emailService.sendPagoConfirmadoEmail as jest.Mock).mockResolvedValueOnce(false)
    await expect(confirmarIntento(INTENTO, STAFF, confirmacion())).resolves.toMatchObject({ yaEstaba: false })
    ;(emailService.sendPagoConfirmadoEmail as jest.Mock).mockRejectedValueOnce(new Error('resend caído'))
    await expect(confirmarIntento(INTENTO, STAFF, confirmacion())).resolves.toMatchObject({ yaEstaba: false })
  })

  it('el correo sale al negocio del aviso: resolvePlanNotificationTarget recibe el venue del aviso y ningún otro', async () => {
    ;(finPagado as jest.Mock).mockResolvedValue(new Date('2027-02-10T18:00:00.000Z'))
    await confirmarIntento(INTENTO, STAFF, confirmacion())
    expect(resolvePlanNotificationTarget).toHaveBeenCalledWith(VENUE)
    expect(resolvePlanNotificationTarget).not.toHaveBeenCalledWith(OTRO)
  })
})

// ─── C6-2 · «No llegó» ────────────────────────────────────────────────────────────────────────────────────────────────────

describe('marcarNoLlego', () => {
  /** El orden (`invocationCallOrder`) del primer `$queryRaw` cuyo SQL coincide, o -1. */
  const sqlDe = (re: RegExp) => {
    const i = prismaMock.$queryRaw.mock.calls.findIndex(([sql]: unknown[]) => re.test((sql as string[]).join('?')))
    return i < 0 ? -1 : prismaMock.$queryRaw.mock.invocationCallOrder[i]
  }

  it('sin estreno: 409 REGISTRO_SIN_ESTRENO (fallo #7), sin transacción', async () => {
    ;(registroEstrenado as jest.Mock).mockResolvedValue(null)
    await expect(marcarNoLlego(INTENTO, STAFF, { revision: 2 })).rejects.toMatchObject({ statusCode: 409, code: 'REGISTRO_SIN_ESTRENO' })
    expect(prismaMock.$transaction).not.toHaveBeenCalled()
  })

  it('AVISADO sin abonos por aplicar: toma la fila, CAS a NO_LLEGO con quién y cuándo, la bitácora y, después del commit, el correo', async () => {
    const r = await marcarNoLlego(INTENTO, STAFF, { revision: 2 })
    expect(r).toMatchObject({ yaEstaba: false, intento: { id: INTENTO } })
    expect(sqlDe(/FROM "IntentoDePago" WHERE "id" = \? FOR UPDATE/)).toBeGreaterThan(0)
    expect(prismaMock.depositoRecibido.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { venueId: VENUE, destino: 'SIN_APLICAR' } }),
    )
    expect(prismaMock.intentoDePago.updateMany).toHaveBeenCalledWith({
      where: { id: INTENTO, revision: 2, estado: 'AVISADO' },
      data: { estado: 'NO_LLEGO', revision: { increment: 1 }, cerradoPorId: STAFF, cerradoEn: expect.any(Date) },
    })
    expect(writeLegacyActivityAuditTx).toHaveBeenCalledWith(
      prismaMock,
      expect.objectContaining({
        action: 'PLAN_AVISO_NO_LLEGO',
        entity: 'IntentoDePago',
        entityId: INTENTO,
        staffId: STAFF,
        venueId: VENUE,
      }),
    )
    expect(emailService.sendPagoNoLlegoEmail).toHaveBeenCalledWith('duena@example.com', {
      venueName: 'Tienda Centro',
      billingUrl: expect.stringContaining('/venues/tienda-centro/settings/billing/subscriptions'),
      idempotencyKey: `no-llego-${INTENTO}`,
    })
    expect((emailService.sendPagoNoLlegoEmail as jest.Mock).mock.invocationCallOrder[0]).toBeGreaterThan(
      prismaMock.$transaction.mock.invocationCallOrder[0],
    )
  })

  it('(ruling C) con un abono SIN_APLICAR en el negocio: 409 AVISO_CON_DEPOSITO que lo nombra (fecha, monto, clave), sin CAS ni correo', async () => {
    prismaMock.depositoRecibido.findFirst.mockResolvedValue(abono({ venueId: VENUE, registradoEnIntentoId: 'cotroaviso000000000000001' }))
    await expect(marcarNoLlego(INTENTO, STAFF, { revision: 2 })).rejects.toMatchObject({
      statusCode: 409,
      code: 'AVISO_CON_DEPOSITO',
      message: 'Ya registraste un depósito de este negocio sin aplicar (14-dic, $499.00, clave ABC123): confírmalo o devuélvelo',
      details: { depositoId: ABONO },
    })
    expect(prismaMock.intentoDePago.updateMany).not.toHaveBeenCalled()
    expect(writeLegacyActivityAuditTx).not.toHaveBeenCalled()
    expect(emailService.sendPagoNoLlegoEmail).not.toHaveBeenCalled()
  })

  it('reenviado sobre un NO_LLEGO (respuesta perdida, otra revisión): yaEstaba, sin CAS ni correo', async () => {
    prismaMock.intentoDePago.findUnique.mockResolvedValue(intento({ estado: 'NO_LLEGO', revision: 3 }))
    await expect(marcarNoLlego(INTENTO, STAFF, { revision: 2 })).resolves.toMatchObject({ yaEstaba: true })
    expect(prismaMock.intentoDePago.updateMany).not.toHaveBeenCalled()
    expect(emailService.sendPagoNoLlegoEmail).not.toHaveBeenCalled()
  })

  it('resuelto de otra forma: 409 AVISO_RESUELTO; otra revisión o CAS perdido: 409 AVISO_CAMBIO; no existe: 404', async () => {
    for (const estado of ['CONFIRMADO', 'LIGADO', 'EN_DEVOLUCION', 'DEVUELTO', 'INSTRUIDO']) {
      prismaMock.intentoDePago.findUnique.mockResolvedValue(intento({ estado }))
      await expect(marcarNoLlego(INTENTO, STAFF, { revision: 2 })).rejects.toMatchObject({ statusCode: 409, code: 'AVISO_RESUELTO' })
    }
    prismaMock.intentoDePago.findUnique.mockResolvedValue(intento())
    await expect(marcarNoLlego(INTENTO, STAFF, { revision: 1 })).rejects.toMatchObject({ statusCode: 409, code: 'AVISO_CAMBIO' })
    expect(prismaMock.intentoDePago.updateMany).not.toHaveBeenCalled()
    prismaMock.intentoDePago.updateMany.mockResolvedValue({ count: 0 })
    await expect(marcarNoLlego(INTENTO, STAFF, { revision: 2 })).rejects.toMatchObject({ statusCode: 409, code: 'AVISO_CAMBIO' })
    prismaMock.intentoDePago.findUnique.mockResolvedValue(null)
    await expect(marcarNoLlego(INTENTO, STAFF, { revision: 2 })).rejects.toMatchObject({ statusCode: 404, code: 'AVISO_NO_ENCONTRADO' })
    expect(emailService.sendPagoNoLlegoEmail).not.toHaveBeenCalled()
  })

  it('si el correo falla (false o truena), el aviso ya quedó NO_LLEGO: responde igual', async () => {
    ;(emailService.sendPagoNoLlegoEmail as jest.Mock).mockResolvedValueOnce(false)
    await expect(marcarNoLlego(INTENTO, STAFF, { revision: 2 })).resolves.toMatchObject({ yaEstaba: false })
    ;(emailService.sendPagoNoLlegoEmail as jest.Mock).mockRejectedValueOnce(new Error('resend caído'))
    await expect(marcarNoLlego(INTENTO, STAFF, { revision: 2 })).resolves.toMatchObject({ yaEstaba: false })
  })

  it('(ola 6b) toma el candado de obligaciones del negocio ANTES de la fila del aviso (el orden de «Confirmar»), en una transacción de hasta 30 s; una espera vencida es 409 COBRO_EN_CURSO, sin CAS ni correo', async () => {
    await marcarNoLlego(INTENTO, STAFF, { revision: 2 })
    const candado = prismaMock.$queryRaw.mock.calls.findIndex(
      ([sql, llave]: unknown[]) => /pg_advisory_xact_lock/.test((sql as string[]).join('?')) && llave === `stripe-obligaciones:${VENUE}`,
    )
    expect(candado).toBeGreaterThanOrEqual(0)
    expect(prismaMock.$queryRaw.mock.invocationCallOrder[candado]).toBeLessThan(sqlDe(/FROM "IntentoDePago" WHERE "id" = \? FOR UPDATE/))
    expect(prismaMock.$transaction).toHaveBeenCalledWith(expect.any(Function), expect.objectContaining({ timeout: 30_000 }))

    prismaMock.intentoDePago.updateMany.mockClear()
    ;(emailService.sendPagoNoLlegoEmail as jest.Mock).mockClear()
    prismaMock.$queryRaw.mockImplementation((async (sql: string[]) => {
      if (/pg_advisory_xact_lock/.test(sql.join('?')))
        throw Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' })
      return [{ id: INTENTO }]
    }) as never)
    await expect(marcarNoLlego(INTENTO, STAFF, { revision: 2 })).rejects.toMatchObject({ statusCode: 409, code: 'COBRO_EN_CURSO' })
    expect(prismaMock.intentoDePago.updateMany).not.toHaveBeenCalled()
    expect(emailService.sendPagoNoLlegoEmail).not.toHaveBeenCalled()
  })

  it('(Codex b1d r6 #3) registra el aviso del día DENTRO de su transacción, con su reloj (el `cerradoEn` del CAS), antes del correo; si el registro falla, «No llegó» falla entero', async () => {
    await marcarNoLlego(INTENTO, STAFF, { revision: 2 })
    const reloj = prismaMock.intentoDePago.updateMany.mock.calls[0][0].data.cerradoEn
    expect(registrarAvisoDelDia).toHaveBeenCalledWith(VENUE, reloj, prismaMock)
    expect((registrarAvisoDelDia as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan(
      (emailService.sendPagoNoLlegoEmail as jest.Mock).mock.invocationCallOrder[0],
    )
    ;(registrarAvisoDelDia as jest.Mock).mockRejectedValueOnce(new Error('base caída'))
    await expect(marcarNoLlego(INTENTO, STAFF, { revision: 2 })).rejects.toThrow('base caída')
  })
})

// ─── C6-2 · «Devolver» ────────────────────────────────────────────────────────────────────────────────────────────────────

describe('devolverAviso', () => {
  const devolucion = (o: Partial<Parameters<typeof devolverAviso>[2]> = {}) => ({
    revision: 2,
    deposito: { bancoEmisor: '40012', fechaOperacion: '2026-12-14', clave: 'ABC123', montoCents: 49900 },
    mismoAbono: [COMPROBANTE],
    motivo: 'Paga su plan con tarjeta',
    ...o,
  })
  beforeEach(() => {
    ;(darDestino as jest.Mock).mockResolvedValue(abono({ destino: 'DEVOLUCION', intentoId: INTENTO, aplicadoCents: 0 }))
  })

  it('antes de escribir: sin estreno 409; sin marcar 400; más de 50 400 — nada registrado', async () => {
    ;(registroEstrenado as jest.Mock).mockResolvedValueOnce(null)
    await expect(devolverAviso(INTENTO, STAFF, devolucion())).rejects.toMatchObject({ statusCode: 409, code: 'REGISTRO_SIN_ESTRENO' })
    await expect(devolverAviso(INTENTO, STAFF, devolucion({ mismoAbono: [] }))).rejects.toMatchObject({
      statusCode: 400,
      code: 'FALTA_MARCAR_EL_ABONO',
    })
    const muchos = Array.from({ length: 51 }, (_, i) => `ccomprobante${String(i).padStart(13, '0')}`)
    await expect(devolverAviso(INTENTO, STAFF, devolucion({ mismoAbono: muchos }))).rejects.toMatchObject({
      statusCode: 400,
      code: 'DEMASIADOS_COMPROBANTES',
    })
    expect(registrarAbono).not.toHaveBeenCalled()
    expect(prismaMock.intentoDePago.updateMany).not.toHaveBeenCalled()
  })

  it('(Codex C r7 #2) sin motivo: 400 MOTIVO_REQUERIDO después de revisar el destino (el abono queda registrado, familia A), sin CAS ni darDestino; con el depósito en OTRO destino, el 409 con su caso', async () => {
    await expect(devolverAviso(INTENTO, STAFF, devolucion({ motivo: '  ' }))).rejects.toMatchObject({
      statusCode: 400,
      code: 'MOTIVO_REQUERIDO',
      message: 'Escribe por qué se devuelve.',
    })
    expect(registrarAbono).toHaveBeenCalledTimes(1)

    const caso = { category: 'SPEI_DESTINO_EN_CONFLICTO', key: `spei-destino-en-conflicto:${ABONO}:${INTENTO}`, venueId: OTRO }
    ;(porQueNoSePuede as jest.Mock).mockResolvedValue(
      new ConflictoConCaso('Este depósito ya se aplicó a Otra el 14-dic', 'DEPOSITO_YA_APLICADO', caso as any),
    )
    const abrir = jest.spyOn(abrirCasosMod, 'abrirCasos').mockResolvedValueOnce(1)
    await expect(devolverAviso(INTENTO, STAFF, devolucion({ motivo: '  ' }))).rejects.toMatchObject({ code: 'DEPOSITO_YA_APLICADO' })
    expect(abrir).toHaveBeenCalledWith(prismaMock, [caso])
    abrir.mockRestore()
    expect(prismaMock.intentoDePago.updateMany).not.toHaveBeenCalled()
    expect(darDestino).not.toHaveBeenCalled()
  })

  it('(Codex C r7 #2) otra revisión, o ya resuelto con OTRO depósito, y ESE depósito en otro destino: el 409 con su caso, no AVISO_CAMBIO ni AVISO_RESUELTO', async () => {
    const caso = { category: 'SPEI_DESTINO_EN_CONFLICTO', key: `spei-destino-en-conflicto:${ABONO}:${INTENTO}`, venueId: OTRO }
    ;(porQueNoSePuede as jest.Mock).mockResolvedValue(
      new ConflictoConCaso('Este depósito ya se aplicó a Otra el 14-dic', 'DEPOSITO_YA_APLICADO', caso as any),
    )
    const abrir = jest.spyOn(abrirCasosMod, 'abrirCasos').mockResolvedValue(1)
    await expect(devolverAviso(INTENTO, STAFF, devolucion({ revision: 1 }))).rejects.toMatchObject({ code: 'DEPOSITO_YA_APLICADO' })

    prismaMock.intentoDePago.findUnique.mockResolvedValue(intento({ estado: 'CONFIRMADO', revision: 3 }))
    prismaMock.depositoRecibido.findUnique.mockResolvedValue(abono({ destino: 'PEDIDO_TERMINAL', venueId: OTRO }))
    await expect(devolverAviso(INTENTO, STAFF, devolucion())).rejects.toMatchObject({ code: 'DEPOSITO_YA_APLICADO' })
    expect(porQueNoSePuede).toHaveBeenLastCalledWith(prismaMock, ABONO, VENUE, { tipo: 'DEVOLUCION', id: INTENTO, venueId: VENUE })
    expect(abrir).toHaveBeenCalledTimes(2)
    abrir.mockRestore()
    expect(prismaMock.intentoDePago.updateMany).not.toHaveBeenCalled()
    expect(darDestino).not.toHaveBeenCalled()
  })

  it('(r13 #3) sin el banco de Avoqado: el abono SÍ se registra primero (familia A) y el 503 sale de darDestino dentro de la transacción; nada más se escribe', async () => {
    ;(bancoDeAvoqado as jest.Mock).mockReturnValue(null)
    const sinBanco = new ServiceUnavailableError(
      'Falta configurar la cuenta de Avoqado de donde salen las devoluciones: no transfieras todavía',
      'FALTA_BANCO_DE_AVOQADO',
    )
    ;(darDestino as jest.Mock).mockRejectedValueOnce(sinBanco)
    await expect(devolverAviso(INTENTO, STAFF, devolucion())).rejects.toBe(sinBanco)
    expect(registrarAbono).toHaveBeenCalledWith(prismaMock, expect.objectContaining({ clave: 'ABC123' }), {
      venueId: VENUE,
      staffId: STAFF,
      registradoEnIntentoId: INTENTO,
    })
    expect(darDestino).toHaveBeenCalledWith(
      prismaMock,
      expect.any(String),
      expect.any(Number),
      expect.anything(),
      expect.objectContaining({ destino: 'DEVOLUCION' }),
    )
    expect(writeLegacyActivityAuditTx).not.toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'PLAN_PAGO_MANUAL_EN_DEVOLUCION' }),
    )
    expect(prismaMock.comprobanteDePago.updateMany).not.toHaveBeenCalled()
  })

  it('AVISADO: registra el abono en ESE aviso, CAS a EN_DEVOLUCION, darDestino DEVOLUCION con la revisión registrada, bitácora; sin plan ni correo', async () => {
    const r = await devolverAviso(INTENTO, STAFF, devolucion())
    expect(registrarAbono).toHaveBeenCalledWith(prismaMock, expect.objectContaining({ clave: 'ABC123', montoCents: 49900 }), {
      venueId: VENUE,
      staffId: STAFF,
      registradoEnIntentoId: INTENTO,
    })
    expect(prismaMock.intentoDePago.updateMany).toHaveBeenCalledWith({
      where: { id: INTENTO, revision: 2, estado: 'AVISADO' },
      data: { estado: 'EN_DEVOLUCION', revision: { increment: 1 }, cerradoPorId: STAFF, cerradoEn: expect.any(Date) },
    })
    expect(darDestino).toHaveBeenCalledWith(
      prismaMock,
      ABONO,
      1,
      { venueId: VENUE, staffId: STAFF },
      { destino: 'DEVOLUCION', motivo: 'Paga su plan con tarjeta', intentoId: INTENTO },
    )
    expect(writeLegacyActivityAuditTx).toHaveBeenCalledWith(
      prismaMock,
      expect.objectContaining({ action: 'PLAN_PAGO_MANUAL_EN_DEVOLUCION', entity: 'IntentoDePago', entityId: INTENTO, staffId: STAFF }),
    )
    expect(r).toMatchObject({ yaEstaba: false, deposito: { destino: 'DEVOLUCION', intentoId: INTENTO } })
    expect(cambiarElPlan).not.toHaveBeenCalled()
    expect(emailService.sendPagoNoLlegoEmail).not.toHaveBeenCalled()
    expect(emailService.sendPagoConfirmadoEmail).not.toHaveBeenCalled()
  })

  it('reenviado con el mismo depósito (EN_DEVOLUCION o DEVUELTO): yaEstaba, sin CAS ni darDestino', async () => {
    for (const estado of ['EN_DEVOLUCION', 'DEVUELTO']) {
      prismaMock.intentoDePago.findUnique.mockResolvedValue(intento({ estado, revision: 3 }))
      prismaMock.depositoRecibido.findUnique.mockResolvedValue(abono({ destino: 'DEVOLUCION', intentoId: INTENTO }))
      await expect(devolverAviso(INTENTO, STAFF, devolucion())).resolves.toMatchObject({
        yaEstaba: true,
        intento: { estado },
        deposito: { id: ABONO },
      })
    }
    expect(prismaMock.intentoDePago.updateMany).not.toHaveBeenCalled()
    expect(darDestino).not.toHaveBeenCalled()
  })

  it('ya CONFIRMADO con ese depósito (ligado a ESTE aviso): 409 AVISO_RESUELTO, nunca yaEstaba, sin consultar el destino ni abrir caso (ajuste de r7)', async () => {
    ;(porQueNoSePuede as jest.Mock).mockResolvedValue(new ConflictError('Ya se aplicó', 'DEPOSITO_YA_APLICADO'))
    prismaMock.intentoDePago.findUnique.mockResolvedValue(intento({ estado: 'CONFIRMADO', revision: 3 }))
    prismaMock.intentoDePago.findUniqueOrThrow.mockResolvedValue(intento({ estado: 'CONFIRMADO', revision: 3 }))
    prismaMock.depositoRecibido.findUnique.mockResolvedValue(abono({ destino: 'PLAN', intentoId: INTENTO }))
    prismaMock.depositoRecibido.findUniqueOrThrow.mockResolvedValue(abono({ destino: 'PLAN', intentoId: INTENTO }))
    await expect(devolverAviso(INTENTO, STAFF, devolucion())).rejects.toMatchObject({ statusCode: 409, code: 'AVISO_RESUELTO' })
    expect(porQueNoSePuede).not.toHaveBeenCalled()
    expect(darDestino).not.toHaveBeenCalled()
  })

  it('otra revisión, o un comprobante marcado fuera del conjunto: 409 AVISO_CAMBIO sin CAS', async () => {
    await expect(devolverAviso(INTENTO, STAFF, devolucion({ revision: 1 }))).rejects.toMatchObject({ code: 'AVISO_CAMBIO' })
    prismaMock.comprobanteDePago.findMany.mockResolvedValue([])
    await expect(devolverAviso(INTENTO, STAFF, devolucion())).rejects.toMatchObject({ code: 'AVISO_CAMBIO' })
    expect(prismaMock.intentoDePago.updateMany).not.toHaveBeenCalled()
  })

  it('(Codex C r1 #2) ningún marcado dice lo capturado: 409 IMPORTE_DISTINTO_AL_AVISO sin CAS; con importeDelBanco igual, reserva y la bitácora lo guarda', async () => {
    ;(registrarAbono as jest.Mock).mockResolvedValue(abono({ montoCents: 50000 }))
    prismaMock.depositoRecibido.findUniqueOrThrow.mockResolvedValue(abono({ montoCents: 50000 }))
    const deposito = { ...devolucion().deposito, montoCents: 50000 }
    await expect(devolverAviso(INTENTO, STAFF, devolucion({ deposito }))).rejects.toMatchObject({
      statusCode: 409,
      code: 'IMPORTE_DISTINTO_AL_AVISO',
      message: 'La dueña avisó $499.00 y capturaste $500.00: revisa el estado de cuenta. Si el banco dice $500.00, confírmalo',
    })
    expect(prismaMock.intentoDePago.updateMany).not.toHaveBeenCalled()
    expect(darDestino).not.toHaveBeenCalled()

    await devolverAviso(INTENTO, STAFF, devolucion({ deposito, importeDelBanco: { recibidoCents: 50000 } }))
    expect(darDestino).toHaveBeenCalled()
    expect(writeLegacyActivityAuditTx).toHaveBeenCalledWith(
      prismaMock,
      expect.objectContaining({
        action: 'PLAN_PAGO_MANUAL_EN_DEVOLUCION',
        data: expect.objectContaining({ importeDelBanco: { recibidoCents: 50000 } }),
      }),
    )
  })

  it('(Codex C r4 #1) pasa lo intentado (la devolución de este aviso) y, si el depósito ya tiene otro destino, abre su caso', async () => {
    const caso = { category: 'SPEI_DESTINO_EN_CONFLICTO', key: `spei-destino-en-conflicto:${ABONO}:${INTENTO}`, venueId: OTRO }
    ;(porQueNoSePuede as jest.Mock).mockResolvedValueOnce(
      new ConflictoConCaso('Este depósito ya se aplicó a Otra el 14-dic', 'DEPOSITO_YA_APLICADO', caso as any),
    )
    const abrir = jest.spyOn(abrirCasosMod, 'abrirCasos').mockResolvedValueOnce(1)
    await expect(devolverAviso(INTENTO, STAFF, devolucion())).rejects.toMatchObject({ code: 'DEPOSITO_YA_APLICADO' })
    expect(porQueNoSePuede).toHaveBeenCalledWith(prismaMock, ABONO, VENUE, { tipo: 'DEVOLUCION', id: INTENTO, venueId: VENUE })
    expect(abrir).toHaveBeenCalledWith(prismaMock, [caso])
    abrir.mockRestore()
    expect(prismaMock.intentoDePago.updateMany).not.toHaveBeenCalled()
  })

  it('depósito usado o de otro negocio: el 409 de C2 (porQueNoSePuede); corregido entre medio: ABONO_CAMBIO — sin CAS', async () => {
    ;(porQueNoSePuede as jest.Mock).mockResolvedValueOnce(new ConflictError('Este depósito ya fue devuelto', 'DEPOSITO_DEVUELTO'))
    await expect(devolverAviso(INTENTO, STAFF, devolucion())).rejects.toMatchObject({ code: 'DEPOSITO_DEVUELTO' })
    prismaMock.depositoRecibido.findUniqueOrThrow.mockResolvedValue(abono({ revision: 2 }))
    await expect(devolverAviso(INTENTO, STAFF, devolucion())).rejects.toMatchObject({ code: 'ABONO_CAMBIO' })
    expect(prismaMock.intentoDePago.updateMany).not.toHaveBeenCalled()
    expect(darDestino).not.toHaveBeenCalled()
  })

  it('CAS perdido: 409 AVISO_CAMBIO sin reservar el depósito', async () => {
    prismaMock.intentoDePago.updateMany.mockResolvedValue({ count: 0 })
    await expect(devolverAviso(INTENTO, STAFF, devolucion())).rejects.toMatchObject({ code: 'AVISO_CAMBIO' })
    expect(darDestino).not.toHaveBeenCalled()
  })

  // Ola 6c: sin el aviso de pago AVISADO, el «tu plan vence» vuelve a aplicar (como con «No llegó»).
  it('(ola 6c) toma el candado de obligaciones antes de escribir y registra el aviso del día en SU transacción, con el reloj del CAS; tx de hasta 30 s', async () => {
    await devolverAviso(INTENTO, STAFF, devolucion())
    const candado = prismaMock.$queryRaw.mock.calls.findIndex(
      ([sql, llave]: unknown[]) => /pg_advisory_xact_lock/.test((sql as string[]).join('?')) && llave === `stripe-obligaciones:${VENUE}`,
    )
    expect(candado).toBeGreaterThanOrEqual(0)
    const enCandado = prismaMock.$queryRaw.mock.invocationCallOrder[candado]
    expect(enCandado).toBeLessThan(prismaMock.intentoDePago.updateMany.mock.invocationCallOrder[0])
    expect(enCandado).toBeLessThan((darDestino as jest.Mock).mock.invocationCallOrder[0])
    // La relectura de la transacción principal (después de registrar el abono) ya va bajo el candado.
    expect(enCandado).toBeLessThan(prismaMock.intentoDePago.findUniqueOrThrow.mock.invocationCallOrder[0])
    expect(prismaMock.$transaction).toHaveBeenLastCalledWith(expect.any(Function), expect.objectContaining({ timeout: 30_000 }))

    const reloj = prismaMock.intentoDePago.updateMany.mock.calls[0][0].data.cerradoEn
    expect(registrarAvisoDelDia).toHaveBeenCalledWith(VENUE, reloj, prismaMock)
    expect((registrarAvisoDelDia as jest.Mock).mock.invocationCallOrder[0]).toBeGreaterThan(
      prismaMock.intentoDePago.updateMany.mock.invocationCallOrder[0],
    )

    // Si registrar falla, la devolución no se confirma.
    ;(registrarAvisoDelDia as jest.Mock).mockRejectedValueOnce(new Error('base caída'))
    await expect(devolverAviso(INTENTO, STAFF, devolucion())).rejects.toThrow('base caída')
  })

  it('(ola 6c) una espera vencida del candado es 409 COBRO_EN_CURSO, sin CAS ni darDestino; el abono ya quedó registrado (familia A)', async () => {
    prismaMock.$queryRaw.mockImplementation((async (sql: string[], llave?: unknown) => {
      if (/pg_advisory_xact_lock/.test(sql.join('?')) && llave === `stripe-obligaciones:${VENUE}`)
        throw Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' })
      return [{ id: INTENTO }]
    }) as never)
    await expect(devolverAviso(INTENTO, STAFF, devolucion())).rejects.toMatchObject({ statusCode: 409, code: 'COBRO_EN_CURSO' })
    expect(registrarAbono).toHaveBeenCalled()
    expect(prismaMock.intentoDePago.updateMany).not.toHaveBeenCalled()
    expect(darDestino).not.toHaveBeenCalled()
    expect(registrarAvisoDelDia).not.toHaveBeenCalled()
  })

  it('los comprobantes que no se marcan pasan a un aviso SIN_INSTRUCCION nuevo, con su bitácora', async () => {
    prismaMock.comprobanteDePago.count.mockResolvedValue(1)
    prismaMock.comprobanteDePago.updateMany.mockResolvedValue({ count: 1 })
    prismaMock.intentoDePago.findUnique.mockImplementation(({ where }: { where: { id?: string; folio?: string } }) =>
      Promise.resolve(where.folio ? null : intento()),
    )
    prismaMock.intentoDePago.create.mockImplementation(({ data }: { data: object }) =>
      Promise.resolve({ id: 'cavisonuevo00000000000001', ...data }),
    )
    await devolverAviso(INTENTO, STAFF, devolucion())
    expect(prismaMock.comprobanteDePago.updateMany).toHaveBeenCalledWith({
      where: { intentoId: { in: [INTENTO] }, id: { notIn: [COMPROBANTE] } },
      data: { intentoId: 'cavisonuevo00000000000001' },
    })
    expect(writeLegacyActivityAuditTx).toHaveBeenCalledWith(
      prismaMock,
      expect.objectContaining({ action: 'PLAN_AVISO_SEPARADO', entityId: 'cavisonuevo00000000000001' }),
    )
  })
})
