/**
 * Huella en lugar del PIN (hz:45c542ef:D1), Task 3: «este PIN debe ser de ESTA persona». Una sola regla para las 8 rutas del PIN
 * (cambiar de usuario, autorización de gerente, destapar el candado y las cinco del checador).
 *
 *  · UN solo rechazo para el PIN de otra persona, el PIN inexistente, la huella quitada y la revisión vieja: misma respuesta
 *    exacta (código, estado y texto), sin oráculo (Codex r3 #16, #18);
 *  · sólo el rechazo con el PIN CORRECTO de esa persona devuelve el intento al limitador (`pinAcerto`, r3 #15).
 */
import { prismaMock } from '@tests/__helpers__/setup'
import { TEXTOS_DE_HUELLA } from '@/services/mobile/dactilar/plantillaDactilar.service'
import { RechazoDeHuellaError, huellaDelCuerpo, marcarSiElPinAcerto, revisarPinDeLaHuella } from '@/services/mobile/dactilar/pinDeLaHuella'

const VENUE = 'cvenue000000000000000000a'
const OTRA_SUCURSAL = 'cvenue000000000000000000b'
const ANA = 'csvana0000000000000000000'
const BETO = 'csvbeto000000000000000000'
const REV = 'crevision000000000000000a'
const REV_VIEJA = 'crevision000000000000000b'

const llamar = (over: Record<string, unknown> = {}) =>
  revisarPinDeLaHuella({ venueId: VENUE, paraStaffVenueId: ANA, huellaRevision: REV, encontrado: { staffVenueId: ANA }, ...over } as any)

const vigente = (over: Record<string, unknown> = {}) => ({ venueId: VENUE, revision: REV, quitadaAt: null, ...over })

/** Lo que ve quien llama: el estado, el código y el texto. Tiene que ser IGUAL en todos los rechazos. */
const comoSeVe = (e: any) => ({ statusCode: e.statusCode, code: e.code, message: e.message })
async function rechazo(p: Promise<unknown>) {
  try {
    await p
  } catch (e) {
    return e as RechazoDeHuellaError
  }
  throw new Error('no rechazó')
}

beforeEach(() => {
  jest.clearAllMocks()
  prismaMock.plantillaDactilar.findUnique.mockResolvedValue(vigente() as any)
})

describe('revisarPinDeLaHuella', () => {
  it('con la huella vigente de esa persona y su revisión, deja pasar (y busca por el índice único de la persona)', async () => {
    await expect(llamar()).resolves.toBeUndefined()
    expect(prismaMock.plantillaDactilar.findUnique).toHaveBeenCalledWith(expect.objectContaining({ where: { staffVenueId: ANA } }))
  })

  it('🔴 PIN inexistente o de otra persona (la búsqueda ya filtró por su id y no encontró) ⇒ 422 HUELLA_PIN_VIEJO, sin tocar la base', async () => {
    const e = await rechazo(llamar({ encontrado: null }))
    expect(comoSeVe(e)).toEqual({ statusCode: 422, code: 'HUELLA_PIN_VIEJO', message: TEXTOS_DE_HUELLA.HUELLA_PIN_VIEJO })
    expect(e.pinAcerto).toBe(false) // un PIN ajeno o inventado SÍ gasta intento, como hoy
    expect(prismaMock.plantillaDactilar.findUnique).not.toHaveBeenCalled()
  })

  it('🔴 una fila encontrada que no es la de `paraStaffVenueId` se trata como PIN de otra persona', async () => {
    const e = await rechazo(llamar({ encontrado: { staffVenueId: BETO } }))
    expect(e.code).toBe('HUELLA_PIN_VIEJO')
    expect(e.pinAcerto).toBe(false)
  })

  it.each([
    ['sin huella registrada', null],
    ['huella quitada', vigente({ quitadaAt: new Date() })],
    ['revisión vieja (la huella se volvió a registrar)', vigente({ revision: REV_VIEJA })],
    ['huella de otra sucursal', vigente({ venueId: OTRA_SUCURSAL })],
  ])('🔴 PIN correcto pero %s ⇒ el MISMO rechazo, y SÍ devuelve el intento', async (_caso, fila) => {
    prismaMock.plantillaDactilar.findUnique.mockResolvedValue(fila as any)
    const e = await rechazo(llamar())
    expect(comoSeVe(e)).toEqual({ statusCode: 422, code: 'HUELLA_PIN_VIEJO', message: TEXTOS_DE_HUELLA.HUELLA_PIN_VIEJO })
    expect(e.pinAcerto).toBe(true)
  })

  it('🔴 sin oráculo: los cinco rechazos se ven EXACTAMENTE igual', async () => {
    const vistos = []
    vistos.push(comoSeVe(await rechazo(llamar({ encontrado: null }))))
    vistos.push(comoSeVe(await rechazo(llamar({ encontrado: { staffVenueId: BETO } }))))
    for (const fila of [null, vigente({ quitadaAt: new Date() }), vigente({ revision: REV_VIEJA })]) {
      prismaMock.plantillaDactilar.findUnique.mockResolvedValue(fila as any)
      vistos.push(comoSeVe(await rechazo(llamar())))
    }
    expect(new Set(vistos.map(v => JSON.stringify(v))).size).toBe(1)
  })

  it('el texto es el de Task 2 (una sola fuente de verdad: no se desvía)', async () => {
    expect(TEXTOS_DE_HUELLA.HUELLA_PIN_VIEJO).toBe('No pude usar tu huella: escribe tu PIN')
    expect((await rechazo(llamar({ encontrado: null }))).message).toBe('No pude usar tu huella: escribe tu PIN')
  })
})

describe('marcarSiElPinAcerto', () => {
  it('pone res.locals.pinAcerto sólo con el rechazo de un PIN correcto', () => {
    const res: any = { locals: {} }
    marcarSiElPinAcerto(res, new RechazoDeHuellaError(false))
    marcarSiElPinAcerto(res, new Error('otra cosa'))
    marcarSiElPinAcerto(res, undefined)
    expect(res.locals.pinAcerto).toBeUndefined()
    marcarSiElPinAcerto(res, new RechazoDeHuellaError(true))
    expect(res.locals.pinAcerto).toBe(true)
  })

  it('no truena si la respuesta no trae locals (un fake de prueba)', () => {
    const res: any = {}
    marcarSiElPinAcerto(res, new RechazoDeHuellaError(true))
    expect(res.locals.pinAcerto).toBe(true)
  })
})

describe('huellaDelCuerpo (el checador no gana Zod: lee el cuerpo a mano)', () => {
  const ok = { paraStaffVenueId: ANA, huellaRevision: REV }

  it.each([[undefined], [{}], [{ pin: '1234' }], [{ paraStaffVenueId: null }], [{ paraStaffVenueId: null, huellaRevision: null }]])(
    'ausente o null ⇒ null (idéntico a hoy): %j',
    cuerpo => {
      expect(huellaDelCuerpo(cuerpo)).toBeNull()
    },
  )

  it('🔴 sin `paraStaffVenueId`, una `huellaRevision` suelta se ignora (idéntico a hoy)', () => {
    expect(huellaDelCuerpo({ huellaRevision: REV })).toBeNull()
    expect(huellaDelCuerpo({ paraStaffVenueId: null, huellaRevision: REV })).toBeNull()
  })

  it('con los dos campos ⇒ los devuelve', () => {
    expect(huellaDelCuerpo(ok)).toEqual(ok)
  })

  it.each([
    ['no es texto', { ...ok, paraStaffVenueId: 123 }],
    ['es un objeto (filtro de Prisma)', { ...ok, paraStaffVenueId: { not: null } }],
    ['no es un cuid', { ...ok, paraStaffVenueId: 'x1' }],
    ['texto vacío', { ...ok, paraStaffVenueId: '' }],
    ['falta la revisión', { paraStaffVenueId: ANA }],
    ['la revisión es null', { paraStaffVenueId: ANA, huellaRevision: null }],
    ['la revisión no es un cuid', { ...ok, huellaRevision: 'viejo' }],
    ['la revisión es un objeto', { ...ok, huellaRevision: { not: null } }],
    ['la revisión suelta no es un cuid (la misma regla que el esquema de las otras tres rutas)', { huellaRevision: 7 }],
  ])('otro tipo ⇒ 400 (%s)', (_caso, cuerpo) => {
    expect(() => huellaDelCuerpo(cuerpo)).toThrow(expect.objectContaining({ statusCode: 400 }))
  })
})
