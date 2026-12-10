// Casos de dinero — superadmin: listar y cerrar.
import { NextFunction, Request, Response } from 'express'
import { closeMoneyCase, listMoneyCases } from '../../services/superadmin/moneyCases.service'

export async function list(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { estado, cursor, limit } = req.query as unknown as { estado: 'abiertos' | 'cerrados'; cursor?: string; limit: number }
    res.json({ success: true, data: await listMoneyCases({ estado, cursor, limit }) })
  } catch (error) {
    next(error)
  }
}

export async function close(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    // El actor sale de `authContext` (lo pone el middleware de autenticación), no de `req.user`.
    const staffId: string = (req as any).authContext.userId
    const { tipo, texto, montoVisto } = req.body
    res.json({ success: true, data: await closeMoneyCase({ id: req.params.id, tipo, texto, montoVisto, staffId }) })
  } catch (error) {
    next(error)
  }
}
