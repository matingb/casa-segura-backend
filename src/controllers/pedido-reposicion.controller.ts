import { Response } from 'express';
import { PedidoReposicionService } from '../services/pedido-reposicion.service';
import {
  CantidadPorLineaInput,
  OpcionesContextoReposicion,
  PedidoReposicionFiltros,
  PedidoReposicionItemInput,
} from '../repositories/pedido-reposicion.repository';
import { errorResponse, paginatedResponse, successResponse } from '../utils/response';
import { normalizePaginationLimit } from '../utils/pagination';
import { TypedRequestBody, TypedRequestParams, TypedRequestQuery } from '../types/request.types';
import { BusinessError, CatalogoError, ConflictError } from '../utils/errors';
import { exigirSucursal, resolverSucursalAlcance } from '../services/sucursal-alcance.service';
import {
  EstadoLogisticoPedido,
  esUrgenciaValida,
  ModoContextoReposicion,
  NivelUrgencia,
  OrdenReposicion,
} from '../utils/reposicion-estados';

const service = new PedidoReposicionService();

const ESTADOS_FILTRO_VALIDOS = new Set<EstadoLogisticoPedido>([
  'sin_stock',
  'en_revision',
  'asignado_sin_enviar',
  'parcial',
  'enviado',
  'recibido',
  'cancelado',
]);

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
  search?: string;
  urgencia?: string;
  estados?: string;
  orden?: string;
  modo?: string;
  contextoSucursalId?: string;
}

export interface ValoresUnicosQuery {
  campo?: string;
  modo?: string;
  contextoSucursalId?: string;
}

export interface ComprasAgregadasQuery {
  search?: string;
  sucursalId?: string;
  urgencia?: string;
  orden?: string;
}

export interface PedidoReposicionCrearBody {
  sucursal_id?: string;
  proveedor_id?: string | null;
  urgencia?: string;
  notas?: string | null;
  modo?: string;
  contexto_sucursal_id?: string;
  items?: Array<{
    producto_sucursal_id?: string;
    cantidad?: number;
  }>;
  producto_sucursal_id?: string;
  cantidad?: number;
}

export interface LoteTrasladoBody {
  productos?: Array<{
    producto_id?: string;
    asignaciones?: Array<{
      linea_id?: string;
      cantidad?: number;
    }>;
  }>;
}

export interface LoteCompraBody {
  proveedor_id?: string;
  numero_remito?: string | null;
  numero_factura?: string | null;
  productos?: Array<{
    producto_id?: string;
    cantidad_comprar?: number;
    costo_unit_ars?: number | null;
    asignaciones?: Array<{
      linea_id?: string;
      cantidad?: number;
    }>;
  }>;
}

export interface LineasCantidadBody {
  modo?: string;
  contexto_sucursal_id?: string;
  items?: Array<{
    linea_id?: string;
    cantidad?: number;
  }>;
}

function extraerOpcionesContexto(
  modo?: string,
  contextoSucursalId?: string
): OpcionesContextoReposicion | undefined {
  const modoValido: ModoContextoReposicion | undefined =
    modo === 'central' || modo === 'pdv' ? modo : undefined;
  const sucursalId =
    typeof contextoSucursalId === 'string' && contextoSucursalId.trim()
      ? contextoSucursalId.trim()
      : undefined;
  if (!modoValido && !sucursalId) return undefined;
  return {
    ...(modoValido ? { modo: modoValido } : {}),
    ...(sucursalId ? { contextoSucursalId: sucursalId } : {}),
  };
}

function parsearEstados(raw?: string): EstadoLogisticoPedido[] | undefined {
  if (!raw || !raw.trim()) return undefined;
  const lista = raw
    .split(',')
    .map((s) => s.trim() as EstadoLogisticoPedido)
    .filter((s) => ESTADOS_FILTRO_VALIDOS.has(s));
  return lista.length > 0 ? lista : undefined;
}

function parsearItemsPedido(
  bodyItems?: Array<{ producto_sucursal_id?: string; cantidad?: number }>,
  productoSucursalIdLegacy?: string,
  cantidadLegacy?: number
): { items?: PedidoReposicionItemInput[]; error?: string } {
  const rawItems =
    Array.isArray(bodyItems) && bodyItems.length > 0
      ? bodyItems
      : productoSucursalIdLegacy !== undefined || cantidadLegacy !== undefined
        ? [{ producto_sucursal_id: productoSucursalIdLegacy, cantidad: cantidadLegacy }]
        : [];

  if (rawItems.length === 0) {
    return { error: 'Agregá al menos un producto al pedido de reposición.' };
  }

  const items: PedidoReposicionItemInput[] = [];
  const vistos = new Set<string>();
  for (const item of rawItems) {
    if (!item.producto_sucursal_id) {
      return { error: 'Cada producto requiere "producto_sucursal_id".' };
    }
    if (!Number.isInteger(item.cantidad) || !(Number(item.cantidad) > 0)) {
      return { error: 'Cada producto requiere una cantidad entera mayor a 0.' };
    }
    if (vistos.has(item.producto_sucursal_id)) {
      return { error: 'No podés repetir el mismo producto en un pedido de reposición.' };
    }
    vistos.add(item.producto_sucursal_id);
    items.push({
      producto_sucursal_id: item.producto_sucursal_id,
      cantidad: Number(item.cantidad),
    });
  }

  return { items };
}

function parsearCantidadesLinea(
  rawItems?: Array<{ linea_id?: string; cantidad?: number }>
): { items?: CantidadPorLineaInput[]; error?: string } {
  if (!Array.isArray(rawItems) || rawItems.length === 0) {
    return { error: 'Indicá al menos una línea con cantidad.' };
  }
  const items: CantidadPorLineaInput[] = [];
  for (const raw of rawItems) {
    if (!raw.linea_id) {
      return { error: 'Cada línea requiere "linea_id".' };
    }
    if (!Number.isInteger(raw.cantidad) || Number(raw.cantidad) < 0) {
      return { error: 'Cada línea requiere una cantidad entera mayor o igual a 0.' };
    }
    items.push({ linea_id: raw.linea_id, cantidad: Number(raw.cantidad) });
  }
  return { items };
}

function manejarErrorControlador(res: Response, etiqueta: string, error: unknown): void {
  if (error instanceof CatalogoError) {
    res.status(error.status).json({ ...errorResponse(error.message), code: error.code });
    return;
  }
  if (error instanceof ConflictError) {
    res.status(409).json(errorResponse(error.message));
    return;
  }
  if (error instanceof BusinessError) {
    res.status(400).json(errorResponse(error.message));
    return;
  }
  const message = error instanceof Error ? error.message : 'Internal server error';
  console.error(`Error in PedidoReposicionController.${etiqueta}:`, error);
  res.status(500).json(errorResponse(message));
}

export class PedidoReposicionController {
  getContexto = async (req: TypedRequestQuery<Record<string, never>>, res: Response): Promise<void> => {
    try {
      const alcance = req.alcance ?? (await resolverSucursalAlcance(req.user!.id));
      const data = await service.obtenerContexto(alcance.tenantId, alcance);
      res.status(200).json(successResponse(data));
    } catch (error: unknown) {
      manejarErrorControlador(res, 'getContexto', error);
    }
  };

  getAll = async (req: TypedRequestQuery<PedidoReposicionQuery>, res: Response): Promise<void> => {
    try {
      const alcance = req.alcance ?? (await resolverSucursalAlcance(req.user!.id));
      const tenantId = alcance.tenantId;
      const {
        limit,
        offset,
        sucursalId,
        page,
        sortBy,
        sortDir,
        filtro_producto,
        filtro_sucursal,
        filtro_proveedor,
        filtro_estado,
        filtro_usuario,
        search,
        urgencia,
        estados,
        orden,
        modo,
        contextoSucursalId,
      } = req.query;

      const opciones = extraerOpcionesContexto(modo, contextoSucursalId);
      const operaComoPdv = opciones?.modo === 'pdv' || alcance.tieneAccesoCentral !== true;
      if (sucursalId && operaComoPdv) {
        exigirSucursal(alcance, sucursalId);
      }

      const urgenciaFiltro: NivelUrgencia | undefined = esUrgenciaValida(urgencia)
        ? urgencia
        : undefined;
      const ordenFiltro: OrdenReposicion | undefined =
        orden === 'prioridad' || orden === 'fecha' ? orden : undefined;
      const estadosFiltro = parsearEstados(estados);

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
          ...(urgenciaFiltro ? { urgencia: urgenciaFiltro } : {}),
          ...(ordenFiltro ? { orden: ordenFiltro } : {}),
        };
        const result = opciones
          ? await service.getPaginatedWithTotal(
              tenantId,
              normalizedLimit,
              parsedOffset,
              sucursalId,
              filtros,
              sortBy,
              sortDir,
              alcance,
              opciones
            )
          : await service.getPaginatedWithTotal(
              tenantId,
              normalizedLimit,
              parsedOffset,
              sucursalId,
              filtros,
              sortBy,
              sortDir,
              alcance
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
        const tieneFiltrosExtra = Boolean(
          search || urgenciaFiltro || estadosFiltro || ordenFiltro
        );
        const filtrosExtra: PedidoReposicionFiltros | undefined = tieneFiltrosExtra
          ? {
              ...(search ? { search } : {}),
              ...(urgenciaFiltro ? { urgencia: urgenciaFiltro } : {}),
              ...(estadosFiltro ? { estados: estadosFiltro } : {}),
              ...(ordenFiltro ? { orden: ordenFiltro } : {}),
            }
          : undefined;

        const data =
          opciones || filtrosExtra
            ? await service.getAll(tenantId, sucursalId, alcance, opciones, filtrosExtra)
            : await service.getAll(tenantId, sucursalId, alcance);
        res.status(200).json({ status: 'success', data });
        return;
      }

      const normalizedLimit = normalizePaginationLimit(limit);
      const parsedOffset = Math.max(0, Number(offset) || 0);
      const result = opciones
        ? await service.getPaginated(tenantId, normalizedLimit, parsedOffset, sucursalId, alcance, opciones)
        : await service.getPaginated(tenantId, normalizedLimit, parsedOffset, sucursalId, alcance);
      res.status(200).json(paginatedResponse(result.items, result.hasMore));
    } catch (error: unknown) {
      manejarErrorControlador(res, 'getAll', error);
    }
  };

  getById = async (
    req: TypedRequestParams<{ id: string }> & { query?: { modo?: string; contextoSucursalId?: string } },
    res: Response
  ): Promise<void> => {
    try {
      const alcance = req.alcance ?? (await resolverSucursalAlcance(req.user!.id));
      const opciones = extraerOpcionesContexto(req.query?.modo, req.query?.contextoSucursalId);
      const data = opciones
        ? await service.getById(alcance.tenantId, req.params.id, alcance, opciones)
        : await service.getById(alcance.tenantId, req.params.id, alcance);
      if (!data) {
        res.status(404).json(errorResponse('Pedido de reposición no encontrado'));
        return;
      }
      res.status(200).json(successResponse(data));
    } catch (error: unknown) {
      manejarErrorControlador(res, 'getById', error);
    }
  };

  getValoresUnicos = async (req: TypedRequestQuery<ValoresUnicosQuery>, res: Response): Promise<void> => {
    try {
      const alcance = req.alcance ?? (await resolverSucursalAlcance(req.user!.id));
      const { campo, modo, contextoSucursalId } = req.query;
      if (!campo) {
        res.status(400).json(errorResponse('El parámetro "campo" es requerido'));
        return;
      }
      const opciones = extraerOpcionesContexto(modo, contextoSucursalId);
      const valores = opciones
        ? await service.getValoresUnicos(alcance.tenantId, campo, alcance, opciones)
        : await service.getValoresUnicos(alcance.tenantId, campo, alcance);
      res.status(200).json(successResponse(valores));
    } catch (error: unknown) {
      manejarErrorControlador(res, 'getValoresUnicos', error);
    }
  };

  getComprasAgregadas = async (
    req: TypedRequestQuery<ComprasAgregadasQuery>,
    res: Response
  ): Promise<void> => {
    try {
      const alcance = req.alcance ?? (await resolverSucursalAlcance(req.user!.id));
      const { search, sucursalId, urgencia, orden } = req.query;
      const data = await service.obtenerComprasAgregadas(alcance.tenantId, alcance, {
        ...(search ? { search } : {}),
        ...(sucursalId ? { sucursalId } : {}),
        ...(esUrgenciaValida(urgencia) ? { urgencia } : {}),
        ...(orden === 'prioridad' || orden === 'fecha' ? { orden } : {}),
      });
      res.status(200).json(successResponse(data));
    } catch (error: unknown) {
      manejarErrorControlador(res, 'getComprasAgregadas', error);
    }
  };

  create = async (req: TypedRequestBody<PedidoReposicionCrearBody>, res: Response): Promise<void> => {
    try {
      const alcance = req.alcance ?? (await resolverSucursalAlcance(req.user!.id));
      const {
        sucursal_id,
        proveedor_id,
        urgencia,
        notas,
        modo,
        contexto_sucursal_id,
        items: bodyItems,
        producto_sucursal_id,
        cantidad,
      } = req.body;

      if (urgencia !== undefined && !esUrgenciaValida(urgencia)) {
        res.status(400).json(
          errorResponse('El nivel de urgencia debe ser "critica", "alta", "media" o "baja".')
        );
        return;
      }

      const parsed = parsearItemsPedido(bodyItems, producto_sucursal_id, cantidad);
      if (parsed.error || !parsed.items) {
        res.status(400).json(errorResponse(parsed.error ?? 'Items inválidos.'));
        return;
      }

      const opciones = extraerOpcionesContexto(modo, contexto_sucursal_id);
      const payload = {
        sucursal_id,
        proveedor_id: proveedor_id ?? null,
        items: parsed.items,
        ...(urgencia !== undefined ? { urgencia } : {}),
        ...(notas !== undefined ? { notas } : {}),
      };

      const data = opciones
        ? await service.crear(alcance.tenantId, alcance.usuarioId, payload, alcance, opciones)
        : await service.crear(alcance.tenantId, alcance.usuarioId, payload, alcance);
      res.status(201).json({ status: 'success', data });
    } catch (error: unknown) {
      manejarErrorControlador(res, 'create', error);
    }
  };

  update = async (
    req: TypedRequestBody<PedidoReposicionCrearBody, { id: string }>,
    res: Response
  ): Promise<void> => {
    try {
      const alcance = req.alcance ?? (await resolverSucursalAlcance(req.user!.id));
      const { urgencia, notas, modo, contexto_sucursal_id, items: bodyItems } = req.body;

      if (urgencia !== undefined && !esUrgenciaValida(urgencia)) {
        res.status(400).json(
          errorResponse('El nivel de urgencia debe ser "critica", "alta", "media" o "baja".')
        );
        return;
      }

      const parsed = parsearItemsPedido(bodyItems);
      if (parsed.error || !parsed.items) {
        res.status(400).json(errorResponse(parsed.error ?? 'Items inválidos.'));
        return;
      }

      const opciones = extraerOpcionesContexto(modo, contexto_sucursal_id);
      const data = await service.actualizar(
        alcance.tenantId,
        req.params.id,
        {
          items: parsed.items,
          ...(urgencia !== undefined ? { urgencia } : {}),
          ...(notas !== undefined ? { notas } : {}),
        },
        alcance,
        opciones
      );
      res.status(200).json(successResponse(data));
    } catch (error: unknown) {
      manejarErrorControlador(res, 'update', error);
    }
  };

  marcarEnRevision = async (
    req: TypedRequestParams<{ id: string }>,
    res: Response
  ): Promise<void> => {
    try {
      const alcance = req.alcance ?? (await resolverSucursalAlcance(req.user!.id));
      const data = await service.marcarEnRevision(alcance.tenantId, req.params.id, alcance);
      res.status(200).json(successResponse(data));
    } catch (error: unknown) {
      manejarErrorControlador(res, 'marcarEnRevision', error);
    }
  };

  asignarTrasladoLote = async (
    req: TypedRequestBody<LoteTrasladoBody>,
    res: Response
  ): Promise<void> => {
    try {
      const alcance = req.alcance ?? (await resolverSucursalAlcance(req.user!.id));
      const rawProductos = req.body.productos;
      if (!Array.isArray(rawProductos) || rawProductos.length === 0) {
        res.status(400).json(errorResponse('Seleccioná al menos un producto para trasladar.'));
        return;
      }

      const productos = rawProductos.map((p) => {
        if (!p.producto_id) {
          throw new BusinessError('Cada producto del lote requiere "producto_id".');
        }
        const asignaciones = (p.asignaciones ?? []).map((a) => {
          if (!a.linea_id || !Number.isInteger(a.cantidad) || Number(a.cantidad) < 0) {
            throw new BusinessError('Cada asignación requiere "linea_id" y cantidad entera >= 0.');
          }
          return { linea_id: a.linea_id, cantidad: Number(a.cantidad) };
        });
        return { producto_id: p.producto_id, asignaciones };
      });

      const data = await service.asignarTrasladoLote(alcance.tenantId, alcance, { productos });
      res.status(200).json(successResponse(data));
    } catch (error: unknown) {
      manejarErrorControlador(res, 'asignarTrasladoLote', error);
    }
  };

  comprarYAsignarLote = async (
    req: TypedRequestBody<LoteCompraBody>,
    res: Response
  ): Promise<void> => {
    try {
      const alcance = req.alcance ?? (await resolverSucursalAlcance(req.user!.id));
      const { proveedor_id, numero_remito, numero_factura, productos: rawProductos } = req.body;

      if (!proveedor_id || typeof proveedor_id !== 'string') {
        res.status(400).json(errorResponse('Seleccioná un proveedor para registrar la compra.'));
        return;
      }
      if (!Array.isArray(rawProductos) || rawProductos.length === 0) {
        res.status(400).json(errorResponse('Seleccioná al menos un producto para comprar.'));
        return;
      }

      const productos = rawProductos.map((p) => {
        if (!p.producto_id) {
          throw new BusinessError('Cada producto del lote requiere "producto_id".');
        }
        if (!Number.isInteger(p.cantidad_comprar) || Number(p.cantidad_comprar) < 0) {
          throw new BusinessError('La cantidad a comprar debe ser un entero mayor o igual a 0.');
        }
        const asignaciones = (p.asignaciones ?? []).map((a) => {
          if (!a.linea_id || !Number.isInteger(a.cantidad) || Number(a.cantidad) < 0) {
            throw new BusinessError('Cada asignación requiere "linea_id" y cantidad entera >= 0.');
          }
          return { linea_id: a.linea_id, cantidad: Number(a.cantidad) };
        });
        return {
          producto_id: p.producto_id,
          cantidad_comprar: Number(p.cantidad_comprar),
          costo_unit_ars: p.costo_unit_ars ?? null,
          asignaciones,
        };
      });

      const data = await service.comprarYAsignarLote(alcance.tenantId, alcance, {
        proveedor_id,
        numero_remito: numero_remito ?? null,
        numero_factura: numero_factura ?? null,
        productos,
      });
      res.status(201).json(successResponse(data));
    } catch (error: unknown) {
      manejarErrorControlador(res, 'comprarYAsignarLote', error);
    }
  };

  liberarReservas = async (
    req: TypedRequestBody<LineasCantidadBody, { id: string }>,
    res: Response
  ): Promise<void> => {
    try {
      const alcance = req.alcance ?? (await resolverSucursalAlcance(req.user!.id));
      const parsed = parsearCantidadesLinea(req.body.items);
      if (parsed.error || !parsed.items) {
        res.status(400).json(errorResponse(parsed.error ?? 'Items inválidos.'));
        return;
      }
      const data = await service.liberarReservas(
        alcance.tenantId,
        req.params.id,
        parsed.items,
        alcance
      );
      res.status(200).json(successResponse(data));
    } catch (error: unknown) {
      manejarErrorControlador(res, 'liberarReservas', error);
    }
  };

  enviarRemito = async (
    req: TypedRequestBody<LineasCantidadBody, { id: string }>,
    res: Response
  ): Promise<void> => {
    try {
      const alcance = req.alcance ?? (await resolverSucursalAlcance(req.user!.id));
      const parsed = parsearCantidadesLinea(req.body.items);
      if (parsed.error || !parsed.items) {
        res.status(400).json(errorResponse(parsed.error ?? 'Items inválidos.'));
        return;
      }
      const data = await service.enviarRemito(
        alcance.tenantId,
        req.params.id,
        parsed.items,
        alcance
      );
      res.status(200).json(successResponse(data));
    } catch (error: unknown) {
      manejarErrorControlador(res, 'enviarRemito', error);
    }
  };

  confirmarRecepcion = async (
    req: TypedRequestBody<LineasCantidadBody, { id: string }>,
    res: Response
  ): Promise<void> => {
    try {
      const alcance = req.alcance ?? (await resolverSucursalAlcance(req.user!.id));
      const parsed = parsearCantidadesLinea(req.body.items);
      if (parsed.error || !parsed.items) {
        res.status(400).json(errorResponse(parsed.error ?? 'Items inválidos.'));
        return;
      }
      const opciones = extraerOpcionesContexto(req.body.modo, req.body.contexto_sucursal_id);
      const data = await service.confirmarRecepcion(
        alcance.tenantId,
        req.params.id,
        parsed.items,
        alcance,
        opciones
      );
      res.status(200).json(successResponse(data));
    } catch (error: unknown) {
      manejarErrorControlador(res, 'confirmarRecepcion', error);
    }
  };
}
