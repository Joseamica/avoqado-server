import { NextFunction, Request, Response } from 'express'
import { zonaHorariaDeCoordenadas } from '../../services/dashboard/zonaHoraria.dashboard.service'

/** GET /dashboard/timezone?latitude=&longitude= (la query ya viene validada y en número). */
export async function getTimezoneByLocation(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const { latitude, longitude } = req.query as unknown as { latitude: number; longitude: number }
    res.json({ timezone: await zonaHorariaDeCoordenadas(latitude, longitude) })
  } catch (error) {
    next(error)
  }
}
