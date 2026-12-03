import { Response } from 'express';
import { OperacionService } from '../services/operacion.service';
import { OperacionFiltros, RecepcionInicialCompra } from '../repositories/operacion.repository';
import { errorResponse, successResponse, paginatedResponse } from '../utils/response';
import { normalizePaginationLimit } from '../utils/pagination';
import { BusinessError, ConflictError, CatalogoError } from '../utils/errors';
import { TypedRequestBody, TypedRequestParams, TypedRequestQuery } from '../types/request.types';
import { exigirSucursal } from '../services/sucursal-alcance.service';

const service = new OperacionService();

export interface OperacionesQuery {
  limit?: string;
  offset?: string;
  sucursalId?: string;
  tipoId?: string;
  page?: string;
  sortBy?: string;
  sortDir?: string;
  filtro_sucursal?: string;
  filtro_usuario?: string;
  filtro_estado?: 'activas' | 'canceladas' | 'todas' | 'presupuestos';
  filtro_numero?: string;
  filtro_estado_financiero?: string;
  filtro_estado_stock?: string;
}

export interface ValoresUnicosQuery {
  campo?: string;
}

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

const TIPOS_VALIDOS = ['compra', 'venta', 'traslado', 'movimiento', 'ajuste'];

export interface OperacionCrearBody {
  tipo?: string;
  es_presupuesto?: boolean;
  revision?: number;
  operacion_relacionada_id?: string;
  sucursal_id?: string;
  fecha?: string;
  registrar_finanzas_ahora?: boolean;
  impactar_stock_ahora?: boolean;
  modo_reparto?: 'porcentaje' | 'monto';
  items?: Array<{
    producto_sucursal_id?: string;
    producto_id?: string;
    cantidad?: number;
    cantidad_impactada_stock?: number;
    [key: string]: unknown;
  }>;
  cuentas?: Array<{
    cuenta_financiera_id?: string;
    porcentaje_venta?: number;
    monto_ars?: number;
    [key: string]: unknown;
  }>;
  recepciones?: RecepcionInicialCompra[];
  compra?: { proveedor_id?: string; [key: string]: unknown };
  venta?: Record<string, unknown>;
  traslado?: { sucursal_destino_id?: string; [key: string]: unknown };
  movimiento?: { tipo?: string; monto_ars?: number; [key: string]: unknown };
}

function validarRecepcionesIniciales(body: OperacionCrearBody): void {
  if (body.recepciones === undefined) return;
  if (body.tipo !== 'compra' || !Array.isArray(body.recepciones)) {
    throw new BusinessError('Las recepciones iniciales solo se pueden registrar en una compra.');
  }
  const sucursales = new Set<string>();
  const cantidades = new Map<number, number>();
  for (const recepcion of body.recepciones) {
    if (!recepcion || typeof recepcion.sucursal_id !== 'string' || !UUID.test(recepcion.sucursal_id)
        || !Array.isArray(recepcion.items) || recepcion.items.length === 0) {
      throw new BusinessError('Cada recepción necesita una sucursal y al menos un producto.');
    }
    if (recepcion.pedido_reposicion_id !== undefined && !UUID.test(recepcion.pedido_reposicion_id)) {
      throw new BusinessError('El pedido de reposición de la recepción no es válido.');
    }
    const sucursalId = recepcion.sucursal_id.toLowerCase();
    if (sucursales.has(sucursalId)) throw new BusinessError('Agrupá los productos de una misma sucursal en una recepción.');
    sucursales.add(sucursalId);
    const indices = new Set<number>();
    for (const item of recepcion.items) {
      if (!item || !Number.isInteger(item.indice_item) || !Number.isInteger(item.cantidad) || item.cantidad <= 0) {
        throw new BusinessError('Cada destino necesita un renglón de compra y una cantidad entera mayor a cero.');
      }
      const { indice_item: indice, cantidad } = item;
      const linea = body.items?.[indice];
      if (!linea || indices.has(indice)) {
        throw new BusinessError('Cada producto solo puede figurar una vez por sucursal en la recepción.');
      }
      indices.add(indice);
      const acumulado = (cantidades.get(indice) ?? 0) + cantidad;
      if (acumulado > Number(linea.cantidad)) {
        throw new BusinessError('Las cantidades a recibir superan las unidades compradas.');
      }
      cantidades.set(indice, acumulado);
    }
  }
}

export interface RegistrarPagoBody {
  fecha_efectiva?: string;
  observacion?: string | null;
  cuentas?: Array<{
    cuenta_financiera_id?: string;
    monto_ars?: number;
    monto_usd?: number;
    fecha_efectiva?: string;
    observacion?: string | null;
  }>;
}

export interface RegistrarImpactoStockBody {
  solicitud_id?: string;
  sucursal_id?: string;
  pedido_reposicion_id?: string;
  items?: Array<{
    operacion_detalle_id?: string;
    cantidad?: number;
  }>;
}

export class OperacionController {
  getAll = async (req: TypedRequestQuery<OperacionesQuery>, res: Response): Promise<void> => {
    try {
      const alcance = req.alcance!;
      const tenantId = alcance.tenantId;
      const {
        limit, offset, sucursalId, tipoId, page, sortBy, sortDir,
        filtro_sucursal, filtro_usuario, filtro_estado, filtro_estado_financiero, filtro_estado_stock, filtro_numero,
      } = req.query;
      const estado = filtro_estado === 'activas' || filtro_estado === 'canceladas' || filtro_estado === 'todas' || filtro_estado === 'presupuestos'
        ? filtro_estado
        : undefined;

      if (sucursalId) exigirSucursal(alcance, sucursalId);

      if (page !== undefined) {
        const normalizedLimit = normalizePaginationLimit(limit);
        const parsedPage = Math.max(1, Number(page) || 1);
        const parsedOffset = (parsedPage - 1) * normalizedLimit;
        const filtros: OperacionFiltros = {
          sucursal: filtro_sucursal,
          ...(typeof filtro_numero === 'string' && filtro_numero.trim() ? { numero: filtro_numero.trim() } : {}),
          usuario: filtro_usuario,
          estadoFinanciero: filtro_estado_financiero as OperacionFiltros['estadoFinanciero'],
          estadoStock: filtro_estado_stock as OperacionFiltros['estadoStock'],
        };
        const result = estado
          ? await service.getPaginatedWithTotal(tenantId, normalizedLimit, parsedOffset, sucursalId, tipoId, filtros, sortBy, sortDir, estado, alcance)
          : await service.getPaginatedWithTotal(tenantId, normalizedLimit, parsedOffset, sucursalId, tipoId, filtros, sortBy, sortDir, 'activas', alcance);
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
        const data = estado
          ? await service.getAll(tenantId, sucursalId, tipoId, estado, alcance)
          : await service.getAll(tenantId, sucursalId, tipoId, 'activas', alcance);
        res.status(200).json({ status: 'success', data });
        return;
      }
      const normalizedLimit = normalizePaginationLimit(limit);
      const parsedOffset = Math.max(0, Number(offset) || 0);
      const result = estado
        ? await service.getPaginated(tenantId, normalizedLimit, parsedOffset, sucursalId, tipoId, estado, alcance)
        : await service.getPaginated(tenantId, normalizedLimit, parsedOffset, sucursalId, tipoId, 'activas', alcance);
      res.status(200).json(paginatedResponse(result.items, result.hasMore));
    } catch (error: unknown) {
      if (error instanceof CatalogoError) {
        res.status(error.status).json({ ...errorResponse(error.message), code: error.code });
        return;
      }
      const message = error instanceof Error ? error.message : 'Internal server error';
      console.error('Error in OperacionController.getAll:', error);
      res.status(500).json(errorResponse(message));
    }
  };

  cancelar = async (req: TypedRequestParams<{ id: string }>, res: Response): Promise<void> => {
    try {
      const authId = req.user!.id;
      const alcance = req.alcance!;
      const data = await service.cancelar(alcance.tenantId, authId, req.params.id, alcance);
      if (!data) {
        res.status(404).json(errorResponse('Operación no encontrada'));
        return;
      }
      res.status(200).json(successResponse(data));
    } catch (error: unknown) {
      if (error instanceof ConflictError) {
        res.status(409).json(errorResponse(error.message));
        return;
      }
      if (error instanceof CatalogoError) {
        res.status(error.status).json({ ...errorResponse(error.message), code: error.code });
        return;
      }
      if (error instanceof BusinessError) {
        const status = error.message === 'Operación no encontrada' ? 404 : 400;
        res.status(status).json(errorResponse(error.message));
        return;
      }
      const message = error instanceof Error ? error.message : 'Internal server error';
      console.error('Error in OperacionController.cancelar:', error);
      res.status(500).json(errorResponse(message));
    }
  };

  registrarImpactoStock = async (
    req: TypedRequestBody<RegistrarImpactoStockBody, { id: string }>,
    res: Response
  ): Promise<void> => {
    try {
      const { items, solicitud_id } = req.body;
      if (solicitud_id !== undefined && !UUID.test(solicitud_id)) {
        res.status(400).json(errorResponse('El identificador de la recepción debe ser un UUID.'));
        return;
      }
      if (!items || items.length === 0) {
        res.status(400).json(errorResponse('Indicá al menos una línea con cantidad a impactar.'));
        return;
      }
      const ids = new Set<string>();
      for (const item of items) {
        if (!item.operacion_detalle_id || !Number.isInteger(item.cantidad) || !(item.cantidad! > 0)) {
          res.status(400).json(errorResponse('Cada línea requiere un identificador y una cantidad entera mayor a cero.'));
          return;
        }
        if (ids.has(item.operacion_detalle_id)) {
          res.status(400).json(errorResponse('Una línea solo puede impactarse una vez por solicitud.'));
          return;
        }
        ids.add(item.operacion_detalle_id);
      }
      const alcance = req.alcance!;
      const data = await service.registrarImpactoStock(alcance.tenantId, req.params.id, {
        ...(solicitud_id ? { solicitud_id } : {}),
        ...(req.body.sucursal_id ? { sucursal_id: req.body.sucursal_id } : {}),
        ...(req.body.pedido_reposicion_id ? { pedido_reposicion_id: req.body.pedido_reposicion_id } : {}),
        items: items.map((item) => ({
          operacion_detalle_id: item.operacion_detalle_id!,
          cantidad: item.cantidad!,
        })),
      }, alcance);
      res.status(200).json(successResponse(data));
    } catch (error: unknown) {
      if (error instanceof ConflictError) {
        res.status(409).json(errorResponse(error.message));
        return;
      }
      if (error instanceof CatalogoError) {
        res.status(error.status).json({ ...errorResponse(error.message), code: error.code });
        return;
      }
      if (error instanceof BusinessError) {
        const status = error.message === 'Operación no encontrada' ? 404 : 400;
        res.status(status).json(errorResponse(error.message));
        return;
      }
      const message = error instanceof Error ? error.message : 'Internal server error';
      console.error('Error in OperacionController.registrarImpactoStock:', error);
      res.status(500).json(errorResponse(message));
    }
  };

  registrarPago = async (
    req: TypedRequestBody<RegistrarPagoBody, { id: string }>,
    res: Response
  ): Promise<void> => {
    try {
      const body = req.body;
      if (!body.cuentas || body.cuentas.length === 0) {
        res.status(400).json(errorResponse('Indicá al menos una cuenta financiera para registrar el pago/cobro.'));
        return;
      }
      if (body.fecha_efectiva && Number.isNaN(Date.parse(body.fecha_efectiva))) {
        res.status(400).json(errorResponse('La fecha efectiva no es válida.'));
        return;
      }
      for (const cuenta of body.cuentas) {
        if (cuenta.fecha_efectiva && Number.isNaN(Date.parse(cuenta.fecha_efectiva))) {
          res.status(400).json(errorResponse('La fecha efectiva no es válida.'));
          return;
        }
        if (!cuenta.cuenta_financiera_id || !Number.isFinite(Number(cuenta.monto_ars)) || !(Number(cuenta.monto_ars) > 0)) {
          res.status(400).json(errorResponse('Cada pago/cobro requiere una cuenta financiera y un monto mayor a cero.'));
          return;
        }
      }
      const alcance = req.alcance!;
      const data = await service.registrarPago(alcance.tenantId, req.params.id, {
        fecha_efectiva: body.fecha_efectiva,
        observacion: body.observacion,
        cuentas: body.cuentas.map((cuenta) => ({
          cuenta_financiera_id: cuenta.cuenta_financiera_id!,
          monto_ars: Number(cuenta.monto_ars),
          monto_usd: cuenta.monto_usd,
          ...(cuenta.fecha_efectiva ? { fecha_efectiva: cuenta.fecha_efectiva } : {}),
          ...(cuenta.observacion !== undefined ? { observacion: cuenta.observacion } : {}),
        })),
      }, alcance);
      if (!data) {
        res.status(404).json(errorResponse('Operación no encontrada'));
        return;
      }
      res.status(200).json(successResponse(data));
    } catch (error: unknown) {
      if (error instanceof ConflictError) {
        res.status(409).json(errorResponse(error.message));
        return;
      }
      if (error instanceof CatalogoError) {
        res.status(error.status).json({ ...errorResponse(error.message), code: error.code });
        return;
      }
      if (error instanceof BusinessError) {
        const status = error.message === 'Operación no encontrada' ? 404 : 400;
        res.status(status).json(errorResponse(error.message));
        return;
      }
      const message = error instanceof Error ? error.message : 'Internal server error';
      console.error('Error in OperacionController.registrarPago:', error);
      res.status(500).json(errorResponse(message));
    }
  };

  eliminarPago = async (
    req: TypedRequestParams<{ id: string; pagoId: string }>,
    res: Response
  ): Promise<void> => {
    try {
      const alcance = req.alcance!;
      await service.eliminarPago(alcance.tenantId, req.params.id, req.params.pagoId, alcance);
    } catch (error: unknown) {
      if (error instanceof ConflictError) {
        res.status(409).json(errorResponse(error.message));
        return;
      }
      if (error instanceof CatalogoError) {
        res.status(error.status).json({ ...errorResponse(error.message), code: error.code });
        return;
      }
      if (error instanceof BusinessError) {
        const status = error.message === 'Operación no encontrada' || error.message === 'Pago/cobro no encontrado' ? 404 : 400;
        res.status(status).json(errorResponse(error.message));
        return;
      }
      const message = error instanceof Error ? error.message : 'Internal server error';
      console.error('Error in OperacionController.eliminarPago:', error);
      res.status(500).json(errorResponse(message));
    }
  };

  getValoresUnicos = async (req: TypedRequestQuery<ValoresUnicosQuery>, res: Response): Promise<void> => {
    try {
      const alcance = req.alcance!;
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
      console.error('Error in OperacionController.getValoresUnicos:', error);
      res.status(500).json(errorResponse(message));
    }
  };

  getById = async (req: TypedRequestParams<{ id: string }>, res: Response): Promise<void> => {
    try {
      const alcance = req.alcance!;
      const { id } = req.params;
      const data = await service.getById(alcance.tenantId, id, alcance);
      if (!data) {
        res.status(404).json(errorResponse('Operación no encontrada'));
        return;
      }
      res.status(200).json({ status: 'success', data });
    } catch (error: unknown) {
      if (error instanceof CatalogoError) {
        res.status(error.status).json({ ...errorResponse(error.message), code: error.code });
        return;
      }
      const message = error instanceof Error ? error.message : 'Internal server error';
      console.error('Error in OperacionController.getById:', error);
      res.status(500).json(errorResponse(message));
    }
  };

  destinosTraslado = async (req: TypedRequestQuery<unknown>, res: Response): Promise<void> => {
    res.status(200).json(successResponse(await service.destinosTraslado(req.alcance!)));
  };

  confirmarTraslado = async (req: TypedRequestParams<{ id: string; accion: string }>, res: Response): Promise<void> => {
    const { id, accion } = req.params;
    if (!UUID.test(id) || (accion !== 'despachar' && accion !== 'recibir')) {
      res.status(400).json(errorResponse('Acción de traslado inválida.'));
      return;
    }
    try {
      res.status(200).json(successResponse(await service.confirmarTraslado(id, req.alcance!, accion)));
    } catch (error) {
      if (error instanceof CatalogoError) {
        res.status(error.status).json({ ...errorResponse(error.message), code: error.code });
        return;
      }
      if (error instanceof ConflictError || error instanceof BusinessError) {
        res.status(error instanceof ConflictError ? 409 : 400).json(errorResponse(error.message));
        return;
      }
      throw error;
    }
  };

  create = async (req: TypedRequestBody<OperacionCrearBody, { id?: string }>, res: Response): Promise<void> => {
    try {
      const authId = req.user!.id;
      const alcance = req.alcance!;
      const tenantId = alcance.tenantId;
      const id = req.params?.id;
      const convertir = Boolean(id && req.method === 'POST');
      const body = { ...req.body };
      if (id && (!UUID.test(id) || !Number.isInteger(body.revision))) {
        res.status(400).json(errorResponse('La operación y su revisión son obligatorias.'));
        return;
      }
      if (body.operacion_relacionada_id !== undefined && (typeof body.operacion_relacionada_id !== 'string' || !UUID.test(body.operacion_relacionada_id))) {
        throw new BusinessError('El traslado relacionado no es válido.');
      }
      if (body.es_presupuesto && body.tipo !== 'compra' && body.tipo !== 'venta') {
        res.status(400).json(errorResponse('Solo se pueden presupuestar compras y ventas.'));
        return;
      }
      if ((body.es_presupuesto && !convertir) || (id && !convertir && body.tipo !== 'traslado')) {
        body.recepciones = undefined;
        body.cuentas = [];
        body.registrar_finanzas_ahora = false;
        body.impactar_stock_ahora = false;
        body.items = body.items?.map((item) => ({ ...item, cantidad_impactada_stock: 0 }));
      }

      if (!body.tipo || !TIPOS_VALIDOS.includes(body.tipo)) {
        res.status(400).json(errorResponse('El campo "tipo" es requerido y debe ser compra, venta, traslado, movimiento o ajuste'));
        return;
      }
      const esCompra = body.tipo === 'compra';
      if (esCompra) {
        if (body.sucursal_id || body.compra?.pedido_reposicion_id || body.impactar_stock_ahora === true) {
          res.status(400).json(errorResponse('Indicá la sucursal y el pedido al registrar la recepción.'));
          return;
        }
      } else {
        if (!body.sucursal_id) {
          res.status(400).json(errorResponse('El campo "sucursal_id" es requerido'));
          return;
        }
        exigirSucursal(alcance, body.sucursal_id, true);
      }

      if (body.tipo === 'compra' || body.tipo === 'venta' || body.tipo === 'traslado' || body.items?.length) {
        if (!body.items || body.items.length === 0) {
          res.status(400).json(errorResponse('El campo "items" es requerido y no puede estar vacío'));
          return;
        }
        for (const item of body.items) {
          const productoValido = esCompra
            ? item.producto_id && !item.producto_sucursal_id && !item.cantidad_impactada_stock
            : item.producto_sucursal_id && !item.producto_id;
          if (!productoValido || !Number.isInteger(item.cantidad) || !(item.cantidad! > 0)) {
            res.status(400).json(errorResponse(esCompra
              ? 'Cada renglón requiere un producto del catálogo general y una cantidad entera mayor a cero.'
              : 'Cada item requiere "producto_sucursal_id" y "cantidad" mayor a 0'));
            return;
          }
        }
      }

      if (body.tipo === 'compra') {
        if (!body.compra?.proveedor_id) {
          res.status(400).json(errorResponse('El campo "compra.proveedor_id" es requerido'));
          return;
        }
      }

      validarRecepcionesIniciales(body);
      if ((body.tipo === 'ajuste' || body.tipo === 'movimiento') && body.movimiento) {
        body.movimiento.monto_ars = 0;
      }

      if (body.tipo === 'traslado') {
        if (!body.traslado?.sucursal_destino_id) {
          res.status(400).json(errorResponse('El campo "traslado.sucursal_destino_id" es requerido'));
          return;
        }
        if (body.traslado.sucursal_destino_id === body.sucursal_id) {
          res.status(400).json(errorResponse('La sucursal destino no puede ser igual a la sucursal de origen'));
          return;
        }
        const pedidoId = body.traslado.pedido_reposicion_id;
        const flete = Number(body.traslado.costo_flete_ars ?? 0);
        if (!Number.isFinite(flete) || flete < 0 || (flete === 0 && body.cuentas?.length)) {
          throw new BusinessError('El importe y las cuentas del flete no son válidos.');
        }
        if (pedidoId !== undefined && (typeof pedidoId !== 'string' || !UUID.test(pedidoId))) {
          throw new BusinessError('El pedido de reposición no es válido.');
        }
      }

      if (body.tipo === 'movimiento' || body.tipo === 'ajuste') {
        if (body.movimiento?.tipo !== 'ingreso' && body.movimiento?.tipo !== 'egreso') {
          res.status(400).json(errorResponse('El campo "movimiento.tipo" debe ser "ingreso" o "egreso"'));
          return;
        }
        const tieneStock = Boolean(body.items?.length);
        const tieneCuentas = Boolean(body.cuentas?.length);
        if (body.tipo === 'ajuste') {
          const motivo = body.movimiento.descripcion;
          if (typeof motivo !== 'string' || !motivo.trim() || tieneStock === tieneCuentas) {
            throw new BusinessError('Ingresá un motivo y elegí ajustar stock o dinero.');
          }
          body.movimiento.descripcion = motivo.trim();
        }
        if (body.tipo === 'movimiento' && tieneStock && body.movimiento.tipo !== 'egreso') {
          throw new BusinessError('Para un ingreso de stock, registrá un ajuste.');
        }
        if (!tieneStock && !tieneCuentas) {
          res.status(400).json(errorResponse('El campo "cuentas" es requerido para movimientos'));
          return;
        }
      }

      const esCompraOVenta = body.tipo === 'compra' || body.tipo === 'venta';
      if (esCompraOVenta) {
        for (const item of body.items ?? []) {
          const cantidadImpactada = item.cantidad_impactada_stock;
          if (
            cantidadImpactada !== undefined
            && (!Number.isInteger(cantidadImpactada) || cantidadImpactada < 0 || cantidadImpactada > Number(item.cantidad))
          ) {
            res.status(400).json(errorResponse('La cantidad inicial a impactar debe ser un entero entre cero y la cantidad del producto.'));
            return;
          }
        }
      }
      if (body.impactar_stock_ahora !== undefined && typeof body.impactar_stock_ahora !== 'boolean') {
        res.status(400).json(errorResponse('El campo "impactar_stock_ahora" debe ser booleano.'));
        return;
      }
      const registrarFinanzasAhora = !esCompraOVenta
        || body.registrar_finanzas_ahora === true
        || (body.registrar_finanzas_ahora === undefined && (body.cuentas?.length ?? 0) > 0);
      if (esCompraOVenta && !registrarFinanzasAhora && (body.cuentas?.length ?? 0) > 0) {
        res.status(400).json(errorResponse('Una operación pendiente no puede incluir cuentas financieras.'));
        return;
      }
      if (esCompraOVenta && registrarFinanzasAhora && (!body.cuentas || body.cuentas.length === 0)) {
        res.status(400).json(errorResponse('Elegí al menos una cuenta financiera para registrar el pago/cobro ahora.'));
        return;
      }

      // Reparto entre cuentas financieras.
      if (body.modo_reparto !== undefined && body.modo_reparto !== 'porcentaje' && body.modo_reparto !== 'monto') {
        res.status(400).json(errorResponse('El campo "modo_reparto" debe ser "porcentaje" o "monto"'));
        return;
      }
      // Los movimientos siempre reparten por monto: el total surge de las cuentas.
      const modoReparto = body.tipo === 'movimiento' || body.tipo === 'ajuste' ? 'monto' : body.modo_reparto ?? 'monto';
      for (const cuenta of body.cuentas ?? []) {
        if (!cuenta.cuenta_financiera_id) {
          res.status(400).json(errorResponse('Cada cuenta requiere "cuenta_financiera_id"'));
          return;
        }
        if (modoReparto === 'porcentaje') {
          const porcentaje = Number(cuenta.porcentaje_venta ?? 0);
          if (!Number.isFinite(porcentaje) || !(porcentaje > 0)) {
            res.status(400).json(errorResponse('En el reparto por porcentaje, cada cuenta requiere "porcentaje_venta" mayor a 0'));
            return;
          }
        } else {
          const monto = Number(cuenta.monto_ars ?? 0);
          if (!Number.isFinite(monto) || !(monto > 0)) {
            res.status(400).json(errorResponse('En el reparto por monto, cada cuenta requiere "monto_ars" mayor a 0'));
            return;
          }
        }
      }

      const datos = { ...body, modo_reparto: modoReparto } as Parameters<OperacionService['crear']>[2];
      const data = id
        ? await service.modificar(tenantId, authId, id, datos, alcance, convertir)
        : await service.crear(tenantId, authId, datos, alcance);
      res.status(id && !convertir ? 200 : 201).json(successResponse(data));
    } catch (error: unknown) {
      if (error instanceof ConflictError) {
        res.status(409).json(errorResponse(error.message));
        return;
      }
      if (error instanceof CatalogoError) {
        res.status(error.status).json({ ...errorResponse(error.message), code: error.code });
        return;
      }
      if (error instanceof BusinessError) {
        res.status(400).json(errorResponse(error.message));
        return;
      }
      const message = error instanceof Error ? error.message : 'Internal server error';
      console.error('Error in OperacionController.create:', error);
      res.status(500).json(errorResponse(message));
    }
  };
}

