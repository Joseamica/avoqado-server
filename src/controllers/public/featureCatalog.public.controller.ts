import { Request, Response, NextFunction } from 'express'
import { listFeatureCatalogVigente } from '@/services/launchCampaigns/featureCatalog.service'

export async function getFeatureCatalog(req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    res.set('Cache-Control', 'public, max-age=60')
    res.json({ success: true, data: await listFeatureCatalogVigente(req.query) })
  } catch (error) {
    next(error)
  }
}
