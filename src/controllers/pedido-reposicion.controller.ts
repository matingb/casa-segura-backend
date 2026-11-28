import { Response } from 'express';
import { PedidoReposicionService } from '../services/pedido-reposicion.service';
import { PedidoReposicionFiltros, PedidoReposicionItemInput } from '../repositories/pedido-reposicion.repository';
import { errorResponse, successResponse, paginatedResponse } from '../utils/response';
import { normalizePaginationLimit } from '../utils/pagination';
import { TypedRequestBody, TypedRequestParams, TypedRequestQuery } from '../types/request.types';
import { BusinessError, CatalogoError } from '../utils/errors';
import { exigirSucursal, resolverSucursalAlcance } from '../services/sucursal-alcance.service';

const service = new PedidoReposicionService();

export interface PedidoReposicionQuery {
  limit?: string;
  offset?: string;
  sucursalId?: string;
  page?: string;
  sortBy?: string;
  sortDir?: string;
  filtro_producto?: string;
  filtro_sucursal?: string;
  filtro_proveedor?: string;
  filtro_estado?: string;
  filtro_usuario?: string;
}

export interface ValoresUnicosQuery {
  campo?: string;
}

export interface PedidoReposicionCrearBody {
  sucursal_id?: string;
  proveedor_id?: string | null;
  items?: Array<{
    producto_sucursal_id?: string;
    cantidad?: number;
  }>;
  producto_sucursal_id?: string;
  cantidad?: number;
}

export class PedidoReposicionController {
  getAll = async (req: TypedRequestQuery<PedidoReposicionQuery>, res: Response): Promise<void> => {
    try {
      const alcance = req.alcance ?? await resolverSucursalAlcance(req.user!.id);
      const tenantId = alcance.tenantId;
      const {
        limit, offset, sucursalId, page, sortBy, sortDir,
        filtro_producto, filtro_sucursal, filtro_proveedor, filtro_estado, filtro_usuario,
      } = req.query;

      if (sucursalId) exigirSucursal(alcance, sucursalId);

      if (page !== undefined) {
        const normalizedLimit = normalizePaginationLimit(limit);
        const parsedPage = Math.max(1, Number(page) || 1);
        const parsedOffset = (parsedPage - 1) * normalizedLimit;
        const filtros: PedidoReposicionFiltros = {
          producto: filtro_producto,
          sucursal: filtro_sucursal,
          proveedor: filtro_proveedor,
          estado: filtro_estado,
          usuario: filtro_usuario,
        };
        const result = await service.getPaginatedWithTotal(
          tenantId, normalizedLimit, parsedOffset, sucursalId, filtros, sortBy, sortDir, alcance
        );
        res.status(200).json({
          status: 'success',
          data: result.items,
          page: {
            page: parsedPage,
            limit: normalizedLimit,
            total: result.total,
            totalPages: Math.max(1, Math.ceil(result.total / normalizedLimit)),
          },
        });
        return;
      }

      if (limit === undefined) {
        const data = await service.getAll(tenantId, sucursalId, alcance);
        res.status(200).json({ status: 'success', data });
        return;
      }
      const normalizedLimit = normalizePaginationLimit(limit);
      const parsedOffset = Math.max(0, Number(offset) || 0);
      const result = await service.getPaginated(tenantId, normalizedLimit, parsedOffset, sucursalId, alcance);
      res.status(200).json(paginatedResponse(result.items, result.hasMore));
    } catch (error: unknown) {
      if (error instanceof CatalogoError) {
        res.status(error.status).json({ ...errorResponse(error.message), code: error.code });
        return;
      }
      const message = error instanceof Error ? error.message : 'Internal server error';
      console.error('Error in PedidoReposicionController.getAll:', error);
      res.status(500).json(errorResponse(message));
    }
  };

  getById = async (req: TypedRequestParams<{ id: string }>, res: Response): Promise<void> => {
    try {
      const alcance = req.alcance ?? await resolverSucursalAlcance(req.user!.id);
      const data = await service.getById(alcance.tenantId, req.params.id, alcance);
      if (!data) {
        res.status(404).json(errorResponse('Pedido de reposición no encontrado'));
        return;
      }
      res.status(200).json(successResponse(data));
    } catch (error: unknown) {
      if (error instanceof CatalogoError) {
        res.status(error.status).json({ ...errorResponse(error.message), code: error.code });
        return;
      }
      const message = error instanceof Error ? error.message : 'Internal server error';
      console.error('Error in PedidoReposicionController.getById:', error);
      res.status(500).json(errorResponse(message));
    }
  };

  getValoresUnicos = async (req: TypedRequestQuery<ValoresUnicosQuery>, res: Response): Promise<void> => {
    try {
      const alcance = req.alcance ?? await resolverSucursalAlcance(req.user!.id);
      const { campo } = req.query;
      if (!campo) {
        res.status(400).json(errorResponse('El parámetro "campo" es requerido'));
        return;
      }
      const valores = await service.getValoresUnicos(alcance.tenantId, campo, alcance);
      res.status(200).json(successResponse(valores));
    } catch (error: unknown) {
      if (error instanceof CatalogoError) {
        res.status(error.status).json({ ...errorResponse(error.message), code: error.code });
        return;
      }
      const message = error instanceof Error ? error.message : 'Internal server error';
      console.error('Error in PedidoReposicionController.getValoresUnicos:', error);
      res.status(500).json(errorResponse(message));
    }
  };

  create = async (req: TypedRequestBody<PedidoReposicionCrearBody>, res: Response): Promise<void> => {
    try {
      const alcance = req.alcance ?? await resolverSucursalAlcance(req.user!.id);
      const { sucursal_id, proveedor_id, items: bodyItems, producto_sucursal_id, cantidad } = req.body;

      const rawItems = Array.isArray(bodyItems) && bodyItems.length > 0
        ? bodyItems
        : producto_sucursal_id !== undefined || cantidad !== undefined
          ? [{ producto_sucursal_id, cantidad }]
          : [];

      if (rawItems.length === 0) {
        res.status(400).json(errorResponse('Agregá al menos un producto al pedido de reposición.'));
        return;
      }

      const items: PedidoReposicionItemInput[] = [];
      const vistos = new Set<string>();
      for (const item of rawItems) {
        if (!item.producto_sucursal_id) {
          res.status(400).json(errorResponse('Cada producto requiere "producto_sucursal_id".'));
          return;
        }
        if (!Number.isInteger(item.cantidad) || !(Number(item.cantidad) > 0)) {
          res.status(400).json(errorResponse('Cada producto requiere una cantidad entera mayor a 0.'));
          return;
        }
        if (vistos.has(item.producto_sucursal_id)) {
          res.status(400).json(errorResponse('No podés repetir el mismo producto en un pedido de reposición.'));
          return;
        }
        vistos.add(item.producto_sucursal_id);
        items.push({
          producto_sucursal_id: item.producto_sucursal_id,
          cantidad: Number(item.cantidad),
        });
      }

      const data = await service.crear(
        alcance.tenantId,
        alcance.usuarioId,
        {
          sucursal_id,
          proveedor_id: proveedor_id ?? null,
          items,
        },
        alcance
      );
      res.status(201).json({ status: 'success', data });
    } catch (error: unknown) {
      if (error instanceof CatalogoError) {
        res.status(error.status).json({ ...errorResponse(error.message), code: error.code });
        return;
      }
      if (error instanceof BusinessError) {
        res.status(400).json(errorResponse(error.message));
        return;
      }
      const message = error instanceof Error ? error.message : 'Internal server error';
      console.error('Error in PedidoReposicionController.create:', error);
      res.status(500).json(errorResponse(message));
    }
  };
}
