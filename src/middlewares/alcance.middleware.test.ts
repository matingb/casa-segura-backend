import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Request, Response, NextFunction } from 'express';
import { alcanceMiddleware } from './alcance.middleware';
import { resolverSucursalAlcance, SucursalAlcance } from '../services/sucursal-alcance.service';
import { CatalogoError } from '../utils/errors';

vi.mock('../services/sucursal-alcance.service');

describe('alcance.middleware', () => {
  let req: Partial<Request>;
  let res: Partial<Response>;
  let next: NextFunction;

  const ALCANCE: SucursalAlcance = {
    authId: 'auth-123',
    usuarioId: 'usuario-123',
    tenantId: 'tenant-123',
    sucursalIds: ['s-1'],
    sucursalesActivasIds: ['s-1'],
  };

  beforeEach(() => {
    vi.clearAllMocks();
    req = {
      user: { id: 'auth-123' } as any,
    };
    res = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn(),
    };
    next = vi.fn();
  });

  it('debería devolver 401 si no hay usuario autenticado en req.user', async () => {
    req.user = undefined;

    await alcanceMiddleware(req as Request, res as Response, next);

    expect(res.status).toHaveBeenCalledWith(401);
    expect(res.json).toHaveBeenCalledWith({ status: 'error', message: 'Authentication token missing' });
    expect(next).not.toHaveBeenCalled();
  });

  it('debería adjuntar req.alcance y continuar si resolverSucursalAlcance tiene éxito', async () => {
    vi.mocked(resolverSucursalAlcance).mockResolvedValue(ALCANCE);

    await alcanceMiddleware(req as Request, res as Response, next);

    expect(resolverSucursalAlcance).toHaveBeenCalledWith('auth-123');
    expect(req.alcance).toEqual(ALCANCE);
    expect(next).toHaveBeenCalled();
  });

  it('debería responder con el status y code de CatalogoError si el usuario no tiene permiso', async () => {
    vi.mocked(resolverSucursalAlcance).mockRejectedValue(
      new CatalogoError('La cuenta no tiene acceso a este recurso.', 'SIN_PERMISO', 403)
    );

    await alcanceMiddleware(req as Request, res as Response, next);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({
      status: 'error',
      message: 'La cuenta no tiene acceso a este recurso.',
      code: 'SIN_PERMISO',
    });
    expect(next).not.toHaveBeenCalled();
  });

  it('debería responder con 500 ante un error inesperado', async () => {
    vi.mocked(resolverSucursalAlcance).mockRejectedValue(new Error('DB failure'));

    await alcanceMiddleware(req as Request, res as Response, next);

    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith({ status: 'error', message: 'DB failure' });
    expect(next).not.toHaveBeenCalled();
  });
});
