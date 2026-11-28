import { Request, Response, NextFunction } from 'express';
import { resolverSucursalAlcance } from '../services/sucursal-alcance.service';
import { CatalogoError } from '../utils/errors';
import { errorResponse } from '../utils/response';

export const alcanceMiddleware = async (
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> => {
  try {
    if (!req.user?.id) {
      res.status(401).json(errorResponse('Authentication token missing'));
      return;
    }
    req.alcance = await resolverSucursalAlcance(req.user.id);
    next();
  } catch (error: unknown) {
    if (error instanceof CatalogoError) {
      res.status(error.status).json({ ...errorResponse(error.message), code: error.code });
      return;
    }
    const message = error instanceof Error ? error.message : 'Internal server error';
    console.error('[alcanceMiddleware]:', error);
    res.status(500).json(errorResponse(message));
  }
};
