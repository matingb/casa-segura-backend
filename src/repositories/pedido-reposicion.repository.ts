import { PoolClient } from 'pg';
import { pool } from '../config/db';
import { getLimitSentinel, sliceWithHasMore } from '../utils/pagination';
import { buildMultiOrderByClause, parseSortParam } from '../utils/sorting';
import { withTransaction } from '../utils/db-transaction';
import { BusinessError, CatalogoError, ConflictError } from '../utils/errors';
import { SucursalAlcance, exigirSucursal, recursoNoDisponible } from '../services/sucursal-alcance.service';
import {
  calcularDesgloseLinea,
  calcularDesglosePedido,
  calcularEstadoComprasLinea,
  calcularEstadoLogisticoPedido,
  calcularEstadosCoincidentesPedido,
  EstadoComprasLinea,
  EstadoLogisticoPedido,
  ModoContextoReposicion,
  NivelUrgencia,
  OrdenReposicion,
  PESO_URGENCIA,
  recalcularCabeceraPedidoEnTx,
} from '../utils/reposicion-estados';

export interface PedidoReposicionItemInput {
  producto_sucursal_id: string;
  cantidad: number;
}

export interface PedidoReposicionCrearData {
  sucursal_id?: string;
  proveedor_id?: string | null;
  urgencia?: NivelUrgencia;
  notas?: string | null;
  items: PedidoReposicionItemInput[];
  origen?: string;
}

export interface PedidoReposicionActualizarData {
  urgencia?: NivelUrgencia;
  notas?: string | null;
  items: PedidoReposicionItemInput[];
}

export interface PedidoReposicionFiltros {
  producto?: string;
  sucursal?: string;
  proveedor?: string;
  estado?: string;
  usuario?: string;
  search?: string;
  urgencia?: NivelUrgencia;
  estados?: EstadoLogisticoPedido[];
  orden?: OrdenReposicion;
}

export interface OpcionesContextoReposicion {
  modo?: ModoContextoReposicion;
  contextoSucursalId?: string;
}

export interface ContextoResueltoReposicion {
  esCentral: boolean;
  centralSucursalId: string | null;
  sucursalIdsVisibles?: string[];
}

export interface LoteTrasladoInput {
  productos: Array<{
    producto_id: string;
    asignaciones: Array<{
      linea_id: string;
      cantidad: number;
    }>;
  }>;
}

export interface LoteCompraInput {
  proveedor_id: string;
  numero_remito?: string | null;
  numero_factura?: string | null;
  productos: Array<{
    producto_id: string;
    cantidad_comprar: number;
    costo_unit_ars?: number | null;
    asignaciones: Array<{
      linea_id: string;
      cantidad: number;
    }>;
  }>;
}

export interface CantidadPorLineaInput {
  linea_id: string;
  cantidad: number;
}

const SORTABLE_COLUMNS: Record<string, string> = {
  numero: 'pr.numero',
  producto: 'producto_nombre',
  sucursal: 's.nombre',
  proveedor: 'pv.nombre',
  estado: 'pr.estado',
  urgencia: 'urgencia_peso',
  usuario: 'u.nombre',
  cantidad: 'cantidad',
  fecha: 'pr.fecha',
};

const URGENCIA_WEIGHT_SQL = `
  CASE pr.urgencia
    WHEN 'critica' THEN 4
    WHEN 'alta'    THEN 3
    WHEN 'media'   THEN 2
    ELSE 1
  END
`;

const ITEMS_AGG_SQL = `
  COALESCE((
    SELECT json_agg(
      json_build_object(
        'id', prd.id,
        'producto_sucursal_id', prd.producto_sucursal_id,
        'producto_id', p.id,
        'producto_codigo', p.codigo,
        'producto_nombre', p.nombre,
        'producto_marca', p.marca,
        'producto_modelo', p.modelo,
        'producto_presentacion', p.presentacion,
        'cantidad', prd.cantidad,
        'cantidad_asignada', prd.cantidad_asignada,
        'cantidad_en_compra', prd.cantidad_en_compra,
        'cantidad_enviada', prd.cantidad_enviada,
        'cantidad_recibida', prd.cantidad_recibida,
        'estado_compras', prd.estado_compras,
        'procesado_compras_at', prd.procesado_compras_at,
        'nota_compras', prd.nota_compras
      )
      ORDER BY p.nombre
    )
    FROM public.pedido_reposicion_detalle prd
    JOIN public.producto_sucursal ps ON ps.id = prd.producto_sucursal_id
    JOIN public.producto p ON p.id = ps.producto_id
    WHERE prd.pedido_reposicion_id = pr.id
  ), '[]'::json) AS items,
  COALESCE((
    SELECT SUM(prd.cantidad)::integer
    FROM public.pedido_reposicion_detalle prd
    WHERE prd.pedido_reposicion_id = pr.id
  ), 0) AS cantidad,
  COALESCE((
    SELECT STRING_AGG(p.nombre, ', ' ORDER BY p.nombre)
    FROM public.pedido_reposicion_detalle prd
    JOIN public.producto_sucursal ps ON ps.id = prd.producto_sucursal_id
    JOIN public.producto p ON p.id = ps.producto_id
    WHERE prd.pedido_reposicion_id = pr.id
  ), '') AS producto_nombre,
  (
    SELECT p.codigo
    FROM public.pedido_reposicion_detalle prd
    JOIN public.producto_sucursal ps ON ps.id = prd.producto_sucursal_id
    JOIN public.producto p ON p.id = ps.producto_id
    WHERE prd.pedido_reposicion_id = pr.id
    ORDER BY p.nombre
    LIMIT 1
  ) AS producto_codigo,
  (
    SELECT COUNT(DISTINCT compra_id)::integer
    FROM (
      SELECT o.id AS compra_id
      FROM public.compra_recepcion cr
      JOIN public.operacion_detalle od ON od.id = cr.operacion_detalle_id
      JOIN public.operacion o ON o.id = od.operacion_id
      WHERE cr.pedido_reposicion_id = pr.id AND o.cancelled_at IS NULL
      UNION
      SELECT prc.compra_operacion_id AS compra_id
      FROM public.pedido_reposicion_compra prc
      JOIN public.operacion o ON o.id = prc.compra_operacion_id
      WHERE prc.pedido_reposicion_id = pr.id AND o.cancelled_at IS NULL
    ) compras_unicas
  ) AS compras_count,
  (${URGENCIA_WEIGHT_SQL}) AS urgencia_peso
`;

export function proyectarPedidoSegunRol<T extends Record<string, any>>(
  rawPedido: T,
  esVistaCentral: boolean
): Record<string, any> {
  const rawItems = Array.isArray(rawPedido.items) ? rawPedido.items : [];

  const lineasContadores = rawItems.map((it: any) => ({
    cantidad: Number(it.cantidad ?? 0),
    cantidad_asignada: Number(it.cantidad_asignada ?? 0),
    cantidad_en_compra: Number(it.cantidad_en_compra ?? 0),
    cantidad_enviada: Number(it.cantidad_enviada ?? 0),
    cantidad_recibida: Number(it.cantidad_recibida ?? 0),
  }));

  const enRevision = Boolean(rawPedido.en_revision);
  const estadoCalculado = calcularEstadoLogisticoPedido(
    lineasContadores,
    enRevision,
    rawPedido.estado
  );
  const desglosePedido = calcularDesglosePedido(lineasContadores);
  const estadosCoincidentes = calcularEstadosCoincidentesPedido(
    lineasContadores,
    enRevision,
    rawPedido.estado
  );

  const totalAsignado = lineasContadores.reduce((s, l) => s + l.cantidad_asignada, 0);
  const totalEnCompra = lineasContadores.reduce((s, l) => s + (l.cantidad_en_compra ?? 0), 0);
  const totalEnviado = lineasContadores.reduce((s, l) => s + l.cantidad_enviada, 0);
  const totalRecibido = lineasContadores.reduce((s, l) => s + l.cantidad_recibida, 0);

  const editablePorPdv =
    rawPedido.estado !== 'cancelado' &&
    !enRevision &&
    totalAsignado === 0 &&
    totalEnCompra === 0 &&
    totalEnviado === 0;

  const itemsProyectados = rawItems.map((item: any) => {
    const cantidad = Number(item.cantidad ?? 0);
    const cantidadAsignada = Number(item.cantidad_asignada ?? 0);
    const cantidadEnCompra = Number(item.cantidad_en_compra ?? 0);
    const cantidadEnviada = Number(item.cantidad_enviada ?? 0);
    const cantidadRecibida = Number(item.cantidad_recibida ?? 0);
    const desglose = calcularDesgloseLinea({
      cantidad,
      cantidad_asignada: cantidadAsignada,
      cantidad_en_compra: cantidadEnCompra,
      cantidad_enviada: cantidadEnviada,
      cantidad_recibida: cantidadRecibida,
    });

    const baseItem: Record<string, any> = {
      id: item.id,
      pedido_reposicion_id: item.pedido_reposicion_id ?? rawPedido.id,
      producto_sucursal_id: item.producto_sucursal_id,
      producto_id: item.producto_id,
      producto_codigo: item.producto_codigo,
      producto_nombre: item.producto_nombre,
      producto_marca: item.producto_marca ?? null,
      producto_modelo: item.producto_modelo ?? null,
      producto_presentacion: item.producto_presentacion ?? null,
      cantidad,
      cantidad_asignada: cantidadAsignada,
      cantidad_enviada: cantidadEnviada,
      cantidad_recibida: cantidadRecibida,
      cantidad_pendiente: Math.max(0, cantidad - cantidadRecibida),
      desglose_estados: desglose,
    };

    if (item.cantidad_disponible !== undefined) {
      baseItem.cantidad_disponible = Number(item.cantidad_disponible);
    }
    if (item.costo_reposicion_ars !== undefined) {
      baseItem.costo_reposicion_ars =
        item.costo_reposicion_ars !== null ? Number(item.costo_reposicion_ars) : null;
    }

    if (esVistaCentral) {
      baseItem.cantidad_en_compra = cantidadEnCompra;
      baseItem.pendiente_compras = Math.max(0, cantidad - cantidadAsignada - cantidadEnCompra);
      baseItem.estado_compras = (item.estado_compras ?? 'pendiente') as EstadoComprasLinea;
      baseItem.procesado_compras_at = item.procesado_compras_at ?? null;
      baseItem.nota_compras = item.nota_compras ?? null;
      if (item.cantidad_comprada !== undefined) {
        baseItem.cantidad_comprada = Number(item.cantidad_comprada ?? 0);
      }
      if (item.cantidad_trasladada !== undefined) {
        baseItem.cantidad_trasladada = Number(item.cantidad_trasladada ?? 0);
      }
    }

    return baseItem;
  });

  const proyectado: Record<string, any> = {
    id: rawPedido.id,
    numero: rawPedido.numero ?? '',
    tenant_id: rawPedido.tenant_id,
    sucursal_id: rawPedido.sucursal_id,
    sucursal_nombre: rawPedido.sucursal_nombre,
    producto_sucursal_id: rawPedido.producto_sucursal_id,
    usuario_id: rawPedido.usuario_id,
    usuario_nombre: rawPedido.usuario_nombre,
    cantidad: Number(rawPedido.cantidad ?? 0),
    producto_nombre: rawPedido.producto_nombre ?? '',
    producto_codigo: rawPedido.producto_codigo ?? null,
    urgencia: (rawPedido.urgencia ?? 'media') as NivelUrgencia,
    notas: rawPedido.notas ?? null,
    en_revision: enRevision,
    en_revision_at: rawPedido.en_revision_at ?? null,
    asignado_at: rawPedido.asignado_at ?? null,
    enviado_at: rawPedido.enviado_at ?? null,
    recibido_at: rawPedido.recibido_at ?? null,
    estado: estadoCalculado,
    estados_coincidentes: estadosCoincidentes,
    desglose_estados: desglosePedido,
    editable_por_pdv: editablePorPdv,
    resumen_cantidades: {
      solicitado: lineasContadores.reduce((s, l) => s + l.cantidad, 0),
      asignado: totalAsignado,
      enviado: totalEnviado,
      recibido: totalRecibido,
      sin_stock: desglosePedido.sin_stock,
      listo_para_enviar: desglosePedido.asignado_sin_enviar,
      en_transito: desglosePedido.enviado,
      ...(esVistaCentral ? { en_compra: totalEnCompra } : {}),
    },
    origen: rawPedido.origen ?? 'manual',
    fecha: rawPedido.fecha,
    created_at: rawPedido.created_at,
    updated_at: rawPedido.updated_at,
    items: itemsProyectados,
  };

  if (rawPedido.remitos !== undefined) {
    proyectado.remitos = rawPedido.remitos;
  }
  if (rawPedido.traslados !== undefined) {
    proyectado.traslados = rawPedido.traslados;
  }

  if (esVistaCentral) {
    proyectado.proveedor_id = rawPedido.proveedor_id ?? null;
    proyectado.proveedor_nombre = rawPedido.proveedor_nombre ?? null;
    if (rawPedido.compras_count !== undefined) {
      proyectado.compras_count = Number(rawPedido.compras_count ?? 0);
    }
    if (rawPedido.compras !== undefined) {
      proyectado.compras = rawPedido.compras;
    }
  }

  return proyectado;
}

export class PedidoReposicionRepository {
  async obtenerCentralIdTenant(tenantId: string, client?: PoolClient): Promise<string | null> {
    const { rows } = await (client ?? pool).query<{ id: string }>(
      `SELECT id FROM public.sucursal
       WHERE tenant_id = $1 AND es_central = TRUE AND activo = TRUE
       LIMIT 1`,
      [tenantId]
    );
    return rows[0]?.id ?? null;
  }

  async obtenerContextoUsuario(tenantId: string, alcance: SucursalAlcance) {
    const { rows: sucursales } = await pool.query<{
      id: string;
      nombre: string;
      es_central: boolean;
      activo: boolean;
    }>(
      `SELECT id, nombre, es_central, activo
       FROM public.sucursal
       WHERE tenant_id = $1 AND activo = TRUE
       ORDER BY es_central DESC, nombre ASC`,
      [tenantId]
    );

    const central = sucursales.find((s) => s.es_central) ?? null;
    const tieneAccesoCentral = Boolean(
      central && alcance.sucursalesActivasIds.includes(central.id)
    );
    const pdvsAsignados = sucursales
      .filter((s) => !s.es_central && alcance.sucursalesActivasIds.includes(s.id))
      .map((s) => ({ id: s.id, nombre: s.nombre }));
    const todosLosPdvs = tieneAccesoCentral
      ? sucursales.filter((s) => !s.es_central).map((s) => ({ id: s.id, nombre: s.nombre }))
      : pdvsAsignados;

    return {
      tiene_acceso_central: tieneAccesoCentral,
      central_sucursal: central ? { id: central.id, nombre: central.nombre } : null,
      pdvs_asignados: pdvsAsignados,
      sucursales_disponibles: todosLosPdvs,
    };
  }

  async resolverContexto(
    tenantId: string,
    alcance?: SucursalAlcance,
    opciones?: OpcionesContextoReposicion
  ): Promise<ContextoResueltoReposicion> {
    if (!alcance) {
      const centralId = await this.obtenerCentralIdTenant(tenantId);
      return { esCentral: true, centralSucursalId: centralId, sucursalIdsVisibles: undefined };
    }

    const centralSucursalId =
      alcance.centralSucursalId !== undefined
        ? alcance.centralSucursalId
        : await this.obtenerCentralIdTenant(tenantId);

    const tieneAccesoCentral =
      alcance.tieneAccesoCentral !== undefined
        ? alcance.tieneAccesoCentral
        : Boolean(centralSucursalId && alcance.sucursalesActivasIds.includes(centralSucursalId));

    if (opciones?.modo === 'central') {
      if (!tieneAccesoCentral) {
        throw new CatalogoError(
          'No tenés permisos para operar como Sucursal Central.',
          'SIN_PERMISO',
          403
        );
      }
      return {
        esCentral: true,
        centralSucursalId,
        sucursalIdsVisibles: undefined,
      };
    }

    if (opciones?.modo === 'pdv') {
      if (opciones.contextoSucursalId) {
        exigirSucursal(alcance, opciones.contextoSucursalId);
        return {
          esCentral: false,
          centralSucursalId,
          sucursalIdsVisibles: [opciones.contextoSucursalId],
        };
      }
      const pdvIds = alcance.sucursalIds.filter((id) => id !== centralSucursalId);
      return {
        esCentral: false,
        centralSucursalId,
        sucursalIdsVisibles: pdvIds,
      };
    }

    if (tieneAccesoCentral) {
      return {
        esCentral: true,
        centralSucursalId,
        sucursalIdsVisibles: undefined,
      };
    }

    return {
      esCentral: false,
      centralSucursalId,
      sucursalIdsVisibles: alcance.sucursalIds,
    };
  }

  async resolverSucursalDeItems(
    tenantId: string,
    items: PedidoReposicionItemInput[],
    sucursalIdEsperada?: string
  ): Promise<string | null> {
    const ids = [...new Set(items.map((item) => item.producto_sucursal_id))];
    if (ids.length === 0) return null;

    const { rows } = await pool.query(
      `SELECT ps.id, ps.sucursal_id, s.es_central
       FROM public.producto_sucursal ps
       JOIN public.producto p ON p.id = ps.producto_id
       JOIN public.sucursal s ON s.id = ps.sucursal_id
       WHERE p.tenant_id = $1
         AND ps.id = ANY($2::uuid[])
         AND ps.deleted_at IS NULL
         AND p.deleted_at IS NULL`,
      [tenantId, ids]
    );
    if (rows.length !== ids.length) {
      return null;
    }

    const sucursales = [...new Set(rows.map((row) => row.sucursal_id as string))];
    if (sucursales.length !== 1) {
      throw new BusinessError('Todos los productos de un pedido deben pertenecer a la misma sucursal.');
    }
    const sucursalId = sucursales[0];
    if (sucursalIdEsperada && sucursalId !== sucursalIdEsperada) {
      throw new BusinessError('Los productos seleccionados no pertenecen a la sucursal del pedido.');
    }
    if (rows[0].es_central === true) {
      throw new BusinessError('Los pedidos de reposición deben solicitarse para un Punto de Venta, no para Casa Central.');
    }
    return sucursalId;
  }

  async findAll(
    tenantId: string,
    sucursalId?: string,
    sucursalIds?: string[],
    esVistaCentral = true,
    filtros?: PedidoReposicionFiltros
  ) {
    if (sucursalIds && sucursalIds.length === 0) return [];
    const params: unknown[] = [tenantId];
    let sucursalClause = '';
    if (sucursalId) {
      params.push(sucursalId);
      sucursalClause = `AND pr.sucursal_id = $${params.length}`;
    }
    let alcanceClause = '';
    if (sucursalIds) {
      params.push(sucursalIds);
      alcanceClause = `AND pr.sucursal_id = ANY($${params.length}::uuid[])`;
    }

    const extraClauses: string[] = [];
    if (filtros?.urgencia) {
      params.push(filtros.urgencia);
      extraClauses.push(`pr.urgencia = $${params.length}`);
    }
    if (filtros?.search && filtros.search.trim()) {
      params.push(`%${filtros.search.trim()}%`);
      const idx = params.length;
      extraClauses.push(`(
        pr.numero ILIKE $${idx}
        OR s.nombre ILIKE $${idx}
        OR COALESCE(pr.notas, '') ILIKE $${idx}
        OR EXISTS (
          SELECT 1
          FROM public.pedido_reposicion_detalle prd
          JOIN public.producto_sucursal ps ON ps.id = prd.producto_sucursal_id
          JOIN public.producto p ON p.id = ps.producto_id
          WHERE prd.pedido_reposicion_id = pr.id
            AND (p.nombre ILIKE $${idx} OR p.codigo ILIKE $${idx} OR COALESCE(p.marca, '') ILIKE $${idx})
        )
      )`);
    }
    const extraSql = extraClauses.length > 0 ? `AND ${extraClauses.join(' AND ')}` : '';
    const orderSql =
      filtros?.orden === 'prioridad'
        ? `(${URGENCIA_WEIGHT_SQL}) DESC, pr.fecha ASC, pr.numero ASC`
        : `pr.fecha ASC, pr.numero ASC`;

    const query = `
      SELECT pr.*,
             s.nombre  AS sucursal_nombre,
             u.nombre  AS usuario_nombre,
             pv.nombre AS proveedor_nombre,
             ${ITEMS_AGG_SQL}
      FROM public.pedido_reposicion pr
      JOIN public.sucursal s ON s.id = pr.sucursal_id
      JOIN public.usuario  u ON u.id = pr.usuario_id
      LEFT JOIN public.proveedor pv ON pv.id = pr.proveedor_id
      WHERE pr.tenant_id = $1 ${sucursalClause} ${alcanceClause} ${extraSql}
      ORDER BY ${orderSql}
    `;
    const { rows } = await pool.query(query, params);
    const proyectados = rows.map((row) => proyectarPedidoSegunRol(row, esVistaCentral));

    if (filtros?.estados && filtros.estados.length > 0) {
      const permitidos = new Set(filtros.estados);
      return proyectados.filter((pedido) =>
        (pedido.estados_coincidentes as EstadoLogisticoPedido[]).some((e) => permitidos.has(e))
      );
    }

    return proyectados;
  }

  async findPaginated(
    tenantId: string,
    limit: number,
    offset: number,
    sucursalId?: string,
    sucursalIds?: string[],
    esVistaCentral = true
  ) {
    if (sucursalIds && sucursalIds.length === 0) return { items: [], hasMore: false };
    const sentinel = getLimitSentinel(limit);
    const params: unknown[] = [tenantId, sentinel, offset];
    let sucursalClause = '';
    if (sucursalId) {
      params.push(sucursalId);
      sucursalClause = `AND pr.sucursal_id = $${params.length}`;
    }
    let alcanceClause = '';
    if (sucursalIds) {
      params.push(sucursalIds);
      alcanceClause = `AND pr.sucursal_id = ANY($${params.length}::uuid[])`;
    }
    const { rows } = await pool.query(
      `SELECT pr.*,
              s.nombre  AS sucursal_nombre,
              u.nombre  AS usuario_nombre,
              pv.nombre AS proveedor_nombre,
              ${ITEMS_AGG_SQL}
       FROM public.pedido_reposicion pr
       JOIN public.sucursal s ON s.id = pr.sucursal_id
       JOIN public.usuario  u ON u.id = pr.usuario_id
       LEFT JOIN public.proveedor pv ON pv.id = pr.proveedor_id
       WHERE pr.tenant_id = $1 ${sucursalClause} ${alcanceClause}
       ORDER BY pr.fecha ASC, pr.numero ASC
       LIMIT $2 OFFSET $3`,
      params
    );
    const proyectados = rows.map((row) => proyectarPedidoSegunRol(row, esVistaCentral));
    return sliceWithHasMore(proyectados, limit);
  }

  async findPaginatedWithTotal(
    tenantId: string,
    limit: number,
    offset: number,
    sucursalId?: string,
    filtros?: PedidoReposicionFiltros,
    sortBy?: string,
    sortDir?: string,
    sucursalIds?: string[],
    esVistaCentral = true
  ) {
    if (sucursalIds && sucursalIds.length === 0) return { items: [], total: 0 };
    const params: unknown[] = [tenantId];
    let sucursalClause = '';
    if (sucursalId) {
      params.push(sucursalId);
      sucursalClause = `AND pr.sucursal_id = $${params.length}`;
    }
    let alcanceClause = '';
    if (sucursalIds) {
      params.push(sucursalIds);
      alcanceClause = `AND pr.sucursal_id = ANY($${params.length}::uuid[])`;
    }

    const filterClauses: string[] = [];
    if (filtros?.producto) {
      params.push(`%${filtros.producto}%`);
      filterClauses.push(`(
        pr.numero ILIKE $${params.length}
        OR EXISTS (
          SELECT 1
          FROM public.pedido_reposicion_detalle prd
          JOIN public.producto_sucursal ps ON ps.id = prd.producto_sucursal_id
          JOIN public.producto p ON p.id = ps.producto_id
          WHERE prd.pedido_reposicion_id = pr.id
            AND (p.nombre ILIKE $${params.length} OR p.codigo ILIKE $${params.length})
        )
      )`);
    }
    if (filtros?.sucursal) {
      params.push(filtros.sucursal);
      filterClauses.push(`s.nombre = $${params.length}`);
    }
    if (filtros?.proveedor && esVistaCentral) {
      params.push(filtros.proveedor);
      filterClauses.push(`pv.nombre = $${params.length}`);
    }
    if (filtros?.estado) {
      params.push(filtros.estado);
      filterClauses.push(`pr.estado = $${params.length}`);
    }
    if (filtros?.urgencia) {
      params.push(filtros.urgencia);
      filterClauses.push(`pr.urgencia = $${params.length}`);
    }
    if (filtros?.usuario) {
      params.push(`%${filtros.usuario}%`);
      filterClauses.push(`u.nombre ILIKE $${params.length}`);
    }
    const filtersSql = filterClauses.length ? `AND ${filterClauses.join(' AND ')}` : '';

    const defaultOrder =
      filtros?.orden === 'prioridad'
        ? 'urgencia_peso DESC, pr.fecha ASC, pr.numero ASC'
        : 'pr.fecha ASC, pr.numero ASC';
    const orderBy = buildMultiOrderByClause(parseSortParam(sortBy, sortDir), SORTABLE_COLUMNS, defaultOrder);

    const countQuery = `
      SELECT COUNT(*) FROM public.pedido_reposicion pr
      JOIN public.sucursal s ON s.id = pr.sucursal_id
      JOIN public.usuario  u ON u.id = pr.usuario_id
      LEFT JOIN public.proveedor pv ON pv.id = pr.proveedor_id
      WHERE pr.tenant_id = $1 ${sucursalClause} ${alcanceClause} ${filtersSql}
    `;
    const dataParams = [...params, limit, offset];
    const dataQuery = `
      SELECT pr.*,
             s.nombre  AS sucursal_nombre,
             u.nombre  AS usuario_nombre,
             pv.nombre AS proveedor_nombre,
             ${ITEMS_AGG_SQL}
      FROM public.pedido_reposicion pr
      JOIN public.sucursal s ON s.id = pr.sucursal_id
      JOIN public.usuario  u ON u.id = pr.usuario_id
      LEFT JOIN public.proveedor pv ON pv.id = pr.proveedor_id
      WHERE pr.tenant_id = $1 ${sucursalClause} ${alcanceClause} ${filtersSql}
      ORDER BY ${orderBy}
      LIMIT $${params.length + 1} OFFSET $${params.length + 2}
    `;

    const [countResult, dataResult] = await Promise.all([
      pool.query(countQuery, params),
      pool.query(dataQuery, dataParams),
    ]);

    return {
      items: dataResult.rows.map((row) => proyectarPedidoSegunRol(row, esVistaCentral)),
      total: Number(countResult.rows[0].count),
    };
  }

  async findById(
    tenantId: string,
    id: string,
    alcance?: SucursalAlcance,
    opciones?: OpcionesContextoReposicion
  ) {
    const contexto = await this.resolverContexto(tenantId, alcance, opciones);
    const { rows: prRows } = await pool.query(
      `SELECT pr.*,
              s.nombre  AS sucursal_nombre,
              u.nombre  AS usuario_nombre,
              pv.nombre AS proveedor_nombre
       FROM public.pedido_reposicion pr
       JOIN public.sucursal s ON s.id = pr.sucursal_id
       JOIN public.usuario  u ON u.id = pr.usuario_id
       LEFT JOIN public.proveedor pv ON pv.id = pr.proveedor_id
       WHERE pr.tenant_id = $1 AND pr.id = $2`,
      [tenantId, id]
    );
    const pedido = prRows[0];
    if (!pedido) return null;
    if (!contexto.esCentral && alcance) {
      if (contexto.sucursalIdsVisibles && !contexto.sucursalIdsVisibles.includes(pedido.sucursal_id as string)) {
        exigirSucursal(alcance, pedido.sucursal_id as string);
      }
      exigirSucursal(alcance, pedido.sucursal_id as string);
    }

    const [{ rows: items }, { rows: compras }, { rows: traslados }, { rows: remitos }] = await Promise.all([
      pool.query(
        `SELECT prd.id,
                prd.pedido_reposicion_id,
                prd.producto_sucursal_id,
                prd.cantidad,
                prd.cantidad_asignada,
                prd.cantidad_en_compra,
                prd.cantidad_enviada,
                prd.cantidad_recibida,
                prd.estado_compras,
                prd.procesado_compras_at,
                prd.nota_compras,
                p.id     AS producto_id,
                p.codigo AS producto_codigo,
                p.nombre AS producto_nombre,
                p.marca  AS producto_marca,
                p.modelo AS producto_modelo,
                p.presentacion AS producto_presentacion,
                psc.cantidad_disponible,
                psc.costo_efectivo_ars AS costo_reposicion_ars,
                COALESCE((
                  SELECT SUM(cr.cantidad)::integer
                  FROM public.compra_recepcion cr
                  JOIN public.operacion_detalle od ON od.id = cr.operacion_detalle_id
                  JOIN public.operacion o ON o.id = od.operacion_id
                  WHERE cr.pedido_reposicion_id = prd.pedido_reposicion_id
                    AND cr.producto_sucursal_id = prd.producto_sucursal_id
                    AND o.cancelled_at IS NULL
                ), 0) AS cantidad_comprada,
                COALESCE((
                  SELECT SUM(od.cantidad)::integer FROM public.traslado t
                  JOIN public.operacion_detalle od ON od.operacion_id = t.operacion_id
                  JOIN public.producto_sucursal origen ON origen.id = od.producto_sucursal_id
                  WHERE t.pedido_reposicion_id = prd.pedido_reposicion_id
                    AND t.etapa = 'RECIBIDO' AND origen.producto_id = p.id
                ), 0) AS cantidad_trasladada
         FROM public.pedido_reposicion_detalle prd
         JOIN public.producto_sucursal_catalogo psc ON psc.id = prd.producto_sucursal_id
         JOIN public.producto p ON p.id = psc.producto_id
         WHERE prd.pedido_reposicion_id = $1
         ORDER BY p.nombre`,
        [id]
      ),
      contexto.esCentral
        ? pool.query(
            `SELECT DISTINCT o.id,
                    o.numero,
                    o.fecha,
                    o.estado_financiero,
                    o.cancelled_at,
                    c.total_ars,
                    c.numero_remito,
                    c.numero_factura,
                    pv.nombre AS proveedor_nombre,
                    CASE
                      WHEN NOT EXISTS (
                        SELECT 1 FROM public.operacion_detalle od2
                        WHERE od2.operacion_id = o.id AND od2.cantidad_impactada_stock > 0
                      ) THEN 'PENDIENTE'
                      WHEN NOT EXISTS (
                        SELECT 1 FROM public.operacion_detalle od2
                        WHERE od2.operacion_id = o.id AND od2.cantidad_impactada_stock < od2.cantidad
                      ) THEN 'COMPLETO'
                      ELSE 'PARCIAL'
                    END AS estado_stock
             FROM public.operacion o
             JOIN public.compra c ON c.operacion_id = o.id
             JOIN public.proveedor pv ON pv.id = c.proveedor_id
             WHERE o.tenant_id = $2
               AND (
                 EXISTS (
                   SELECT 1 FROM public.compra_recepcion cr
                   JOIN public.operacion_detalle od ON od.id = cr.operacion_detalle_id
                   WHERE od.operacion_id = o.id AND cr.pedido_reposicion_id = $1
                 )
                 OR EXISTS (
                   SELECT 1 FROM public.pedido_reposicion_compra prc
                   WHERE prc.compra_operacion_id = o.id AND prc.pedido_reposicion_id = $1
                 )
               )
             ORDER BY o.fecha DESC`,
            [id, tenantId]
          )
        : Promise.resolve({ rows: [] }),
      pool.query(
        `SELECT o.id, o.numero, t.etapa, s.nombre AS origen, o.cancelled_at IS NOT NULL AS cancelado
         FROM public.traslado t
         JOIN public.operacion o ON o.id = t.operacion_id AND o.tenant_id = $2
         JOIN public.usuario_sucursal us ON us.id = o.usuario_sucursal_id
         JOIN public.sucursal s ON s.id = us.sucursal_id
         WHERE t.pedido_reposicion_id = $1 ORDER BY o.fecha DESC`,
        [id, tenantId]
      ),
      pool.query(
        `SELECT r.id,
                r.numero_remito,
                r.traslado_operacion_id,
                r.fecha,
                u.nombre AS enviado_por_nombre,
                t.etapa,
                COALESCE((
                  SELECT json_agg(
                    json_build_object(
                      'id', rd.id,
                      'pedido_reposicion_detalle_id', rd.pedido_reposicion_detalle_id,
                      'producto_id', p.id,
                      'producto_codigo', p.codigo,
                      'producto_nombre', p.nombre,
                      'cantidad_enviada', rd.cantidad_enviada,
                      'cantidad_recibida', rd.cantidad_recibida
                    )
                    ORDER BY p.nombre
                  )
                  FROM public.pedido_reposicion_remito_detalle rd
                  JOIN public.pedido_reposicion_detalle prd ON prd.id = rd.pedido_reposicion_detalle_id
                  JOIN public.producto_sucursal ps ON ps.id = prd.producto_sucursal_id
                  JOIN public.producto p ON p.id = ps.producto_id
                  WHERE rd.remito_id = r.id
                ), '[]'::json) AS lineas
         FROM public.pedido_reposicion_remito r
         LEFT JOIN public.usuario u ON u.id = r.enviado_por
         LEFT JOIN public.traslado t ON t.operacion_id = r.traslado_operacion_id
         WHERE r.pedido_reposicion_id = $1 AND r.tenant_id = $2
         ORDER BY r.fecha ASC, r.numero_remito ASC`,
        [id, tenantId]
      ),
    ]);

    return proyectarPedidoSegunRol(
      {
        ...pedido,
        items,
        compras,
        traslados,
        remitos,
      },
      contexto.esCentral
    );
  }

  async findValoresUnicos(tenantId: string, campo: string, sucursalIds?: string[]): Promise<string[]> {
    if (sucursalIds && sucursalIds.length === 0) return [];
    const params: unknown[] = [tenantId];
    let alcanceClause = '';
    if (sucursalIds) {
      params.push(sucursalIds);
      alcanceClause = `AND pr.sucursal_id = ANY($${params.length}::uuid[])`;
    }

    if (campo === 'producto') {
      const { rows } = await pool.query(
        `SELECT DISTINCT p.nombre AS valor
         FROM public.pedido_reposicion pr
         JOIN public.pedido_reposicion_detalle prd ON prd.pedido_reposicion_id = pr.id
         JOIN public.producto_sucursal ps ON ps.id = prd.producto_sucursal_id
         JOIN public.producto p ON p.id = ps.producto_id
         WHERE pr.tenant_id = $1 ${alcanceClause} AND p.nombre IS NOT NULL
         ORDER BY valor`,
        params
      );
      return rows.map((r) => r.valor);
    }

    if (campo === 'sucursal') {
      const { rows } = await pool.query(
        `SELECT DISTINCT s.nombre AS valor
         FROM public.pedido_reposicion pr
         JOIN public.sucursal s ON s.id = pr.sucursal_id
         WHERE pr.tenant_id = $1 ${alcanceClause} AND s.nombre IS NOT NULL
         ORDER BY valor`,
        params
      );
      return rows.map((r) => r.valor);
    }

    if (campo === 'proveedor') {
      const { rows } = await pool.query(
        `SELECT DISTINCT pv.nombre AS valor
         FROM public.pedido_reposicion pr
         JOIN public.proveedor pv ON pv.id = pr.proveedor_id
         WHERE pr.tenant_id = $1 ${alcanceClause} AND pv.nombre IS NOT NULL
         ORDER BY valor`,
        params
      );
      return rows.map((r) => r.valor);
    }

    if (campo === 'usuario') {
      const { rows } = await pool.query(
        `SELECT DISTINCT u.nombre AS valor
         FROM public.pedido_reposicion pr
         JOIN public.usuario u ON u.id = pr.usuario_id
         WHERE pr.tenant_id = $1 ${alcanceClause} AND u.nombre IS NOT NULL
         ORDER BY valor`,
        params
      );
      return rows.map((r) => r.valor);
    }

    if (campo === 'estado') {
      const { rows } = await pool.query(
        `SELECT DISTINCT pr.estado AS valor
         FROM public.pedido_reposicion pr
         WHERE pr.tenant_id = $1 ${alcanceClause} AND pr.estado IS NOT NULL AND pr.estado <> ''
         ORDER BY valor`,
        params
      );
      return rows.map((r) => r.valor);
    }

    return [];
  }

  async insert(
    tenantId: string,
    usuarioId: string,
    sucursalId: string,
    data: PedidoReposicionCrearData,
    alcance?: SucursalAlcance,
    opciones?: OpcionesContextoReposicion
  ) {
    const id = await withTransaction(async (client) => {
      const primerItem = data.items[0];
      const totalUnidades = data.items.reduce((acc, it) => acc + it.cantidad, 0);
      const { rows } = await client.query(
        `INSERT INTO public.pedido_reposicion
           (tenant_id, sucursal_id, producto_sucursal_id, usuario_id, proveedor_id, cantidad, estado, urgencia, notas, origen)
         VALUES ($1, $2, $3, $4, $5, $6, 'sin_stock', $7, $8, $9)
         RETURNING id`,
        [
          tenantId,
          sucursalId,
          primerItem?.producto_sucursal_id ?? null,
          usuarioId,
          data.proveedor_id ?? null,
          totalUnidades,
          data.urgencia ?? 'media',
          data.notas?.trim() || null,
          data.origen ?? 'manual',
        ]
      );
      const pedidoId = rows[0].id as string;

      for (const item of data.items) {
        await client.query(
          `INSERT INTO public.pedido_reposicion_detalle (pedido_reposicion_id, producto_sucursal_id, cantidad)
           VALUES ($1, $2, $3)`,
          [pedidoId, item.producto_sucursal_id, item.cantidad]
        );
      }

      return pedidoId;
    });

    return this.findById(tenantId, id, alcance, opciones);
  }

  async actualizar(
    tenantId: string,
    id: string,
    data: PedidoReposicionActualizarData,
    alcance: SucursalAlcance,
    opciones?: OpcionesContextoReposicion
  ) {
    await withTransaction(async (client) => {
      const { rows: [pedido] } = await client.query<{
        id: string;
        sucursal_id: string;
        estado: string;
        en_revision: boolean;
      }>(
        `SELECT id, sucursal_id, estado, en_revision
         FROM public.pedido_reposicion
         WHERE tenant_id = $1 AND id = $2
         FOR UPDATE`,
        [tenantId, id]
      );
      if (!pedido) throw recursoNoDisponible();

      const contexto = await this.resolverContexto(tenantId, alcance, opciones);
      if (!contexto.esCentral) {
        exigirSucursal(alcance, pedido.sucursal_id, true);
      }

      if (pedido.estado === 'cancelado') {
        throw new ConflictError('El pedido está cancelado y no puede editarse.');
      }

      const { rows: [contadores] } = await client.query<{
        procesado: boolean;
      }>(
        `SELECT EXISTS (
           SELECT 1 FROM public.pedido_reposicion_detalle
           WHERE pedido_reposicion_id = $1
             AND (cantidad_asignada > 0 OR cantidad_en_compra > 0 OR cantidad_enviada > 0 OR cantidad_recibida > 0)
         ) AS procesado`,
        [id]
      );

      if (pedido.en_revision || contadores?.procesado) {
        throw new ConflictError(
          'El pedido ya se encuentra En Revisión por Central y quedó bloqueado para edición.'
        );
      }

      const sucursalItems = await this.resolverSucursalDeItemsEnTx(client, tenantId, data.items, pedido.sucursal_id);
      if (!sucursalItems) throw recursoNoDisponible();

      await client.query(
        'DELETE FROM public.pedido_reposicion_detalle WHERE pedido_reposicion_id = $1',
        [id]
      );

      for (const item of data.items) {
        await client.query(
          `INSERT INTO public.pedido_reposicion_detalle (pedido_reposicion_id, producto_sucursal_id, cantidad)
           VALUES ($1, $2, $3)`,
          [id, item.producto_sucursal_id, item.cantidad]
        );
      }

      const primerItem = data.items[0];
      const totalUnidades = data.items.reduce((acc, it) => acc + it.cantidad, 0);
      await client.query(
        `UPDATE public.pedido_reposicion
         SET urgencia = COALESCE($2, urgencia),
             notas = CASE WHEN $3::boolean THEN $4 ELSE notas END,
             producto_sucursal_id = $5,
             cantidad = $6,
             updated_at = NOW()
         WHERE id = $1`,
        [
          id,
          data.urgencia ?? null,
          data.notas !== undefined,
          data.notas?.trim() || null,
          primerItem?.producto_sucursal_id ?? null,
          totalUnidades,
        ]
      );
    });

    return this.findById(tenantId, id, alcance, opciones);
  }

  private async resolverSucursalDeItemsEnTx(
    client: PoolClient,
    tenantId: string,
    items: PedidoReposicionItemInput[],
    sucursalIdEsperada: string
  ): Promise<string | null> {
    const ids = [...new Set(items.map((item) => item.producto_sucursal_id))];
    if (ids.length === 0) return null;

    const { rows } = await client.query(
      `SELECT ps.id, ps.sucursal_id, s.es_central
       FROM public.producto_sucursal ps
       JOIN public.producto p ON p.id = ps.producto_id
       JOIN public.sucursal s ON s.id = ps.sucursal_id
       WHERE p.tenant_id = $1
         AND ps.id = ANY($2::uuid[])
         AND ps.deleted_at IS NULL
         AND p.deleted_at IS NULL`,
      [tenantId, ids]
    );
    if (rows.length !== ids.length) return null;

    const sucursales = [...new Set(rows.map((row) => row.sucursal_id as string))];
    if (sucursales.length !== 1 || sucursales[0] !== sucursalIdEsperada) {
      throw new BusinessError('Los productos seleccionados no pertenecen a la sucursal del pedido.');
    }
    if (rows[0].es_central === true) {
      throw new BusinessError('Los pedidos de reposición deben pertenecer a un Punto de Venta.');
    }
    return sucursales[0];
  }

  async marcarEnRevision(tenantId: string, id: string, alcance: SucursalAlcance) {
    await this.exigirContextoCentral(tenantId, alcance);

    await withTransaction(async (client) => {
      const { rows: [pedido] } = await client.query<{ id: string; estado: string }>(
        `SELECT id, estado FROM public.pedido_reposicion
         WHERE tenant_id = $1 AND id = $2
         FOR UPDATE`,
        [tenantId, id]
      );
      if (!pedido) throw recursoNoDisponible();
      if (pedido.estado === 'cancelado') {
        throw new ConflictError('No se puede poner en revisión un pedido cancelado.');
      }

      await client.query(
        `UPDATE public.pedido_reposicion
         SET en_revision = TRUE,
             en_revision_at = COALESCE(en_revision_at, NOW()),
             en_revision_por = COALESCE(en_revision_por, $2),
             updated_at = NOW()
         WHERE id = $1`,
        [id, alcance.usuarioId]
      );
      await recalcularCabeceraPedidoEnTx(client, id);
    });

    return this.findById(tenantId, id, alcance, { modo: 'central' });
  }

  async obtenerComprasAgregadas(
    tenantId: string,
    alcance: SucursalAlcance,
    filtros?: {
      search?: string;
      sucursalId?: string;
      urgencia?: NivelUrgencia;
      orden?: OrdenReposicion;
    }
  ) {
    const centralId = await this.exigirContextoCentral(tenantId, alcance);

    const { rows } = await pool.query<{
      linea_id: string;
      pedido_id: string;
      pedido_numero: string;
      sucursal_id: string;
      sucursal_nombre: string;
      fecha: string;
      urgencia: NivelUrgencia;
      cantidad_solicitada: number;
      cantidad_asignada: number;
      cantidad_en_compra: number;
      estado_compras: EstadoComprasLinea;
      producto_id: string;
      producto_codigo: string;
      producto_nombre: string;
      producto_marca: string | null;
      producto_modelo: string | null;
      producto_presentacion: string | null;
      costo_reposicion_ars: string | null;
      costo_reposicion_usd: string | null;
      moneda_costo: string | null;
      stock_central_disponible: number;
      stock_central_reservado: number;
    }>(
      `SELECT prd.id                      AS linea_id,
              pr.id                       AS pedido_id,
              pr.numero                   AS pedido_numero,
              pr.sucursal_id,
              s.nombre                    AS sucursal_nombre,
              pr.fecha,
              pr.urgencia,
              prd.cantidad                AS cantidad_solicitada,
              prd.cantidad_asignada,
              prd.cantidad_en_compra,
              prd.estado_compras,
              p.id                        AS producto_id,
              p.codigo                    AS producto_codigo,
              p.nombre                    AS producto_nombre,
              p.marca                     AS producto_marca,
              p.modelo                    AS producto_modelo,
              p.presentacion              AS producto_presentacion,
              p.costo_reposicion_base_ars_resuelto AS costo_reposicion_ars,
              p.costo_reposicion_base_usd AS costo_reposicion_usd,
              p.moneda_costo_reposicion_base AS moneda_costo,
              COALESCE(ps_central.cantidad_disponible, 0)::integer AS stock_central_disponible,
              COALESCE(ps_central.cantidad_reservada, 0)::integer  AS stock_central_reservado
       FROM public.pedido_reposicion_detalle prd
       JOIN public.pedido_reposicion pr ON pr.id = prd.pedido_reposicion_id
       JOIN public.sucursal s ON s.id = pr.sucursal_id
       JOIN public.producto_sucursal ps_pdv ON ps_pdv.id = prd.producto_sucursal_id
       JOIN public.producto_catalogo p ON p.id = ps_pdv.producto_id AND p.tenant_id = pr.tenant_id
       LEFT JOIN public.producto_sucursal ps_central
         ON ps_central.producto_id = p.id
        AND ps_central.sucursal_id = $2
        AND ps_central.deleted_at IS NULL
       WHERE pr.tenant_id = $1
         AND pr.estado <> 'cancelado'
         AND prd.estado_compras IN ('pendiente', 'procesado_parcial')
         AND (prd.cantidad - prd.cantidad_asignada - prd.cantidad_en_compra) > 0
       ORDER BY pr.fecha ASC, pr.numero ASC`,
      [tenantId, centralId]
    );

    const agrupado = new Map<string, {
      producto_id: string;
      producto_codigo: string;
      producto_nombre: string;
      producto_marca: string | null;
      producto_modelo: string | null;
      producto_presentacion: string | null;
      costo_reposicion_ars: number | null;
      costo_reposicion_usd: number | null;
      moneda_costo: string;
      stock_central_disponible: number;
      stock_central_reservado: number;
      lineas: Array<{
        linea_id: string;
        pedido_id: string;
        pedido_numero: string;
        sucursal_id: string;
        sucursal_nombre: string;
        fecha: string;
        urgencia: NivelUrgencia;
        cantidad_solicitada: number;
        cantidad_ya_cubierta: number;
        cantidad_pendiente: number;
      }>;
    }>();

    for (const fila of rows) {
      const cubierta = Number(fila.cantidad_asignada) + Number(fila.cantidad_en_compra);
      const pendiente = Math.max(0, Number(fila.cantidad_solicitada) - cubierta);
      if (pendiente <= 0) continue;

      let grupo = agrupado.get(fila.producto_id);
      if (!grupo) {
        grupo = {
          producto_id: fila.producto_id,
          producto_codigo: fila.producto_codigo,
          producto_nombre: fila.producto_nombre,
          producto_marca: fila.producto_marca,
          producto_modelo: fila.producto_modelo,
          producto_presentacion: fila.producto_presentacion,
          costo_reposicion_ars:
            fila.costo_reposicion_ars !== null ? Number(fila.costo_reposicion_ars) : null,
          costo_reposicion_usd:
            fila.costo_reposicion_usd !== null ? Number(fila.costo_reposicion_usd) : null,
          moneda_costo: fila.moneda_costo ?? 'ARS',
          stock_central_disponible: Number(fila.stock_central_disponible ?? 0),
          stock_central_reservado: Number(fila.stock_central_reservado ?? 0),
          lineas: [],
        };
        agrupado.set(fila.producto_id, grupo);
      }

      grupo.lineas.push({
        linea_id: fila.linea_id,
        pedido_id: fila.pedido_id,
        pedido_numero: fila.pedido_numero,
        sucursal_id: fila.sucursal_id,
        sucursal_nombre: fila.sucursal_nombre,
        fecha: fila.fecha,
        urgencia: fila.urgencia,
        cantidad_solicitada: Number(fila.cantidad_solicitada),
        cantidad_ya_cubierta: cubierta,
        cantidad_pendiente: pendiente,
      });
    }

    const q = filtros?.search?.trim().toLowerCase() ?? '';
    const resultados = [];

    for (const grupo of agrupado.values()) {
      if (filtros?.sucursalId && !grupo.lineas.some((l) => l.sucursal_id === filtros.sucursalId)) {
        continue;
      }
      if (filtros?.urgencia && !grupo.lineas.some((l) => l.urgencia === filtros.urgencia)) {
        continue;
      }
      if (q) {
        const coincide =
          grupo.producto_nombre.toLowerCase().includes(q) ||
          grupo.producto_codigo.toLowerCase().includes(q) ||
          (grupo.producto_marca ?? '').toLowerCase().includes(q) ||
          grupo.lineas.some((l) => l.pedido_numero.toLowerCase().includes(q));
        if (!coincide) continue;
      }

      const lineasOrdenadas =
        filtros?.orden === 'prioridad'
          ? [...grupo.lineas].sort((a, b) => {
              const diffUrg = PESO_URGENCIA[b.urgencia] - PESO_URGENCIA[a.urgencia];
              if (diffUrg !== 0) return diffUrg;
              const diffFecha = new Date(a.fecha).getTime() - new Date(b.fecha).getTime();
              if (diffFecha !== 0) return diffFecha;
              return a.pedido_numero.localeCompare(b.pedido_numero);
            })
          : grupo.lineas;

      const totalSolicitado = grupo.lineas.reduce((s, l) => s + l.cantidad_pendiente, 0);
      const faltante = Math.max(0, totalSolicitado - grupo.stock_central_disponible);
      const fechaMasAntigua = grupo.lineas[0].fecha;

      let urgenciaMaxima: NivelUrgencia = 'baja';
      for (const l of grupo.lineas) {
        if (PESO_URGENCIA[l.urgencia] > PESO_URGENCIA[urgenciaMaxima]) {
          urgenciaMaxima = l.urgencia;
        }
      }

      resultados.push({
        ...grupo,
        total_solicitado: totalSolicitado,
        faltante,
        cantidad_pedidos: grupo.lineas.length,
        fecha_mas_antigua: fechaMasAntigua,
        urgencia_maxima: urgenciaMaxima,
        lineas: lineasOrdenadas,
      });
    }

    resultados.sort((a, b) => {
      if (filtros?.orden === 'prioridad') {
        const diffUrg = PESO_URGENCIA[b.urgencia_maxima] - PESO_URGENCIA[a.urgencia_maxima];
        if (diffUrg !== 0) return diffUrg;
      }
      const diffFecha =
        new Date(a.fecha_mas_antigua).getTime() - new Date(b.fecha_mas_antigua).getTime();
      if (diffFecha !== 0) return diffFecha;
      return a.producto_nombre.localeCompare(b.producto_nombre);
    });

    return resultados;
  }

  async asignarTrasladoLote(tenantId: string, alcance: SucursalAlcance, data: LoteTrasladoInput) {
    const centralId = await this.exigirContextoCentral(tenantId, alcance);

    return withTransaction(async (client) => {
      const asignacionesPorProducto = new Map<string, Map<string, number>>();
      let totalUnidades = 0;

      for (const prod of data.productos) {
        const mapaLineas = asignacionesPorProducto.get(prod.producto_id) ?? new Map<string, number>();
        for (const asig of prod.asignaciones) {
          if (!Number.isInteger(asig.cantidad) || asig.cantidad < 0) {
            throw new BusinessError('Las cantidades a trasladar deben ser enteros mayores o iguales a 0.');
          }
          if (asig.cantidad === 0) continue;
          mapaLineas.set(asig.linea_id, (mapaLineas.get(asig.linea_id) ?? 0) + asig.cantidad);
          totalUnidades += asig.cantidad;
        }
        if (mapaLineas.size > 0) {
          asignacionesPorProducto.set(prod.producto_id, mapaLineas);
        }
      }

      if (totalUnidades <= 0) {
        throw new BusinessError('Asigná al menos una unidad para confirmar el traslado.');
      }

      const productoIds = [...asignacionesPorProducto.keys()].sort();
      const { rows: stocksCentral } = await client.query<{
        id: string;
        producto_id: string;
        cantidad_disponible: number;
        producto_nombre: string;
      }>(
        `SELECT ps.id, ps.producto_id, ps.cantidad_disponible, p.nombre AS producto_nombre
         FROM public.producto_sucursal ps
         JOIN public.producto p ON p.id = ps.producto_id
         WHERE p.tenant_id = $1
           AND ps.sucursal_id = $2
           AND ps.producto_id = ANY($3::uuid[])
           AND ps.deleted_at IS NULL
           AND ps.habilitado = TRUE
         ORDER BY ps.id
         FOR UPDATE OF ps`,
        [tenantId, centralId, productoIds]
      );

      const stockPorProducto = new Map(stocksCentral.map((s) => [s.producto_id, s]));
      for (const productoId of productoIds) {
        const stock = stockPorProducto.get(productoId);
        const totalProd = [...(asignacionesPorProducto.get(productoId)?.values() ?? [])].reduce(
          (a, b) => a + b,
          0
        );
        if (!stock || Number(stock.cantidad_disponible) < totalProd) {
          const disp = stock ? Number(stock.cantidad_disponible) : 0;
          const nombre = stock?.producto_nombre ?? 'el producto seleccionado';
          throw new CatalogoError(
            `Stock disponible insuficiente en Depósito Central para ${nombre}: hay ${disp} u. y se intentan asignar ${totalProd} u.`,
            'STOCK_INSUFICIENTE',
            409
          );
        }
      }

      const todasLasLineasIds = [...asignacionesPorProducto.values()]
        .flatMap((m) => [...m.keys()])
        .sort();

      const { rows: lineasRows } = await client.query<{
        id: string;
        pedido_reposicion_id: string;
        pedido_numero: string;
        pedido_estado: string;
        producto_id: string;
        cantidad: number;
        cantidad_asignada: number;
        cantidad_en_compra: number;
        estado_compras: EstadoComprasLinea;
      }>(
        `SELECT prd.id,
                prd.pedido_reposicion_id,
                pr.numero AS pedido_numero,
                pr.estado AS pedido_estado,
                ps.producto_id,
                prd.cantidad,
                prd.cantidad_asignada,
                prd.cantidad_en_compra,
                prd.estado_compras
         FROM public.pedido_reposicion_detalle prd
         JOIN public.pedido_reposicion pr ON pr.id = prd.pedido_reposicion_id
         JOIN public.producto_sucursal ps ON ps.id = prd.producto_sucursal_id
         WHERE pr.tenant_id = $1
           AND prd.id = ANY($2::uuid[])
         ORDER BY prd.id
         FOR UPDATE OF prd, pr`,
        [tenantId, todasLasLineasIds]
      );

      if (lineasRows.length !== todasLasLineasIds.length) {
        throw new BusinessError('Alguna de las líneas seleccionadas no existe.');
      }

      const pedidosAfectados = new Set<string>();
      for (const linea of lineasRows) {
        if (linea.pedido_estado === 'cancelado') {
          throw new ConflictError(`El pedido #${linea.pedido_numero} fue cancelado.`);
        }
        const mapaProd = asignacionesPorProducto.get(linea.producto_id);
        const asigQty = mapaProd?.get(linea.id) ?? 0;
        if (asigQty <= 0) {
          throw new BusinessError('La línea indicada no coincide con el producto a trasladar.');
        }
        const saldoPendienteCompras =
          Number(linea.cantidad) - Number(linea.cantidad_asignada) - Number(linea.cantidad_en_compra);
        if (asigQty > saldoPendienteCompras) {
          throw new ConflictError(
            `La cantidad asignada (${asigQty} u.) supera el saldo pendiente (${saldoPendienteCompras} u.) en el pedido #${linea.pedido_numero}.`
          );
        }

        const nuevaAsignada = Number(linea.cantidad_asignada) + asigQty;
        const nuevoEstadoCompras = calcularEstadoComprasLinea(
          Number(linea.cantidad),
          nuevaAsignada,
          Number(linea.cantidad_en_compra),
          'stock',
          linea.estado_compras
        );
        const cubiertoTotal = nuevaAsignada + Number(linea.cantidad_en_compra) >= Number(linea.cantidad);

        await client.query(
          `UPDATE public.pedido_reposicion_detalle
           SET cantidad_asignada    = $1,
               estado_compras       = $2,
               procesado_compras_at = CASE WHEN $3::boolean THEN COALESCE(procesado_compras_at, NOW()) ELSE procesado_compras_at END
           WHERE id = $4`,
          [nuevaAsignada, nuevoEstadoCompras, cubiertoTotal, linea.id]
        );
        pedidosAfectados.add(linea.pedido_reposicion_id);
      }

      for (const productoId of productoIds) {
        const stock = stockPorProducto.get(productoId)!;
        const totalProd = [...asignacionesPorProducto.get(productoId)!.values()].reduce(
          (a, b) => a + b,
          0
        );
        await client.query(
          `UPDATE public.producto_sucursal
           SET cantidad_disponible = cantidad_disponible - $1,
               cantidad_reservada  = cantidad_reservada + $1,
               updated_at          = NOW()
           WHERE id = $2`,
          [totalProd, stock.id]
        );
      }

      for (const pedidoId of pedidosAfectados) {
        await client.query(
          `UPDATE public.pedido_reposicion
           SET en_revision = TRUE,
               en_revision_at = COALESCE(en_revision_at, NOW()),
               en_revision_por = COALESCE(en_revision_por, $2)
           WHERE id = $1`,
          [pedidoId, alcance.usuarioId]
        );
        await recalcularCabeceraPedidoEnTx(client, pedidoId);
      }

      return {
        productos_procesados: productoIds.length,
        unidades_asignadas: totalUnidades,
        pedidos_actualizados: pedidosAfectados.size,
      };
    });
  }

  async comprarYAsignarLote(tenantId: string, alcance: SucursalAlcance, data: LoteCompraInput) {
    await this.exigirContextoCentral(tenantId, alcance);

    return withTransaction(async (client) => {
      const { rows: [proveedor] } = await client.query<{ id: string }>(
        'SELECT id FROM public.proveedor WHERE id = $1 AND tenant_id = $2',
        [data.proveedor_id, tenantId]
      );
      if (!proveedor) {
        throw new BusinessError('Seleccioná un proveedor válido para registrar la compra.');
      }

      const entradasActivas = data.productos.filter((p) => Number(p.cantidad_comprar) > 0);
      if (entradasActivas.length === 0) {
        throw new BusinessError('Ingresá al menos una unidad a comprar para confirmar.');
      }

      const productoIds = [...new Set(entradasActivas.map((e) => e.producto_id))];
      if (productoIds.length !== entradasActivas.length) {
        throw new BusinessError('No podés repetir el mismo producto dentro del mismo lote de compra.');
      }

      const { rows: productosCatalogo } = await client.query<{
        id: string;
        nombre: string;
        costo_reposicion_base_ars_resuelto: string | null;
      }>(
        `SELECT id, nombre, costo_reposicion_base_ars_resuelto
         FROM public.producto_catalogo
         WHERE tenant_id = $1 AND id = ANY($2::uuid[]) AND activo = TRUE AND deleted_at IS NULL`,
        [tenantId, productoIds]
      );
      if (productosCatalogo.length !== productoIds.length) {
        throw new BusinessError('Alguno de los productos seleccionados no está activo en el catálogo.');
      }
      const catalogoMap = new Map(productosCatalogo.map((p) => [p.id, p]));

      const asignacionesPorProducto = new Map<string, Map<string, number>>();
      let totalComprado = 0;
      let totalAsignado = 0;

      for (const entrada of entradasActivas) {
        if (!Number.isInteger(entrada.cantidad_comprar) || entrada.cantidad_comprar <= 0) {
          throw new BusinessError('La cantidad a comprar de cada producto debe ser un entero mayor a 0.');
        }
        const mapaLineas = new Map<string, number>();
        let sumaAsignadaProd = 0;
        for (const asig of entrada.asignaciones ?? []) {
          if (!Number.isInteger(asig.cantidad) || asig.cantidad < 0) {
            throw new BusinessError('Las cantidades asignadas deben ser enteros mayores o iguales a 0.');
          }
          if (asig.cantidad === 0) continue;
          mapaLineas.set(asig.linea_id, (mapaLineas.get(asig.linea_id) ?? 0) + asig.cantidad);
          sumaAsignadaProd += asig.cantidad;
        }
        if (sumaAsignadaProd > entrada.cantidad_comprar) {
          const prodInfo = catalogoMap.get(entrada.producto_id);
          throw new BusinessError(
            `${prodInfo?.nombre ?? 'Producto'}: el total asignado (${sumaAsignadaProd} u.) supera la cantidad a comprar (${entrada.cantidad_comprar} u.).`
          );
        }
        asignacionesPorProducto.set(entrada.producto_id, mapaLineas);
        totalComprado += entrada.cantidad_comprar;
        totalAsignado += sumaAsignadaProd;
      }

      const todasLasLineasIds = [...asignacionesPorProducto.values()]
        .flatMap((m) => [...m.keys()])
        .sort();

      const lineasMap = new Map<
        string,
        {
          id: string;
          pedido_reposicion_id: string;
          pedido_numero: string;
          pedido_estado: string;
          producto_id: string;
          cantidad: number;
          cantidad_asignada: number;
          cantidad_en_compra: number;
          estado_compras: EstadoComprasLinea;
        }
      >();

      if (todasLasLineasIds.length > 0) {
        const { rows: lineasRows } = await client.query<{
          id: string;
          pedido_reposicion_id: string;
          pedido_numero: string;
          pedido_estado: string;
          producto_id: string;
          cantidad: number;
          cantidad_asignada: number;
          cantidad_en_compra: number;
          estado_compras: EstadoComprasLinea;
        }>(
          `SELECT prd.id,
                  prd.pedido_reposicion_id,
                  pr.numero AS pedido_numero,
                  pr.estado AS pedido_estado,
                  ps.producto_id,
                  prd.cantidad,
                  prd.cantidad_asignada,
                  prd.cantidad_en_compra,
                  prd.estado_compras
           FROM public.pedido_reposicion_detalle prd
           JOIN public.pedido_reposicion pr ON pr.id = prd.pedido_reposicion_id
           JOIN public.producto_sucursal ps ON ps.id = prd.producto_sucursal_id
           WHERE pr.tenant_id = $1
             AND prd.id = ANY($2::uuid[])
           ORDER BY prd.id
           FOR UPDATE OF prd, pr`,
          [tenantId, todasLasLineasIds]
        );
        if (lineasRows.length !== todasLasLineasIds.length) {
          throw new BusinessError('Alguna de las líneas de pedido seleccionadas no existe.');
        }
        for (const l of lineasRows) {
          if (l.pedido_estado === 'cancelado') {
            throw new ConflictError(`El pedido #${l.pedido_numero} está cancelado.`);
          }
          const asigQty = asignacionesPorProducto.get(l.producto_id)?.get(l.id) ?? 0;
          if (asigQty <= 0) {
            throw new BusinessError('La línea indicada no corresponde al producto de la compra.');
          }
          const saldo =
            Number(l.cantidad) - Number(l.cantidad_asignada) - Number(l.cantidad_en_compra);
          if (asigQty > saldo) {
            throw new ConflictError(
              `La cantidad asignada (${asigQty} u.) supera el saldo pendiente (${saldo} u.) en el pedido #${l.pedido_numero}.`
            );
          }
          lineasMap.set(l.id, l);
        }
      }

      const { rows: [tipoCompra] } = await client.query<{ id: string }>(
        "SELECT id FROM public.tipo_operacion WHERE nombre = 'Compra' LIMIT 1"
      );
      if (!tipoCompra) {
        throw new BusinessError('No está configurado el tipo de operación Compra.');
      }

      let subtotalArs = 0;
      const itemsCompraPreparados = entradasActivas.map((entrada) => {
        const prod = catalogoMap.get(entrada.producto_id)!;
        const costoInput =
          entrada.costo_unit_ars !== undefined && entrada.costo_unit_ars !== null
            ? Number(entrada.costo_unit_ars)
            : prod.costo_reposicion_base_ars_resuelto !== null
              ? Number(prod.costo_reposicion_base_ars_resuelto)
              : 0;
        if (!Number.isFinite(costoInput) || costoInput < 0) {
          throw new BusinessError(`El costo unitario de ${prod.nombre} debe ser mayor o igual a 0.`);
        }
        const costoRedondeado = Math.round(costoInput * 100) / 100;
        subtotalArs = Math.round((subtotalArs + costoRedondeado * entrada.cantidad_comprar) * 100) / 100;
        return {
          producto_id: entrada.producto_id,
          cantidad: entrada.cantidad_comprar,
          costo_unit_ars: costoRedondeado,
        };
      });

      const { rows: [operacionCreada] } = await client.query<{ id: string; numero: string }>(
        `INSERT INTO public.operacion
           (tenant_id, usuario_sucursal_id, tipo_id, estado_financiero, usuario_id, es_presupuesto, movimientos_registrados)
         VALUES ($1, NULL, $2, 'PENDIENTE', $3, FALSE, FALSE)
         RETURNING id, numero`,
        [tenantId, tipoCompra.id, alcance.usuarioId]
      );

      const detalleIdPorProducto = new Map<string, string>();
      for (const item of itemsCompraPreparados) {
        const { rows: [det] } = await client.query<{ id: string }>(
          `INSERT INTO public.operacion_detalle
             (operacion_id, producto_sucursal_id, producto_id, cantidad, cantidad_impactada_stock, costo_unit_ars)
           VALUES ($1, NULL, $2, $3, 0, $4)
           RETURNING id`,
          [operacionCreada.id, item.producto_id, item.cantidad, item.costo_unit_ars]
        );
        detalleIdPorProducto.set(item.producto_id, det.id);

        if (item.costo_unit_ars > 0) {
          await client.query(
            `UPDATE public.producto
             SET moneda_costo_reposicion_base = 'ARS',
                 costo_reposicion_base = $3,
                 costo_reposicion_base_usd = NULL,
                 updated_at = NOW()
             WHERE id = $1 AND tenant_id = $2
               AND (moneda_costo_reposicion_base, costo_reposicion_base, costo_reposicion_base_usd)
                   IS DISTINCT FROM ('ARS'::text, $3::numeric, NULL::numeric)`,
            [item.producto_id, tenantId, item.costo_unit_ars]
          );
        }
      }

      await client.query(
        `INSERT INTO public.compra
           (operacion_id, proveedor_id, numero_remito, numero_factura, subtotal_ars, total_ars)
         VALUES ($1, $2, $3, $4, $5, $5)`,
        [
          operacionCreada.id,
          data.proveedor_id,
          data.numero_remito?.trim() || null,
          data.numero_factura?.trim() || null,
          subtotalArs,
        ]
      );

      const pedidosAfectados = new Set<string>();
      for (const [productoId, mapaLineas] of asignacionesPorProducto.entries()) {
        const operacionDetalleId = detalleIdPorProducto.get(productoId)!;
        for (const [lineaId, asigQty] of mapaLineas.entries()) {
          const linea = lineasMap.get(lineaId)!;
          const nuevoEnCompra = Number(linea.cantidad_en_compra) + asigQty;
          const nuevoEstadoCompras = calcularEstadoComprasLinea(
            Number(linea.cantidad),
            Number(linea.cantidad_asignada),
            nuevoEnCompra,
            'compra',
            linea.estado_compras
          );
          const cubiertoTotal =
            Number(linea.cantidad_asignada) + nuevoEnCompra >= Number(linea.cantidad);

          await client.query(
            `INSERT INTO public.pedido_reposicion_compra_asignacion
               (operacion_detalle_id, pedido_reposicion_detalle_id, cantidad_asignada, cantidad_ingresada)
             VALUES ($1, $2, $3, 0)`,
            [operacionDetalleId, lineaId, asigQty]
          );
          await client.query(
            `INSERT INTO public.pedido_reposicion_compra
               (pedido_reposicion_id, compra_operacion_id)
             VALUES ($1, $2)
             ON CONFLICT (pedido_reposicion_id, compra_operacion_id) DO NOTHING`,
            [linea.pedido_reposicion_id, operacionCreada.id]
          );
          await client.query(
            `UPDATE public.pedido_reposicion_detalle
             SET cantidad_en_compra   = $1,
                 estado_compras       = $2,
                 procesado_compras_at = CASE WHEN $3::boolean THEN COALESCE(procesado_compras_at, NOW()) ELSE procesado_compras_at END
             WHERE id = $4`,
            [nuevoEnCompra, nuevoEstadoCompras, cubiertoTotal, lineaId]
          );

          pedidosAfectados.add(linea.pedido_reposicion_id);
        }
      }

      for (const pedidoId of pedidosAfectados) {
        await client.query(
          `UPDATE public.pedido_reposicion
           SET en_revision = TRUE,
               en_revision_at = COALESCE(en_revision_at, NOW()),
               en_revision_por = COALESCE(en_revision_por, $2)
           WHERE id = $1`,
          [pedidoId, alcance.usuarioId]
        );
        await recalcularCabeceraPedidoEnTx(client, pedidoId);
      }

      return {
        compra_operacion_id: operacionCreada.id,
        compra_numero: operacionCreada.numero,
        productos_comprados: entradasActivas.length,
        unidades_compradas: totalComprado,
        unidades_asignadas: totalAsignado,
        excedente_stock: totalComprado - totalAsignado,
        pedidos_actualizados: pedidosAfectados.size,
      };
    });
  }

  async liberarReservas(
    tenantId: string,
    id: string,
    items: CantidadPorLineaInput[],
    alcance: SucursalAlcance
  ) {
    const centralId = await this.exigirContextoCentral(tenantId, alcance);

    await withTransaction(async (client) => {
      const mapa = this.normalizarCantidadesPorLinea(items, 'Seleccioná al menos una unidad a liberar.');

      const { rows: [pedido] } = await client.query<{ id: string; estado: string }>(
        `SELECT id, estado FROM public.pedido_reposicion
         WHERE tenant_id = $1 AND id = $2
         FOR UPDATE`,
        [tenantId, id]
      );
      if (!pedido) throw recursoNoDisponible();
      if (pedido.estado === 'cancelado') {
        throw new ConflictError('El pedido está cancelado.');
      }

      const { rows: lineas } = await client.query<{
        id: string;
        cantidad: number;
        cantidad_asignada: number;
        cantidad_en_compra: number;
        cantidad_enviada: number;
        estado_compras: EstadoComprasLinea;
        producto_id: string;
        producto_nombre: string;
      }>(
        `SELECT prd.id,
                prd.cantidad,
                prd.cantidad_asignada,
                prd.cantidad_en_compra,
                prd.cantidad_enviada,
                prd.estado_compras,
                p.id AS producto_id,
                p.nombre AS producto_nombre
         FROM public.pedido_reposicion_detalle prd
         JOIN public.producto_sucursal ps ON ps.id = prd.producto_sucursal_id
         JOIN public.producto p ON p.id = ps.producto_id
         WHERE prd.pedido_reposicion_id = $1
           AND prd.id = ANY($2::uuid[])
         ORDER BY prd.id
         FOR UPDATE OF prd`,
        [id, [...mapa.keys()]]
      );

      if (lineas.length !== mapa.size) {
        throw new BusinessError('Alguna de las líneas indicadas no pertenece a este pedido.');
      }

      for (const linea of lineas) {
        const liberar = mapa.get(linea.id)!;
        const reservadoPreEnvio = Number(linea.cantidad_asignada) - Number(linea.cantidad_enviada);
        if (liberar > reservadoPreEnvio) {
          throw new ConflictError(
            `Solo podés liberar hasta ${reservadoPreEnvio} u. no enviadas de ${linea.producto_nombre}.`
          );
        }
      }

      const productoIds = [...new Set(lineas.map((l) => l.producto_id))].sort();
      const { rows: stocksCentral } = await client.query<{
        id: string;
        producto_id: string;
        cantidad_reservada: number;
      }>(
        `SELECT id, producto_id, cantidad_reservada
         FROM public.producto_sucursal
         WHERE sucursal_id = $1 AND producto_id = ANY($2::uuid[]) AND deleted_at IS NULL
         ORDER BY id
         FOR UPDATE`,
        [centralId, productoIds]
      );
      const stockPorProducto = new Map(stocksCentral.map((s) => [s.producto_id, s]));

      for (const linea of lineas) {
        const liberar = mapa.get(linea.id)!;
        const stockCentral = stockPorProducto.get(linea.producto_id);
        if (!stockCentral || Number(stockCentral.cantidad_reservada) < liberar) {
          throw new ConflictError(
            `El stock reservado en Depósito Central para ${linea.producto_nombre} es menor a las unidades a liberar.`
          );
        }

        const nuevaAsignada = Number(linea.cantidad_asignada) - liberar;
        const nuevoEstadoCompras = calcularEstadoComprasLinea(
          Number(linea.cantidad),
          nuevaAsignada,
          Number(linea.cantidad_en_compra),
          'liberacion',
          linea.estado_compras
        );
        const sigueCubierto =
          nuevaAsignada + Number(linea.cantidad_en_compra) >= Number(linea.cantidad);

        await client.query(
          `UPDATE public.producto_sucursal
           SET cantidad_reservada  = cantidad_reservada - $1,
               cantidad_disponible = cantidad_disponible + $1,
               updated_at = NOW()
           WHERE id = $2`,
          [liberar, stockCentral.id]
        );
        stockCentral.cantidad_reservada = Number(stockCentral.cantidad_reservada) - liberar;

        await client.query(
          `UPDATE public.pedido_reposicion_detalle
           SET cantidad_asignada    = $1,
               estado_compras       = $2,
               procesado_compras_at = CASE WHEN $3::boolean THEN procesado_compras_at ELSE NULL END
           WHERE id = $4`,
          [nuevaAsignada, nuevoEstadoCompras, sigueCubierto, linea.id]
        );
      }

      await recalcularCabeceraPedidoEnTx(client, id);
    });

    return this.findById(tenantId, id, alcance, { modo: 'central' });
  }

  async enviarRemito(
    tenantId: string,
    id: string,
    items: CantidadPorLineaInput[],
    alcance: SucursalAlcance
  ) {
    const centralId = await this.exigirContextoCentral(tenantId, alcance);

    await withTransaction(async (client) => {
      const mapa = this.normalizarCantidadesPorLinea(
        items,
        'Indicá al menos una unidad para armar el remito de envío.'
      );

      const { rows: [pedido] } = await client.query<{
        id: string;
        sucursal_id: string;
        estado: string;
      }>(
        `SELECT id, sucursal_id, estado
         FROM public.pedido_reposicion
         WHERE tenant_id = $1 AND id = $2
         FOR UPDATE`,
        [tenantId, id]
      );
      if (!pedido) throw recursoNoDisponible();
      if (pedido.estado === 'cancelado') {
        throw new ConflictError('No se puede enviar un pedido cancelado.');
      }
      if (pedido.sucursal_id === centralId) {
        throw new BusinessError('La sucursal destino del envío debe ser un Punto de Venta.');
      }

      const { rows: [usCentral] } = await client.query<{ id: string }>(
        `SELECT id FROM public.usuario_sucursal
         WHERE usuario_id = $1 AND sucursal_id = $2 AND activo = TRUE
         LIMIT 1`,
        [alcance.usuarioId, centralId]
      );
      if (!usCentral) {
        throw new CatalogoError('No tenés asignación activa en Casa Central.', 'SIN_PERMISO', 403);
      }

      const { rows: lineas } = await client.query<{
        id: string;
        cantidad: number;
        cantidad_asignada: number;
        cantidad_enviada: number;
        producto_id: string;
        producto_nombre: string;
      }>(
        `SELECT prd.id,
                prd.cantidad,
                prd.cantidad_asignada,
                prd.cantidad_enviada,
                p.id AS producto_id,
                p.nombre AS producto_nombre
         FROM public.pedido_reposicion_detalle prd
         JOIN public.producto_sucursal ps ON ps.id = prd.producto_sucursal_id
         JOIN public.producto p ON p.id = ps.producto_id
         WHERE prd.pedido_reposicion_id = $1
           AND prd.id = ANY($2::uuid[])
         ORDER BY prd.id
         FOR UPDATE OF prd`,
        [id, [...mapa.keys()]]
      );
      if (lineas.length !== mapa.size) {
        throw new BusinessError('Alguna de las líneas seleccionadas no pertenece al pedido.');
      }

      for (const linea of lineas) {
        const enviar = mapa.get(linea.id)!;
        const sinEnviar = Number(linea.cantidad_asignada) - Number(linea.cantidad_enviada);
        if (enviar > sinEnviar) {
          throw new ConflictError(
            `La cantidad a enviar de ${linea.producto_nombre} (${enviar} u.) supera las ${sinEnviar} u. reservadas sin enviar.`
          );
        }
      }

      const productoIds = [...new Set(lineas.map((l) => l.producto_id))].sort();
      const { rows: stocksCentral } = await client.query<{
        id: string;
        producto_id: string;
        cantidad_reservada: number;
      }>(
        `SELECT id, producto_id, cantidad_reservada
         FROM public.producto_sucursal
         WHERE sucursal_id = $1 AND producto_id = ANY($2::uuid[]) AND deleted_at IS NULL
         ORDER BY id
         FOR UPDATE`,
        [centralId, productoIds]
      );
      const stockCentralPorProd = new Map(stocksCentral.map((s) => [s.producto_id, s]));

      for (const linea of lineas) {
        const enviar = mapa.get(linea.id)!;
        const stockCentral = stockCentralPorProd.get(linea.producto_id);
        if (!stockCentral || Number(stockCentral.cantidad_reservada) < enviar) {
          throw new ConflictError(
            `Stock reservado insuficiente en Depósito Central para ${linea.producto_nombre}.`
          );
        }
      }

      const { rows: [tipoTraslado] } = await client.query<{ id: string }>(
        "SELECT id FROM public.tipo_operacion WHERE nombre = 'Traslado' LIMIT 1"
      );
      if (!tipoTraslado) {
        throw new BusinessError('No está configurado el tipo de operación Traslado.');
      }

      const { rows: [opTraslado] } = await client.query<{ id: string }>(
        `INSERT INTO public.operacion
           (tenant_id, usuario_sucursal_id, tipo_id, es_presupuesto, movimientos_registrados)
         VALUES ($1, $2, $3, FALSE, FALSE)
         RETURNING id`,
        [tenantId, usCentral.id, tipoTraslado.id]
      );

      await client.query(
        `INSERT INTO public.traslado
           (operacion_id, sucursal_destino_id, pedido_reposicion_id, etapa)
         VALUES ($1, $2, $3, 'EN_TRANSITO')`,
        [opTraslado.id, pedido.sucursal_id, id]
      );

      const { rows: [serieRem] } = await client.query<{ numero: string }>(
        "SELECT public.siguiente_numero_operacion($1, 'REM')::text AS numero",
        [tenantId]
      );
      const numeroRemito = `REM-${serieRem.numero.padStart(6, '0')}`;

      const { rows: [remitoCreado] } = await client.query<{ id: string }>(
        `INSERT INTO public.pedido_reposicion_remito
           (tenant_id, pedido_reposicion_id, traslado_operacion_id, numero_remito, enviado_por)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id`,
        [tenantId, id, opTraslado.id, numeroRemito, alcance.usuarioId]
      );

      const lineasDoc: Array<{ nombre: string; cantidad: number }> = [];

      for (const linea of lineas) {
        const enviar = mapa.get(linea.id)!;
        const stockCentral = stockCentralPorProd.get(linea.producto_id)!;

        await client.query(
          `UPDATE public.producto_sucursal
           SET cantidad_reservada = cantidad_reservada - $1,
               updated_at = NOW()
           WHERE id = $2`,
          [enviar, stockCentral.id]
        );

        await client.query(
          `UPDATE public.pedido_reposicion_detalle
           SET cantidad_enviada = cantidad_enviada + $1
           WHERE id = $2`,
          [enviar, linea.id]
        );

        const { rows: [od] } = await client.query<{ id: string }>(
          `INSERT INTO public.operacion_detalle
             (operacion_id, producto_sucursal_id, cantidad, cantidad_impactada_stock)
           VALUES ($1, $2, $3, 0)
           RETURNING id`,
          [opTraslado.id, stockCentral.id, enviar]
        );

        await client.query(
          `INSERT INTO public.pedido_reposicion_remito_detalle
             (remito_id, pedido_reposicion_detalle_id, operacion_detalle_id, cantidad_enviada, cantidad_recibida)
           VALUES ($1, $2, $3, $4, 0)`,
          [remitoCreado.id, linea.id, od.id, enviar]
        );

        lineasDoc.push({ nombre: linea.producto_nombre, cantidad: -enviar });
      }

      await client.query(
        `INSERT INTO public.operacion_documento
           (operacion_id, usuario_id, sucursal_id, numero, clase, lineas)
         VALUES ($1, $2, $3, $4, 'DESPACHO', $5)`,
        [opTraslado.id, alcance.usuarioId, centralId, numeroRemito, JSON.stringify(lineasDoc)]
      );

      await client.query(
        'UPDATE public.operacion SET movimientos_registrados = TRUE, updated_at = NOW() WHERE id = $1',
        [opTraslado.id]
      );

      await recalcularCabeceraPedidoEnTx(client, id);
    });

    return this.findById(tenantId, id, alcance, { modo: 'central' });
  }

  async confirmarRecepcion(
    tenantId: string,
    id: string,
    items: CantidadPorLineaInput[],
    alcance: SucursalAlcance,
    opciones?: OpcionesContextoReposicion
  ) {
    await withTransaction(async (client) => {
      const mapa = this.normalizarCantidadesPorLinea(
        items,
        'Confirmá al menos una unidad recibida.'
      );

      const { rows: [pedido] } = await client.query<{
        id: string;
        sucursal_id: string;
        estado: string;
      }>(
        `SELECT id, sucursal_id, estado
         FROM public.pedido_reposicion
         WHERE tenant_id = $1 AND id = $2
         FOR UPDATE`,
        [tenantId, id]
      );
      if (!pedido) throw recursoNoDisponible();
      exigirSucursal(alcance, pedido.sucursal_id, true);

      if (pedido.estado === 'cancelado') {
        throw new ConflictError('No se puede recibir un pedido cancelado.');
      }

      const { rows: lineas } = await client.query<{
        id: string;
        producto_sucursal_id: string;
        cantidad: number;
        cantidad_enviada: number;
        cantidad_recibida: number;
        producto_nombre: string;
      }>(
        `SELECT prd.id,
                prd.producto_sucursal_id,
                prd.cantidad,
                prd.cantidad_enviada,
                prd.cantidad_recibida,
                p.nombre AS producto_nombre
         FROM public.pedido_reposicion_detalle prd
         JOIN public.producto_sucursal ps ON ps.id = prd.producto_sucursal_id
         JOIN public.producto p ON p.id = ps.producto_id
         WHERE prd.pedido_reposicion_id = $1
           AND prd.id = ANY($2::uuid[])
         ORDER BY prd.id
         FOR UPDATE OF prd`,
        [id, [...mapa.keys()]]
      );
      if (lineas.length !== mapa.size) {
        throw new BusinessError('Alguna de las líneas seleccionadas no pertenece al pedido.');
      }

      for (const linea of lineas) {
        const recibir = mapa.get(linea.id)!;
        const enTransito = Number(linea.cantidad_enviada) - Number(linea.cantidad_recibida);
        if (recibir > enTransito) {
          throw new ConflictError(
            `La cantidad recibida de ${linea.producto_nombre} (${recibir} u.) supera las ${enTransito} u. en tránsito.`
          );
        }
      }

      const stockIdsPdv = [...new Set(lineas.map((l) => l.producto_sucursal_id))].sort();
      const { rows: stocksPdv } = await client.query<{ id: string }>(
        `SELECT id FROM public.producto_sucursal
         WHERE id = ANY($1::uuid[]) AND sucursal_id = $2 AND deleted_at IS NULL
         ORDER BY id
         FOR UPDATE`,
        [stockIdsPdv, pedido.sucursal_id]
      );
      if (stocksPdv.length !== stockIdsPdv.length) {
        throw new ConflictError('Alguno de los productos dejó de estar habilitado en la sucursal.');
      }

      const docsPorTraslado = new Map<string, Array<{ nombre: string; cantidad: number }>>();

      for (const linea of lineas) {
        const recibir = mapa.get(linea.id)!;

        await client.query(
          `UPDATE public.producto_sucursal
           SET cantidad_disponible = cantidad_disponible + $1,
               updated_at = NOW()
           WHERE id = $2`,
          [recibir, linea.producto_sucursal_id]
        );

        await client.query(
          `UPDATE public.pedido_reposicion_detalle
           SET cantidad_recibida = cantidad_recibida + $1
           WHERE id = $2`,
          [recibir, linea.id]
        );

        const { rows: remitoDetalles } = await client.query<{
          id: string;
          operacion_detalle_id: string;
          traslado_operacion_id: string;
          cantidad_enviada: number;
          cantidad_recibida: number;
        }>(
          `SELECT rd.id,
                  rd.operacion_detalle_id,
                  r.traslado_operacion_id,
                  rd.cantidad_enviada,
                  rd.cantidad_recibida
           FROM public.pedido_reposicion_remito_detalle rd
           JOIN public.pedido_reposicion_remito r ON r.id = rd.remito_id
           WHERE rd.pedido_reposicion_detalle_id = $1
             AND rd.cantidad_recibida < rd.cantidad_enviada
           ORDER BY r.fecha ASC, r.id ASC
           FOR UPDATE OF rd`,
          [linea.id]
        );

        let restante = recibir;
        for (const rd of remitoDetalles) {
          if (restante <= 0) break;
          const pendienteRemito = Number(rd.cantidad_enviada) - Number(rd.cantidad_recibida);
          const delta = Math.min(restante, pendienteRemito);
          if (delta <= 0) continue;

          await client.query(
            `UPDATE public.pedido_reposicion_remito_detalle
             SET cantidad_recibida = cantidad_recibida + $1
             WHERE id = $2`,
            [delta, rd.id]
          );
          await client.query(
            `UPDATE public.operacion_detalle
             SET cantidad_impactada_stock = cantidad_impactada_stock + $1,
                 ultima_modificacion_stock_at = NOW()
             WHERE id = $2`,
            [delta, rd.operacion_detalle_id]
          );

          const acumDoc = docsPorTraslado.get(rd.traslado_operacion_id) ?? [];
          acumDoc.push({ nombre: linea.producto_nombre, cantidad: delta });
          docsPorTraslado.set(rd.traslado_operacion_id, acumDoc);
          restante -= delta;
        }
      }

      for (const [trasladoOpId, lineasDoc] of docsPorTraslado.entries()) {
        const { rows: [serieRem] } = await client.query<{ numero: string }>(
          "SELECT public.siguiente_numero_operacion($1, 'REM')::text AS numero",
          [tenantId]
        );
        const numeroIngreso = `REM-${serieRem.numero.padStart(6, '0')}`;

        await client.query(
          `INSERT INTO public.operacion_documento
             (operacion_id, usuario_id, sucursal_id, numero, clase, lineas)
           VALUES ($1, $2, $3, $4, 'INGRESO_TRASLADO', $5)`,
          [
            trasladoOpId,
            alcance.usuarioId,
            pedido.sucursal_id,
            numeroIngreso,
            JSON.stringify(lineasDoc),
          ]
        );

        const { rows: [estadoRemito] } = await client.query<{ completo: boolean }>(
          `SELECT NOT EXISTS (
             SELECT 1 FROM public.operacion_detalle
             WHERE operacion_id = $1 AND cantidad_impactada_stock < cantidad
           ) AS completo`,
          [trasladoOpId]
        );
        if (estadoRemito?.completo) {
          await client.query(
            "UPDATE public.traslado SET etapa = 'RECIBIDO' WHERE operacion_id = $1 AND etapa = 'EN_TRANSITO'",
            [trasladoOpId]
          );
        }
      }

      await recalcularCabeceraPedidoEnTx(client, id);
    });

    const modoRespuesta: OpcionesContextoReposicion = opciones ?? {
      modo: 'pdv',
    };
    return this.findById(tenantId, id, alcance, modoRespuesta);
  }

  private async exigirContextoCentral(tenantId: string, alcance: SucursalAlcance): Promise<string> {
    const centralId =
      alcance.centralSucursalId !== undefined
        ? alcance.centralSucursalId
        : await this.obtenerCentralIdTenant(tenantId);

    const tieneAcceso =
      alcance.tieneAccesoCentral !== undefined
        ? alcance.tieneAccesoCentral
        : Boolean(centralId && alcance.sucursalesActivasIds.includes(centralId));

    if (!centralId || !tieneAcceso) {
      throw new CatalogoError(
        'Esta acción es exclusiva de Sucursal Central (Compras).',
        'SIN_PERMISO',
        403
      );
    }
    return centralId;
  }

  private normalizarCantidadesPorLinea(
    items: CantidadPorLineaInput[],
    mensajeVacio: string
  ): Map<string, number> {
    const mapa = new Map<string, number>();
    for (const item of items) {
      if (!item.linea_id) {
        throw new BusinessError('Cada renglón requiere "linea_id".');
      }
      if (!Number.isInteger(item.cantidad) || item.cantidad < 0) {
        throw new BusinessError('Las cantidades por línea deben ser enteros mayores o iguales a 0.');
      }
      if (item.cantidad === 0) continue;
      if (mapa.has(item.linea_id)) {
        throw new BusinessError('No podés repetir la misma línea en una misma operación.');
      }
      mapa.set(item.linea_id, item.cantidad);
    }
    if (mapa.size === 0) {
      throw new BusinessError(mensajeVacio);
    }
    return mapa;
  }
}
