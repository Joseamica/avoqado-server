import type { NextFunction, Request, RequestHandler, Response } from 'express'
import prisma from '@/utils/prismaClient'
import AppError, { ForbiddenError } from '@/errors/AppError'
import { veLosCostos } from './ocultarCostos.middleware'

/**
 * Lo que GUARDA quien no ve costos (hz:e255fb63:D1): cambia el nombre o el precio de venta de lo que quiera, y el costo se queda como está. Va
 * antes de validar el cuerpo: una pantalla que no recibió el costo lo manda vacío o `null`, y eso no es una orden de borrarlo.
 */
const NO_PUEDE_CAMBIARLO = 'Tu puesto no puede cambiar costos. Pídeselo a un gerente.'
const TIENE_COSTO = 'Este producto tiene un costo guardado. Pídele a quien ve los costos que haga este cambio.'

type Fila = Record<string, unknown>
const esFila = (v: unknown): v is Fila => typeof v === 'object' && v !== null && !Array.isArray(v)

/** Quita de `fila` el costo que no dice nada nuevo; uno distinto del guardado es un 403. */
function quitarCosto(fila: unknown, campo: string, guardado: unknown = null): void {
  if (!esFila(fila) || !(campo in fila)) return
  const v = fila[campo]
  const vacio = v === null || v === undefined || (typeof v === 'string' && v.trim() === '')
  if (!vacio && (guardado === null || guardado === undefined || Number(v) !== Number(guardado)))
    throw new ForbiddenError(NO_PUEDE_CAMBIARLO, 'COSTOS_OCULTOS')
  delete fila[campo]
}

const siNoVeCostos =
  (hacer: (req: Request) => void | Promise<void>): RequestHandler =>
  async (req: Request, _res: Response, next: NextFunction) => {
    try {
      if (!(await veLosCostos(req))) await hacer(req)
      next()
    } catch (error) {
      next(error)
    }
  }

/** Dónde vienen los productos o variantes que NACEN en este cuerpo: nacen «sin costo», y uno escrito es un 403. */
export const altaSinCosto = (filas: (body: any) => unknown[] = body => [body]): RequestHandler =>
  siNoVeCostos(req => filas(req.body ?? {}).forEach(f => quitarCosto(f, 'cost')))

/**
 * Editar un producto. Pasar de pieza a kilo, o de receta a cantidad, vacía a propósito el costo de antes: quien no lo ve no se entera de que lo
 * borró, así que ese cambio lo hace quien sí. `producto`: dónde vienen los campos del producto y a qué método pasa.
 */
export const edicionSinCosto = (
  producto: (body: any) => { campos?: Fila; metodo?: unknown } = body => ({ campos: body, metodo: body?.inventoryMethod }),
): RequestHandler =>
  siNoVeCostos(async req => {
    const { campos, metodo } = producto(req.body ?? {})
    const actual = await prisma.product.findFirst({
      where: { id: req.params.productId, venueId: req.params.venueId },
      select: { cost: true, soldByWeight: true, inventoryMethod: true, recipe: { select: { totalCost: true } } },
    })
    if (!actual) return // el 404 lo da la ruta
    quitarCosto(campos, 'cost', actual.cost)
    const cambiaDePiezaAKilo = typeof campos?.soldByWeight === 'boolean' && campos.soldByWeight !== actual.soldByWeight
    const dejaLaReceta = metodo === 'QUANTITY' && actual.inventoryMethod === 'RECIPE'
    if ((cambiaDePiezaAKilo && Number(actual.cost ?? 0) !== 0) || (dejaLaReceta && Number(actual.recipe?.totalCost ?? 0) !== 0))
      throw new AppError(TIENE_COSTO, 409, true, 'COSTO_GUARDADO')
  })

/** El alta del asistente: con existencias pide lo que costaron; sin ellas, el producto nace «sin costo». */
export const altaConPiezasSinCosto: RequestHandler = siNoVeCostos(req => {
  if (req.body?.simpleStock) throw new ForbiddenError(NO_PUEDE_CAMBIARLO, 'COSTOS_OCULTOS')
  quitarCosto(req.body?.product, 'cost')
})

/** Editar un insumo: nombre, mínimos y proveedor sí; su costo, no. */
export const insumoSinCosto: RequestHandler = siNoVeCostos(async req => {
  const actual = await prisma.rawMaterial.findFirst({
    where: { id: req.params.rawMaterialId, venueId: req.params.venueId },
    select: { costPerUnit: true, avgCostPerUnit: true },
  })
  for (const campo of ['costPerUnit', 'avgCostPerUnit'] as const) quitarCosto(req.body, campo, actual?.[campo])
})

/** Importar el menú con una columna de costos: se importa todo lo demás y la respuesta dice que esa columna no se usó. */
export const importarSinCosto: RequestHandler = async (req, res, next) => {
  try {
    if (!(await veLosCostos(req))) {
      for (const categoria of Array.isArray(req.body?.categories) ? req.body.categories : [])
        for (const p of Array.isArray(categoria?.products) ? categoria.products : [])
          if (esFila(p) && 'cost' in p) {
            if (p.cost != null) res.locals.costosSinUsar = true
            delete p.cost
          }
    }
    next()
  } catch (error) {
    next(error)
  }
}

/** «Recibir» o «Devolver» piezas sin una orden: ahí una persona dice cuánto costaron. Contar, ajustar y la merma no lo necesitan. */
export const entradaConCosto: RequestHandler = siNoVeCostos(req => {
  if (req.body?.type === 'PURCHASE' || req.body?.unitCost != null)
    throw new ForbiddenError('Para recibir sin una orden de compra necesitas ver costos. Pídeselo a un gerente.', 'COSTOS_OCULTOS')
})

/** En la caja, «Enviar orden» y aprobarla son un cambio de estado: es el pedido con sus precios. Cancelar, rechazar o marcarla recibida, no. */
export const ordenEnviadaConCostos: RequestHandler = siNoVeCostos(req => {
  if (['APPROVED', 'SENT', 'CONFIRMED'].includes(String(req.body?.status)))
    throw new ForbiddenError('Para enviar una orden de compra necesitas ver costos. Pídeselo a un gerente.', 'COSTOS_OCULTOS')
})
