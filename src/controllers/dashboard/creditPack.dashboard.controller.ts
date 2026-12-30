import { Request, Response, NextFunction } from 'express'
import * as creditPackService from '../../services/dashboard/creditPack.dashboard.service'
import { firmarFotoDelPaquete } from '../../services/shared/creditPacksOnPaidOrder'
import { cambiarVencimiento } from '../../services/credits/cambiarVencimiento'
import { llaveDeLaPeticion } from '../../services/credits/llaveDelMovimiento'
import { clasesQueNoAceptanPaquetes } from '../../services/credits/paqueteVendible'
import { BadRequestError, ForbiddenError } from '../../errors/AppError'
import { tienePermisoEnElVenue } from '../../middlewares/permissionFlag.middleware'
import { veElContacto } from '@/middlewares/veElContacto'

/**
 * La sucursal de la URL (`/venues/:venueId/...`), no la del token: con dos pestañas en sucursales distintas la cookie es una
 * sola, y la del token es la de la última pestaña que cambió de sucursal. `checkPermission` ya autorizó la de la URL
 * (19-oct-2026). Mismo patrón que classSession/reservation/staffPay.
 */
function resolveVenueId(req: Request): string {
  const venueId = req.params.venueId
  if (!venueId) throw new BadRequestError('Falta el ID de la sucursal en la ruta')
  return venueId
}

// ==========================================
// CREDIT PACK DASHBOARD CONTROLLER
// ==========================================

// ---- CRUD ----

export async function getCreditPacks(req: Request, res: Response, next: NextFunction) {
  try {
    const venueId = resolveVenueId(req)
    const packs = await creditPackService.getCreditPacks(venueId)
    // `saleProof`: el POS de ANDROID lee esta lista. Es la foto firmada de lo que hoy se vende; la devuelve al entregar (D4).
    // hz:3a184f5b:D5: `clasesSinPaquetes` (campo nuevo) dice qué clases impiden venderlo; vacío = se vende. La foto se sigue firmando:
    // lo que una caja ya tenga en su carrito se cobra y se entrega igual (las apps viejas no leen el campo nuevo).
    res.json(
      packs.map(pack => ({
        ...pack,
        clasesSinPaquetes: clasesQueNoAceptanPaquetes(pack.items),
        saleProof: pack.active ? firmarFotoDelPaquete(pack) : null,
      })),
    )
  } catch (error) {
    next(error)
  }
}

export async function getCreditPackById(req: Request, res: Response, next: NextFunction) {
  try {
    const venueId = resolveVenueId(req)
    const pack = await creditPackService.getCreditPackById(venueId, req.params.packId)
    res.json(pack)
  } catch (error) {
    next(error)
  }
}

export async function createCreditPack(req: Request, res: Response, next: NextFunction) {
  try {
    const venueId = resolveVenueId(req)
    const pack = await creditPackService.createCreditPack(venueId, req.body)
    res.status(201).json(pack)
  } catch (error) {
    next(error)
  }
}

export async function updateCreditPack(req: Request, res: Response, next: NextFunction) {
  try {
    const venueId = resolveVenueId(req)
    const pack = await creditPackService.updateCreditPack(venueId, req.params.packId, req.body)
    res.json(pack)
  } catch (error) {
    next(error)
  }
}

export async function deactivateCreditPack(req: Request, res: Response, next: NextFunction) {
  try {
    const venueId = resolveVenueId(req)
    await creditPackService.deactivateCreditPack(venueId, req.params.packId)
    res.status(204).send()
  } catch (error) {
    next(error)
  }
}

// ---- Purchases & Transactions ----

/** Lo devuelto de un paquete es dinero de los pagos: sale con su permiso, como en el folio (`creditPackFolio.controller.ts`). */
const conImportes = async (req: Request, venueId: string) => ({
  conImportes: await tienePermisoEnElVenue(req, venueId, 'payments:read'),
  sinContacto: !(await veElContacto(req)),
})

export async function getPurchases(req: Request, res: Response, next: NextFunction) {
  try {
    const venueId = resolveVenueId(req)
    const result = await creditPackService.getCustomerPurchases(venueId, req.query as any, await conImportes(req, venueId))
    res.json(result)
  } catch (error) {
    next(error)
  }
}

export async function getCustomerPurchases(req: Request, res: Response, next: NextFunction) {
  try {
    const venueId = resolveVenueId(req)
    const { customerId } = req.params
    const result = await creditPackService.getCustomerPurchases(
      venueId,
      { customerId, ...((req.query as any) || {}) },
      await conImportes(req, venueId),
    )
    res.json(result)
  } catch (error) {
    next(error)
  }
}

export async function getTransactions(req: Request, res: Response, next: NextFunction) {
  try {
    const venueId = resolveVenueId(req)
    const result = await creditPackService.getTransactionHistory(venueId, req.query as any, { sinContacto: !(await veElContacto(req)) })
    res.json(result)
  } catch (error) {
    next(error)
  }
}

// ---- Manual Operations ----

export async function redeemItem(req: Request, res: Response, next: NextFunction) {
  try {
    const venueId = resolveVenueId(req)
    const { userId } = (req as any).authContext
    const { balanceId } = req.params
    const { reason, quantity, lastSeenTransactionId } = req.body || {}

    // Get staffVenueId for createdBy
    const staffVenueId = await getStaffVenueId(venueId, userId)

    const result = await creditPackService.redeemItemManually(
      venueId,
      balanceId,
      staffVenueId,
      reason,
      llaveDeLaPeticion(req),
      quantity,
      lastSeenTransactionId,
    )
    res.json(result)
  } catch (error) {
    next(error)
  }
}

export async function adjustBalance(req: Request, res: Response, next: NextFunction) {
  try {
    const venueId = resolveVenueId(req)
    const { userId } = (req as any).authContext
    const { balanceId } = req.params
    const { quantity, reason, lastSeenTransactionId } = req.body

    const staffVenueId = await getStaffVenueId(venueId, userId)

    const result = await creditPackService.adjustItemBalance(
      venueId,
      balanceId,
      quantity,
      reason,
      staffVenueId,
      llaveDeLaPeticion(req),
      lastSeenTransactionId,
    )
    res.json(result)
  } catch (error) {
    next(error)
  }
}

export async function refundPurchase(req: Request, res: Response, next: NextFunction) {
  try {
    const venueId = resolveVenueId(req)
    const { userId } = (req as any).authContext
    const { purchaseId } = req.params
    const { reason } = req.body

    const staffVenueId = await getStaffVenueId(venueId, userId)

    const result = await creditPackService.refundPurchase(venueId, purchaseId, staffVenueId, reason)
    res.json(result)
  } catch (error) {
    next(error)
  }
}

export async function changeExpiration(req: Request, res: Response, next: NextFunction) {
  try {
    const { userId } = (req as any).authContext
    // Su único rastro es la bitácora, que firma con la persona: el dueño sin ficha en esta sucursal también puede.
    res.json(await cambiarVencimiento(resolveVenueId(req), req.params.purchaseId, req.body, userId))
  } catch (error) {
    next(error)
  }
}

// El StaffVenue de quien opera: es el autor del movimiento. El dueño de la organización o un superadmin pueden pasar
// `checkPermission` sin tener fila en esta sucursal; sin autor, el panel mostraría el canje como «Cliente (reserva)» y el
// reembolso quedaría sin responsable (Codex r2, 19-oct). Se dice claro en vez de tronar con 500 o registrar a nadie.
async function getStaffVenueId(venueId: string, userId: string): Promise<string> {
  const prisma = (await import('../../utils/prismaClient')).default
  const sv = await prisma.staffVenue.findUnique({
    where: { staffId_venueId: { staffId: userId, venueId } },
    select: { id: true },
  })
  if (!sv) throw new ForbiddenError('Para operar paquetes en esta sucursal necesitas estar dado de alta en ella.')
  return sv.id
}
