import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Request, Response } from 'express';
import { PedidoReposicionController } from './pedido-reposicion.controller';
import { PedidoReposicionService } from '../services/pedido-reposicion.service';
import { SucursalAlcance } from '../services/sucursal-alcance.service';

vi.mock('../services/pedido-reposicion.service');

describe('PedidoReposicionController', () => {
  let controller: PedidoReposicionController;
  let req: any;
  let res: Partial<Response>;
  const TENANT_ID = 'tenant-123';
  const AUTH_ID = 'auth-123';
  const USUARIO_ID = 'usuario-123';
  const ALCANCE: SucursalAlcance = {
    authId: AUTH_ID,
    usuarioId: USUARIO_ID,
    tenantId: TENANT_ID,
    sucursalIds: ['s-1'],
    sucursalesActivasIds: ['s-1'],
  };

  beforeEach(() => {
    controller = new PedidoReposicionController();
    req = {
      user: { id: AUTH_ID } as any,
      alcance: ALCANCE,
      query: {},
      body: {},
    };
    res = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn(),
    };
  });

  describe('getAll', () => {
    it('debería retornar todos los pedidos cuando no se pasa limit', async () => {
      const mockData = [{ id: 'pr-1', estado: 'pendiente' }];
      vi.mocked(PedidoReposicionService.prototype.getAll).mockResolvedValue(mockData as any);

      await controller.getAll(req, res as Response);

      expect(PedidoReposicionService.prototype.getAll).toHaveBeenCalledWith(TENANT_ID, undefined, ALCANCE);
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({ status: 'success', data: mockData });
    });

    it('debería filtrar por sucursalId', async () => {
      const mockData: unknown[] = [];
      vi.mocked(PedidoReposicionService.prototype.getAll).mockResolvedValue(mockData as any);

      req.query = { sucursalId: 's-1' };
      await controller.getAll(req, res as Response);

      expect(PedidoReposicionService.prototype.getAll).toHaveBeenCalledWith(TENANT_ID, 's-1', ALCANCE);
    });

    it('debería retornar 403 si consulta una sucursal fuera de alcance', async () => {
      req.query = { sucursalId: 's-ajena' };
      await controller.getAll(req, res as Response);

      expect(res.status).toHaveBeenCalledWith(403);
    });

    it('debería retornar 500 ante un error', async () => {
      vi.mocked(PedidoReposicionService.prototype.getAll).mockRejectedValue(new Error('DB Error'));

      await controller.getAll(req, res as Response);

      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({ status: 'error', message: 'DB Error' });
    });
  });

  describe('getById', () => {
    it('debería retornar 200 con el detalle del pedido', async () => {
      const mockPedido = { id: 'pr-1', estado: 'pendiente', items: [], compras: [] };
      vi.mocked(PedidoReposicionService.prototype.getById).mockResolvedValue(mockPedido as any);
      req.params = { id: 'pr-1' };

      await controller.getById(req, res as Response);

      expect(PedidoReposicionService.prototype.getById).toHaveBeenCalledWith(TENANT_ID, 'pr-1', ALCANCE);
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({ status: 'success', data: mockPedido });
    });

    it('debería retornar 404 si el pedido no existe', async () => {
      vi.mocked(PedidoReposicionService.prototype.getById).mockResolvedValue(null as any);
      req.params = { id: 'pr-404' };

      await controller.getById(req, res as Response);

      expect(res.status).toHaveBeenCalledWith(404);
    });
  });

  describe('create', () => {
    it('debería crear un pedido multi-ítem sin proveedor y retornar 201', async () => {
      const mockCreado = { id: 'pr-1', estado: 'pendiente', items: [{ producto_sucursal_id: 'ps-1', cantidad: 10 }] };
      vi.mocked(PedidoReposicionService.prototype.crear).mockResolvedValue(mockCreado as any);

      req.body = {
        sucursal_id: 's-1',
        items: [
          { producto_sucursal_id: 'ps-1', cantidad: 10 },
          { producto_sucursal_id: 'ps-2', cantidad: 5 },
        ],
      };
      await controller.create(req, res as Response);

      expect(PedidoReposicionService.prototype.crear).toHaveBeenCalledWith(TENANT_ID, USUARIO_ID, {
        sucursal_id: 's-1',
        proveedor_id: null,
        items: [
          { producto_sucursal_id: 'ps-1', cantidad: 10 },
          { producto_sucursal_id: 'ps-2', cantidad: 5 },
        ],
      }, ALCANCE);
      expect(res.status).toHaveBeenCalledWith(201);
      expect(res.json).toHaveBeenCalledWith({ status: 'success', data: mockCreado });
    });

    it('debería retornar 400 si no se envían items', async () => {
      req.body = { sucursal_id: 's-1', items: [] };
      await controller.create(req, res as Response);

      expect(res.status).toHaveBeenCalledWith(400);
    });

    it('debería retornar 400 si falta producto_sucursal_id en algún ítem', async () => {
      req.body = { items: [{ cantidad: 10 }] };
      await controller.create(req, res as Response);

      expect(res.status).toHaveBeenCalledWith(400);
    });

    it('debería retornar 400 si hay productos repetidos en el mismo pedido', async () => {
      req.body = {
        items: [
          { producto_sucursal_id: 'ps-1', cantidad: 3 },
          { producto_sucursal_id: 'ps-1', cantidad: 4 },
        ],
      };
      await controller.create(req, res as Response);

      expect(res.status).toHaveBeenCalledWith(400);
    });

    it('debería retornar 400 si cantidad es 0 o negativa', async () => {
      req.body = { items: [{ producto_sucursal_id: 'ps-1', cantidad: 0 }] };
      await controller.create(req, res as Response);

      expect(res.status).toHaveBeenCalledWith(400);
    });

    it('debería retornar 500 ante un error genérico', async () => {
      vi.mocked(PedidoReposicionService.prototype.crear).mockRejectedValue(new Error('DB Error'));

      req.body = { items: [{ producto_sucursal_id: 'ps-1', cantidad: 10 }] };
      await controller.create(req, res as Response);

      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({ status: 'error', message: 'DB Error' });
    });
  });
});
