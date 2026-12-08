import { createHash } from 'node:crypto';
import { PoolClient } from 'pg';
import { pool } from '../config/db';
import { getLimitSentinel, sliceWithHasMore } from '../utils/pagination';
import { withTransaction } from '../utils/db-transaction';
import { BusinessError, ConflictError, CatalogoError } from '../utils/errors';
import { ProductoRepository } from './producto.repository';
import { DescuentoEngineService } from '../services/descuento-engine.service';
import { CotizacionRepository } from './cotizacion.repository';
import { buildMultiOrderByClause, parseSortParam } from '../utils/sorting';
import { ModoReparto, CuentaRepartoResuelta, ResultadoReparto, resolverReparto } from '../utils/reparto-cuentas';
import { calcularPrecioMinimo } from '../utils/cascada-descuentos';
import { costoArsVigente } from '../utils/moneda';
import { SucursalAlcance, exigirSucursal } from '../services/sucursal-alcance.service';
import { calcularEstadoComprasLinea, recalcularCabeceraPedidoEnTx } from '../utils/reposicion-estados';

export interface OperacionFiltros {
  tipo?: string;
  sucursal?: string;
  usuario?: string;
  estado?: 'activas' | 'canceladas' | 'todas' | 'presupuestos';
  numero?: string;
  estadoFinanciero?: EstadoFinanciero;
  estadoStock?: EstadoStock;
}

const SORTABLE_COLUMNS: Record<string, string> = {
  tipo: 'to2.nombre',
  sucursal: 's.nombre',
  usuario: 'u.nombre',
  monto: 'COALESCE(v.total_ars, c.total_ars, m.monto_ars, 0)',
  fecha: 'o.fecha',
};

export interface OperacionItemInput {
  producto_sucursal_id?: string;
  producto_id?: string;
  cantidad: number;
  cantidad_impactada_stock?: number;
  precio_unit_ars?: number | null;
  precio_unit_usd?: number | null;
  costo_unit_ars?: number | null;
  costo_unit_usd?: number | null;
  alicuota_iva?: number | null;
  iva_ars?: number | null;
  iva_usd?: number | null;
}

export interface OperacionCuentaInput {
  cuenta_financiera_id: string;
  porcentaje_venta?: number | null;
  porcentaje_extra?: number | null;
  monto_ars?: number | null;
  monto_usd?: number | null;
}

export interface RecepcionInicialCompra {
  sucursal_id: string;
  pedido_reposicion_id?: string;
  items: Array<{ indice_item: number; cantidad: number }>;
}

export interface OperacionCrearData {
  tipo: 'Compra' | 'Venta' | 'Traslado' | 'Movimiento' | 'Ajuste';
  es_presupuesto?: boolean;
  revision?: number;
  operacion_relacionada_id?: string;
  sucursal_id?: string;
  cotizacion_version_catalogo?: string;
  fecha?: string;
  /** Solo aplica a compras y ventas. Si se omite, se infiere de las cuentas recibidas. */
  registrar_finanzas_ahora?: boolean;
  /** Solo aplica a compras y ventas. Por compatibilidad, se impacta al crear si se omite. */
  impactar_stock_ahora?: boolean;
  /** Cómo se reparte el total entre las cuentas. Default: 'monto'. */
  modo_reparto?: ModoReparto;
  items?: OperacionItemInput[];
  cuentas?: OperacionCuentaInput[];
  recepciones?: RecepcionInicialCompra[];
  compra?: {
    proveedor_id: string;
    numero_remito?: string | null;
    numero_factura?: string | null;
    subtotal_ars?: number | null;
    subtotal_usd?: number | null;
    otros_impuestos_ars?: number | null;
    otros_impuestos_usd?: number | null;
    total_ars?: number | null;
    total_usd?: number | null;
  };
  venta?: {
    cliente_id?: string | null;
    numero_comprobante?: string | null;
    subtotal_ars?: number | null;
    subtotal_usd?: number | null;
    descuento_ars?: number | null;
    descuento_usd?: number | null;
    total_ars?: number | null;
    total_usd?: number | null;
  };
  traslado?: {
    sucursal_destino_id: string;
    pedido_reposicion_id?: string;
    costo_flete_ars?: number | null;
  };
  movimiento?: {
    tipo: 'ingreso' | 'egreso';
    descripcion?: string | null;
    monto_ars: number;
    monto_usd?: number | null;
  };
}

export interface RegistrarPagoData {
  cuentas: Array<OperacionCuentaInput & {
    fecha_efectiva?: string;
    observacion?: string | null;
  }>;
  fecha_efectiva?: string;
  observacion?: string | null;
}

export interface RegistrarImpactoStockData {
  solicitud_id?: string;
  sucursal_id?: string;
  pedido_reposicion_id?: string;
  items: Array<{
    operacion_detalle_id: string;
    cantidad: number;
  }>;
}

export type EstadoFinanciero = 'PENDIENTE' | 'PARCIAL' | 'SALDADA' | 'SOBREPAGADA';
export type EstadoStock = 'PENDIENTE' | 'PARCIAL' | 'COMPLETO';

const TOLERANCIA_FINANCIERA = 0.01;

function redondearMonto(valor: number): number {
  return Math.round(valor * 100) / 100;
}

export function calcularEstadoFinanciero(total: number, acumulado: number): EstadoFinanciero {
  if (acumulado <= TOLERANCIA_FINANCIERA) return 'PENDIENTE';
  if (acumulado < total - TOLERANCIA_FINANCIERA) return 'PARCIAL';
  if (acumulado <= total + TOLERANCIA_FINANCIERA) return 'SALDADA';
  return 'SOBREPAGADA';
}

export function calcularEstadoStock(
  items: Array<{ cantidad: unknown; cantidad_impactada_stock: unknown }>
): EstadoStock | null {
  if (items.length === 0) return null;
  if (items.every((item) => Number(item.cantidad_impactada_stock) === 0)) return 'PENDIENTE';
  if (items.every((item) => Number(item.cantidad_impactada_stock) === Number(item.cantidad))) return 'COMPLETO';
  return 'PARCIAL';
}

const ESTADO_STOCK_EXPR = `
  CASE
    WHEN o.es_presupuesto THEN NULL
    WHEN to2.nombre = 'Traslado' THEN CASE t.etapa
      WHEN 'RECIBIDO' THEN 'COMPLETO' WHEN 'EN_TRANSITO' THEN 'PARCIAL' ELSE 'PENDIENTE' END
    WHEN to2.nombre NOT IN ('Compra', 'Venta') THEN NULL
    WHEN NOT EXISTS (
      SELECT 1
      FROM public.operacion_detalle od_stock
      WHERE od_stock.operacion_id = o.id
        AND od_stock.cantidad_impactada_stock > 0
    ) THEN 'PENDIENTE'
    WHEN NOT EXISTS (
      SELECT 1
      FROM public.operacion_detalle od_stock
      WHERE od_stock.operacion_id = o.id
        AND od_stock.cantidad_impactada_stock < od_stock.cantidad
    ) THEN 'COMPLETO'
    ELSE 'PARCIAL'
  END`;

const ESTADO_STOCK_SQL = `${ESTADO_STOCK_EXPR} AS estado_stock`;

export class OperacionRepository {
  async findAll(
    tenantId: string,
    sucursalId?: string,
    tipoId?: string,
    estado: OperacionFiltros['estado'] = 'activas',
    sucursalIds?: string[]
  ) {
    const params: unknown[] = [tenantId];
    let sucursalClause = '';
    if (sucursalId) {
      params.push(sucursalId);
      sucursalClause = `AND (us.sucursal_id = $${params.length} OR t.sucursal_destino_id = $${params.length})`;
    }
    let alcanceClause = '';
    if (sucursalIds) {
      params.push(sucursalIds);
      alcanceClause = `AND (to2.nombre = 'Compra' OR us.sucursal_id = ANY($${params.length}::uuid[]) OR t.sucursal_destino_id = ANY($${params.length}::uuid[]))`;
    }
    let tipoClause = '';
    if (tipoId) {
      params.push(tipoId);
      tipoClause = `AND o.tipo_id = $${params.length}`;
    }
    const estadoClause = this.buildEstadoClause(estado);
    const query = `
      SELECT o.*,
             to2.nombre     AS tipo_nombre,
             u.nombre       AS usuario_nombre,
             s.nombre       AS sucursal_nombre,
             us.sucursal_id AS sucursal_id,
             COALESCE(v.total_ars, c.total_ars, m.monto_ars, 0) AS monto,
             t.etapa AS traslado_etapa,
             ${ESTADO_STOCK_SQL}
      FROM public.operacion o
      JOIN public.tipo_operacion   to2 ON to2.id = o.tipo_id
      LEFT JOIN public.usuario_sucursal us  ON us.id  = o.usuario_sucursal_id
      JOIN public.usuario u ON u.id = COALESCE(o.usuario_id, us.usuario_id)
      LEFT JOIN public.sucursal s ON s.id = us.sucursal_id
      LEFT JOIN public.venta      v ON v.operacion_id = o.id
      LEFT JOIN public.compra     c ON c.operacion_id = o.id
      LEFT JOIN public.movimiento m ON m.operacion_id = o.id
      LEFT JOIN public.traslado t ON t.operacion_id = o.id
      WHERE o.tenant_id = $1 ${estadoClause} ${sucursalClause} ${alcanceClause} ${tipoClause}
      ORDER BY o.fecha DESC
    `;
    const { rows } = await pool.query(query, params);
    return rows;
  }

  async findPaginated(
    tenantId: string,
    limit: number,
    offset: number,
    sucursalId?: string,
    tipoId?: string,
    estado: OperacionFiltros['estado'] = 'activas',
    sucursalIds?: string[]
  ) {
    const sentinel = getLimitSentinel(limit);
    const params: unknown[] = [tenantId, sentinel, offset];
    let sucursalClause = '';
    if (sucursalId) {
      params.push(sucursalId);
      sucursalClause = `AND (us.sucursal_id = $${params.length} OR t.sucursal_destino_id = $${params.length})`;
    }
    let alcanceClause = '';
    if (sucursalIds) {
      params.push(sucursalIds);
      alcanceClause = `AND (to2.nombre = 'Compra' OR us.sucursal_id = ANY($${params.length}::uuid[]) OR t.sucursal_destino_id = ANY($${params.length}::uuid[]))`;
    }
    let tipoClause = '';
    if (tipoId) {
      params.push(tipoId);
      tipoClause = `AND o.tipo_id = $${params.length}`;
    }
    const estadoClause = this.buildEstadoClause(estado);
    const { rows } = await pool.query(
      `SELECT o.*,
              to2.nombre     AS tipo_nombre,
              u.nombre       AS usuario_nombre,
              s.nombre       AS sucursal_nombre,
              us.sucursal_id AS sucursal_id,
              COALESCE(v.total_ars, c.total_ars, m.monto_ars, 0) AS monto,
              t.etapa AS traslado_etapa,
             ${ESTADO_STOCK_SQL}
       FROM public.operacion o
       JOIN public.tipo_operacion   to2 ON to2.id = o.tipo_id
       LEFT JOIN public.usuario_sucursal us  ON us.id  = o.usuario_sucursal_id
       JOIN public.usuario u ON u.id = COALESCE(o.usuario_id, us.usuario_id)
       LEFT JOIN public.sucursal s ON s.id = us.sucursal_id
       LEFT JOIN public.venta      v ON v.operacion_id = o.id
       LEFT JOIN public.compra     c ON c.operacion_id = o.id
       LEFT JOIN public.movimiento m ON m.operacion_id = o.id
       LEFT JOIN public.traslado t ON t.operacion_id = o.id
       WHERE o.tenant_id = $1 ${estadoClause} ${sucursalClause} ${alcanceClause} ${tipoClause}
       ORDER BY o.fecha DESC
       LIMIT $2 OFFSET $3`,
      params
    );
    return sliceWithHasMore(rows, limit);
  }

  async findPaginatedWithTotal(
    tenantId: string,
    limit: number,
    offset: number,
    sucursalId?: string,
    tipoId?: string,
    filtros?: OperacionFiltros,
    sortBy?: string,
    sortDir?: string,
    estado: OperacionFiltros['estado'] = 'activas',
    sucursalIds?: string[]
  ) {
    const params: unknown[] = [tenantId];
    let sucursalClause = '';
    if (sucursalId) {
      params.push(sucursalId);
      sucursalClause = `AND (us.sucursal_id = $${params.length} OR t.sucursal_destino_id = $${params.length})`;
    }
    let alcanceClause = '';
    if (sucursalIds) {
      params.push(sucursalIds);
      alcanceClause = `AND (to2.nombre = 'Compra' OR us.sucursal_id = ANY($${params.length}::uuid[]) OR t.sucursal_destino_id = ANY($${params.length}::uuid[]))`;
    }
    let tipoClause = '';
    if (tipoId) {
      params.push(tipoId);
      tipoClause = `AND o.tipo_id = $${params.length}`;
    }
    const estadoClause = this.buildEstadoClause(estado);

    const filterClauses: string[] = [];
    if (filtros?.numero) {
      params.push(filtros.numero);
      filterClauses.push(`strpos(lower(o.numero), lower($${params.length})) > 0`);
    }
    if (filtros?.tipo) {
      params.push(filtros.tipo);
      filterClauses.push(`to2.nombre = $${params.length}`);
    }
    if (filtros?.sucursal) {
      params.push(filtros.sucursal);
      filterClauses.push(`s.nombre = $${params.length}`);
    }
    if (filtros?.usuario) {
      params.push(`%${filtros.usuario}%`);
      filterClauses.push(`u.nombre ILIKE $${params.length}`);
    }
    if (filtros?.estadoFinanciero) {
      params.push(filtros.estadoFinanciero);
      filterClauses.push(`o.estado_financiero = $${params.length}`);
    }
    if (filtros?.estadoStock) {
      params.push(filtros.estadoStock);
      filterClauses.push(`(${ESTADO_STOCK_EXPR}) = $${params.length}`);
    }
    const filtersSql = filterClauses.length ? `AND ${filterClauses.join(' AND ')}` : '';

    const orderBy = buildMultiOrderByClause(parseSortParam(sortBy, sortDir), SORTABLE_COLUMNS, 'o.fecha DESC');

    const countQuery = `
      SELECT COUNT(*) FROM public.operacion o
      JOIN public.tipo_operacion   to2 ON to2.id = o.tipo_id
      LEFT JOIN public.usuario_sucursal us  ON us.id  = o.usuario_sucursal_id
      JOIN public.usuario u ON u.id = COALESCE(o.usuario_id, us.usuario_id)
      LEFT JOIN public.sucursal s ON s.id = us.sucursal_id
      LEFT JOIN public.venta      v ON v.operacion_id = o.id
      LEFT JOIN public.compra     c ON c.operacion_id = o.id
      LEFT JOIN public.movimiento m ON m.operacion_id = o.id
      LEFT JOIN public.traslado t ON t.operacion_id = o.id
      WHERE o.tenant_id = $1 ${estadoClause} ${sucursalClause} ${alcanceClause} ${tipoClause} ${filtersSql}
    `;
    const dataParams = [...params, limit, offset];
    const dataQuery = `
      SELECT o.*,
             to2.nombre     AS tipo_nombre,
             u.nombre       AS usuario_nombre,
             s.nombre       AS sucursal_nombre,
             us.sucursal_id AS sucursal_id,
             COALESCE(v.total_ars, c.total_ars, m.monto_ars, 0) AS monto,
             t.etapa AS traslado_etapa,
             ${ESTADO_STOCK_SQL}
      FROM public.operacion o
      JOIN public.tipo_operacion   to2 ON to2.id = o.tipo_id
      LEFT JOIN public.usuario_sucursal us  ON us.id  = o.usuario_sucursal_id
      JOIN public.usuario u ON u.id = COALESCE(o.usuario_id, us.usuario_id)
      LEFT JOIN public.sucursal s ON s.id = us.sucursal_id
      LEFT JOIN public.venta      v ON v.operacion_id = o.id
      LEFT JOIN public.compra     c ON c.operacion_id = o.id
      LEFT JOIN public.movimiento m ON m.operacion_id = o.id
      LEFT JOIN public.traslado t ON t.operacion_id = o.id
      WHERE o.tenant_id = $1 ${estadoClause} ${sucursalClause} ${alcanceClause} ${tipoClause} ${filtersSql}
      ORDER BY ${orderBy}
      LIMIT $${params.length + 1} OFFSET $${params.length + 2}
    `;

    const [countResult, dataResult] = await Promise.all([
      pool.query(countQuery, params),
      pool.query(dataQuery, dataParams),
    ]);

    return {
      items: dataResult.rows,
      total: Number(countResult.rows[0].count),
    };
  }

  async findValoresUnicos(tenantId: string, campo: string, sucursalIds?: string[]): Promise<string[]> {
    const params: unknown[] = [tenantId];
    let alcanceClause = '';
    if (sucursalIds) {
      params.push(sucursalIds);
      alcanceClause = `AND (to2.nombre = 'Compra' OR us.sucursal_id = ANY($${params.length}::uuid[]) OR t.sucursal_destino_id = ANY($${params.length}::uuid[]))`;
    }

    if (campo === 'tipo') {
      const { rows } = await pool.query(
        `SELECT DISTINCT to2.nombre AS valor
         FROM public.operacion o
         JOIN public.tipo_operacion to2 ON to2.id = o.tipo_id
         LEFT JOIN public.usuario_sucursal us ON us.id = o.usuario_sucursal_id
         LEFT JOIN public.traslado t ON t.operacion_id = o.id
         WHERE o.tenant_id = $1 ${alcanceClause} AND to2.nombre IS NOT NULL
         ORDER BY valor`,
        params
      );
      return rows.map((r) => r.valor);
    }

    if (campo === 'sucursal') {
      const { rows } = await pool.query(
        `SELECT DISTINCT s.nombre AS valor
         FROM public.operacion o
         JOIN public.tipo_operacion to2 ON to2.id = o.tipo_id
         LEFT JOIN public.usuario_sucursal us ON us.id = o.usuario_sucursal_id
         LEFT JOIN public.sucursal s ON s.id = us.sucursal_id
         LEFT JOIN public.traslado t ON t.operacion_id = o.id
         WHERE o.tenant_id = $1 ${alcanceClause} AND s.nombre IS NOT NULL
         ORDER BY valor`,
        params
      );
      return rows.map((r) => r.valor);
    }

    if (campo === 'usuario') {
      const { rows } = await pool.query(
        `SELECT DISTINCT u.nombre AS valor
         FROM public.operacion o
         JOIN public.tipo_operacion to2 ON to2.id = o.tipo_id
         LEFT JOIN public.usuario_sucursal us ON us.id = o.usuario_sucursal_id
         JOIN public.usuario u ON u.id = COALESCE(o.usuario_id, us.usuario_id)
         LEFT JOIN public.traslado t ON t.operacion_id = o.id
         WHERE o.tenant_id = $1 ${alcanceClause} AND u.nombre IS NOT NULL
         ORDER BY valor`,
        params
      );
      return rows.map((r) => r.valor);
    }

    return [];
  }

  async findById(tenantId: string, id: string, alcance?: SucursalAlcance) {
    const opQuery = `
      SELECT o.*,
             to2.nombre   AS tipo_nombre,
             u.nombre     AS usuario_nombre,
             au.email     AS usuario_email,
             s.nombre     AS sucursal_nombre,
             us.sucursal_id AS sucursal_id,
             -- Venta
             v.cliente_id   AS cliente_id,
             v.numero_comprobante AS venta_numero_comprobante,
             cl.nombre      AS cliente_nombre,
             cl.razon_social AS cliente_razon_social,
             v.subtotal_ars AS venta_subtotal_ars,
             v.descuento_ars AS venta_descuento_ars,
             v.total_ars    AS venta_total_ars,
             -- Compra
             c.subtotal_ars AS compra_subtotal_ars,
             c.otros_impuestos_ars AS compra_otros_impuestos_ars,
             c.total_ars    AS compra_total_ars,
             c.numero_factura AS compra_numero_factura,
             c.numero_remito  AS compra_numero_remito,
             prov.id          AS proveedor_id,
             prov.nombre      AS proveedor_nombre,
             -- Traslado
             t.costo_flete_ars AS traslado_costo_flete_ars,
             t.etapa AS traslado_etapa,
             t.pedido_reposicion_id,
             t.flete_pendiente,
             origen_pre.id AS presupuesto_origen_id,
             origen_pre.numero AS presupuesto_origen_numero,
             relacionada.numero AS operacion_relacionada_numero,
             s_dest.id        AS sucursal_destino_id,
             s_dest.nombre    AS sucursal_destino_nombre,
             -- Movimiento
             m.tipo        AS movimiento_tipo,
             m.descripcion AS movimiento_descripcion,
             m.monto_ars   AS movimiento_monto_ars
      FROM public.operacion o
      JOIN public.tipo_operacion   to2 ON to2.id = o.tipo_id
      LEFT JOIN public.usuario_sucursal us  ON us.id  = o.usuario_sucursal_id
      JOIN public.usuario u ON u.id = COALESCE(o.usuario_id, us.usuario_id)
      LEFT JOIN public.sucursal s ON s.id = us.sucursal_id
      LEFT JOIN auth.users au ON au.id = u.auth_id
      LEFT JOIN public.venta v ON v.operacion_id = o.id
      LEFT JOIN public.cliente cl ON cl.id = v.cliente_id
      LEFT JOIN public.compra c ON c.operacion_id = o.id
      LEFT JOIN public.proveedor prov ON prov.id = c.proveedor_id
      LEFT JOIN public.traslado t ON t.operacion_id = o.id
      LEFT JOIN public.sucursal s_dest ON s_dest.id = t.sucursal_destino_id
      LEFT JOIN public.operacion origen_pre ON origen_pre.operacion_convertida_id = o.id AND origen_pre.tenant_id = o.tenant_id
      LEFT JOIN public.operacion relacionada ON relacionada.id = o.operacion_relacionada_id AND relacionada.tenant_id = o.tenant_id
      LEFT JOIN public.movimiento m ON m.operacion_id = o.id
      WHERE o.tenant_id = $1 AND o.id = $2
    `;

    const { rows: opRows } = await pool.query(opQuery, [tenantId, id]);
    if (!opRows[0]) return null;

    const op = opRows[0];
    if (alcance && op.tipo_nombre !== 'Compra' && !alcance.sucursalIds.includes(op.sucursal_destino_id)) {
      exigirSucursal(alcance, op.sucursal_id as string);
    }

    const itemsQuery = `
      SELECT 
        od.id,
         od.operacion_id,
         od.producto_sucursal_id,
         od.cantidad,
         od.cantidad_impactada_stock,
         od.ultima_modificacion_stock_at,
         od.alicuota_iva,
        od.iva_ars,
        od.precio_unit_ars,
        od.costo_unit_ars,
        p.id AS producto_id,
        p.codigo AS producto_codigo,
        p.nombre AS producto_nombre,
        p.marca AS producto_marca,
        p.modelo AS producto_modelo,
        p.imagen_url AS producto_imagen_url
      FROM public.operacion_detalle od
      LEFT JOIN public.producto_sucursal ps ON ps.id = od.producto_sucursal_id
      JOIN public.producto p ON p.id = COALESCE(od.producto_id, ps.producto_id) AND p.tenant_id = $2
      WHERE od.operacion_id = $1
      ORDER BY p.nombre
    `;

    const cuentasQuery = `
      SELECT 
        oc.id,
        oc.operacion_id,
        oc.cuenta_financiera_id,
        oc.porcentaje_venta,
        oc.porcentaje_extra,
        oc.monto_ars,
        oc.monto_usd,
        oc.fecha_efectiva,
        oc.observacion,
        cf.nombre AS cuenta_nombre
      FROM public.operacion_cuenta oc
      JOIN public.cuenta_financiera cf ON cf.id = oc.cuenta_financiera_id
      WHERE oc.operacion_id = $1
      ORDER BY oc.fecha_efectiva ASC, cf.nombre ASC
    `;

    const [{ rows: items }, { rows: cuentas }, { rows: recepciones }, { rows: documentos }] = await Promise.all([
      pool.query(itemsQuery, [id, tenantId]),
      pool.query(cuentasQuery, [id]),
      op.tipo_nombre === 'Compra'
        ? pool.query(
          `SELECT cr.id, cr.operacion_detalle_id, cr.cantidad, cr.fecha, cr.historica,
                  s.id AS sucursal_id, s.nombre AS sucursal_nombre,
                  p.nombre AS producto_nombre, u.nombre AS usuario_nombre
           FROM public.compra_recepcion cr
           JOIN public.operacion_detalle od ON od.id = cr.operacion_detalle_id
           JOIN public.producto_sucursal ps ON ps.id = cr.producto_sucursal_id
           JOIN public.producto p ON p.id = ps.producto_id AND p.tenant_id = $2
           JOIN public.sucursal s ON s.id = ps.sucursal_id AND s.tenant_id = $2
           LEFT JOIN public.usuario u ON u.id = cr.usuario_id
           WHERE od.operacion_id = $1 AND ($3::uuid[] IS NULL OR s.id = ANY($3))
           ORDER BY cr.fecha DESC, cr.id`,
          [id, tenantId, alcance?.sucursalIds ?? null]
        )
        : { rows: [] },
      pool.query(
        `SELECT d.id, d.numero, d.clase, d.fecha, d.lineas, u.nombre AS usuario_nombre, s.nombre AS sucursal_nombre
         FROM public.operacion_documento d
         LEFT JOIN public.usuario u ON u.id = d.usuario_id
         LEFT JOIN public.sucursal s ON s.id = d.sucursal_id
         WHERE d.operacion_id = $1 AND ($2::uuid[] IS NULL OR d.sucursal_id IS NULL OR d.sucursal_id = ANY($2))
         ORDER BY d.fecha, d.numero`,
        [id, op.tipo_nombre === 'Compra' || op.tipo_nombre === 'Traslado' ? alcance?.sucursalIds ?? null : null]
      ),
    ]);

    const puedeOperarOrigen = !alcance || alcance.sucursalesActivasIds.includes(op.sucursal_id);
    const pendiente = !op.cancelled_at && !op.operacion_convertida_id && !op.movimientos_registrados;
    const comercial = op.tipo_nombre === 'Compra' || op.tipo_nombre === 'Venta';
    const puedeModificar = pendiente && (op.tipo_nombre === 'Compra' || puedeOperarOrigen);

    return {
      ...op,
      flete_pendiente: puedeModificar ? op.flete_pendiente : undefined,
      documentos,
      acciones: {
        editar: puedeModificar && (comercial || op.traslado_etapa === 'PENDIENTE_DESPACHO'),
        cancelar: puedeModificar,
        convertir: puedeModificar && op.es_presupuesto,
        registrar_stock: comercial && !op.es_presupuesto && !op.cancelled_at
          && (op.tipo_nombre === 'Compra' ? !alcance || alcance.sucursalesActivasIds.length > 0 : puedeOperarOrigen),
        registrar_pago: comercial && !op.es_presupuesto && !op.cancelled_at
          && (op.tipo_nombre === 'Compra' || puedeOperarOrigen),
        despachar: !op.cancelled_at && op.traslado_etapa === 'PENDIENTE_DESPACHO' && puedeOperarOrigen,
        ajustar: !op.cancelled_at && (op.traslado_etapa === 'EN_TRANSITO' || op.traslado_etapa === 'RECIBIDO')
          && (puedeOperarOrigen || !alcance || alcance.sucursalesActivasIds.includes(op.sucursal_destino_id)),
        recibir: !op.cancelled_at && op.traslado_etapa === 'EN_TRANSITO'
          && (!alcance || alcance.sucursalesActivasIds.includes(op.sucursal_destino_id)),
      },
      estado_stock: op.es_presupuesto ? null : comercial ? calcularEstadoStock(items)
        : op.traslado_etapa === 'RECIBIDO' ? 'COMPLETO'
        : op.traslado_etapa === 'EN_TRANSITO' ? 'PARCIAL'
        : op.traslado_etapa === 'PENDIENTE_DESPACHO' ? 'PENDIENTE' : null,
      items,
      cuentas,
      recepciones,
      monto_pagado_ars: redondearMonto(
        cuentas.reduce((sum, cuenta) => sum + Number(cuenta.monto_ars ?? 0), 0)
      ),
    };
  }

  async crear(tenantId: string, authId: string, data: OperacionCrearData, alcance?: SucursalAlcance) {
    const id = await withTransaction((client) => this.guardarOperacion(client, tenantId, authId, data, alcance));
    return this.findById(tenantId, id, alcance);
  }

  async modificar(tenantId: string, authId: string, id: string, data: OperacionCrearData, alcance: SucursalAlcance, convertir: boolean) {
    const resultado = await withTransaction(async (client) => {
      const { rows: [actual] } = await client.query(
        `SELECT o.*, to2.nombre AS tipo_nombre, us.sucursal_id
         FROM public.operacion o JOIN public.tipo_operacion to2 ON to2.id = o.tipo_id
         LEFT JOIN public.usuario_sucursal us ON us.id = o.usuario_sucursal_id
         WHERE o.tenant_id = $1 AND o.id = $2 FOR UPDATE OF o`,
        [tenantId, id]
      );
      if (!actual) throw new CatalogoError('Operación no encontrada.', 'RECURSO_NO_DISPONIBLE', 404);
      if (actual.tipo_nombre !== 'Compra') exigirSucursal(alcance, actual.sucursal_id, true);
      if (convertir && actual.operacion_convertida_id) return actual.operacion_convertida_id as string;
      if (actual.cancelled_at || actual.movimientos_registrados || actual.operacion_convertida_id) {
        throw new ConflictError('La operación ya cambió de estado o tiene movimientos. Volvé al detalle actualizado.');
      }
      if (actual.revision !== data.revision) {
        throw new ConflictError('La operación fue editada. Volvé al detalle actualizado.');
      }
      if (actual.tipo_nombre !== data.tipo || (actual.sucursal_id ?? undefined) !== data.sucursal_id) {
        throw new BusinessError('El tipo y la sucursal de origen deben coincidir con la operación original.');
      }
      if (convertir && !actual.es_presupuesto) throw new BusinessError('Solo se puede convertir un presupuesto.');

      const datos = { ...data, es_presupuesto: actual.es_presupuesto && !convertir };
      if (!convertir) {
        datos.recepciones = [];
        datos.cuentas = datos.tipo === 'Traslado' ? data.cuentas : [];
        datos.registrar_finanzas_ahora = false;
      }
      const resultadoId = await this.guardarOperacion(client, tenantId, authId, datos, alcance, convertir ? undefined : id);
      if (convertir) {
        await client.query(
          `UPDATE public.operacion SET operacion_convertida_id = $2, updated_at = NOW()
           WHERE id = $1`, [id, resultadoId]
        );
      }
      return resultadoId;
    });
    return this.findById(tenantId, resultado, alcance);
  }

  private async guardarOperacion(
    client: PoolClient, tenantId: string, authId: string, data: OperacionCrearData,
    alcance?: SucursalAlcance, edicionId?: string
  ): Promise<string> {
    const esPresupuesto = data.es_presupuesto === true;
    if (esPresupuesto && data.tipo !== 'Compra' && data.tipo !== 'Venta') {
      throw new BusinessError('Solo las compras y ventas pueden guardarse como presupuesto.');
    }
    let contextoVenta: Awaited<ReturnType<CotizacionRepository['obtenerPorSucursal']>> | undefined;
    if (data.tipo === 'Venta') {
      if (!data.sucursal_id) throw new CatalogoError('La sucursal es obligatoria para confirmar los precios.', 'CONTEXTO_INVALIDO', 400);
      contextoVenta = await new CotizacionRepository().obtenerPorSucursal(tenantId, data.sucursal_id, client);
      if (!esPresupuesto && (typeof data.cotizacion_version_catalogo !== 'string' || data.cotizacion_version_catalogo.length === 0)) {
        throw new CatalogoError('Actualizá la evaluación de precios antes de confirmar la venta.', 'COTIZACION_REQUERIDA', 409);
      }
      if (!esPresupuesto && data.cotizacion_version_catalogo !== undefined && data.cotizacion_version_catalogo !== contextoVenta.cotizacion_version) {
        throw new CatalogoError('Cambió la cotización del catálogo. Revisá los precios antes de confirmar la operación.', 'COTIZACION_CAMBIO', 409);
      }
    }
    if (data.tipo === 'Venta' && !esPresupuesto) {
      const clienteId = data.venta?.cliente_id;
      if (clienteId) await this.validarClienteVenta(client, tenantId, data.sucursal_id!, clienteId);
      const items = data.items ?? [];
      const evaluacion = await new DescuentoEngineService().evaluarOperacion(
        tenantId, data.sucursal_id!, clienteId,
        items.map((item) => ({
          productoSucursalId: item.producto_sucursal_id, cantidad: item.cantidad,
          precioManual: clienteId ? undefined : item.precio_unit_ars,
        })),
        data.cotizacion_version_catalogo, { consumidorFinal: !clienteId, client }
      );
      if (evaluacion.items.length !== items.length) throw new BusinessError('Algún producto de la venta ya no está disponible.');
      const valor = (precio: number) => Number.isFinite(precio) && precio >= 0;
      const itemsConfirmados = items.map((item, indice) => {
        const precio = evaluacion.items[indice].precioFinal;
        if (!valor(precio)) throw new BusinessError('El precio unitario de venta no es válido.');
        if (clienteId && item.precio_unit_ars != null && Math.abs(item.precio_unit_ars - precio) > 0.01) {
          throw new CatalogoError('Cambió el precio con los descuentos del cliente. Actualizá los precios antes de confirmar.', 'PRECIO_CAMBIO', 409);
        }
        return { ...item, precio_unit_ars: precio };
      });
      const subtotal = redondearMonto(itemsConfirmados.reduce((suma, item) => suma + redondearMonto(item.precio_unit_ars * item.cantidad), 0));
      const descuento = Number(data.venta?.descuento_ars ?? 0);
      if (!valor(descuento) || descuento > subtotal) throw new BusinessError('El descuento no puede superar el subtotal.');
      data = { ...data, items: itemsConfirmados, venta: {
        ...data.venta, subtotal_ars: subtotal, total_ars: redondearMonto(subtotal - descuento),
      } };
    }
    const esCompra = data.tipo === 'Compra';
    if (!esCompra && !data.sucursal_id) throw new BusinessError('La sucursal es obligatoria.');
    const usuarioSucursalId = esCompra ? null
      : await this.resolverUsuarioSucursal(client, tenantId, authId, data.sucursal_id!);
    const usuarioId = esCompra ? await this.resolverUsuario(client, tenantId, authId) : null;
    if (esCompra) await this.validarCompra(client, tenantId, data);
    const tipoId = await this.resolverTipoId(client, data.tipo);
    if (data.tipo === 'Traslado' || ((data.tipo === 'Ajuste' || data.tipo === 'Movimiento') && data.items?.length)) {
      await this.validarProductosSucursal(client, tenantId, data.sucursal_id!, data.items ?? []);
    }
    if (data.operacion_relacionada_id) {
      const { rows: [trasladoRelacionado] } = await client.query(
        `SELECT t.etapa, t.sucursal_destino_id, us.sucursal_id
         FROM public.traslado t JOIN public.operacion o ON o.id = t.operacion_id
         JOIN public.usuario_sucursal us ON us.id = o.usuario_sucursal_id
         WHERE o.id = $1 AND o.tenant_id = $2 AND o.cancelled_at IS NULL`,
        [data.operacion_relacionada_id, tenantId]
      );
      if (data.tipo !== 'Ajuste' || !trasladoRelacionado || trasladoRelacionado.etapa === 'PENDIENTE_DESPACHO'
          || ![trasladoRelacionado.sucursal_id, trasladoRelacionado.sucursal_destino_id].includes(data.sucursal_id)) {
        throw new BusinessError('El ajuste debe corresponder a una sucursal de un traslado despachado.');
      }
    }
    if (data.tipo === 'Traslado') {
      const pedidoId = data.traslado?.pedido_reposicion_id;
      if (alcance && pedidoId) exigirSucursal(alcance, data.traslado!.sucursal_destino_id);
      await this.validarDestinoTraslado(client, tenantId, data);
    }
    const esOperacionComercial = data.tipo === 'Compra' || data.tipo === 'Venta';
    const registrarFinanzasAhora = !esPresupuesto && (!esOperacionComercial
      || data.registrar_finanzas_ahora === true
      || (data.registrar_finanzas_ahora === undefined && (data.cuentas?.length ?? 0) > 0));

    // El reparto entre cuentas se resuelve antes de insertar nada: define los
    // montos reales de cada cuenta y el total de la operación (con recargos).
    const reparto = registrarFinanzasAhora
      ? await this.resolverRepartoCuentas(client, tenantId, data)
      : null;
    const estadoFinanciero: EstadoFinanciero | null = esOperacionComercial && !esPresupuesto
      ? (registrarFinanzasAhora ? 'SALDADA' : 'PENDIENTE')
      : null;

    let id: string;
    if (edicionId) {
      const tabla = { Compra: 'compra', Venta: 'venta', Traslado: 'traslado' } as const;
      if (data.tipo !== 'Compra' && data.tipo !== 'Venta' && data.tipo !== 'Traslado') {
        throw new BusinessError('Este tipo de operación no admite edición.');
      }
      await client.query(`DELETE FROM public.${tabla[data.tipo]} WHERE operacion_id = $1`, [edicionId]);
      await client.query('DELETE FROM public.operacion_detalle WHERE operacion_id = $1', [edicionId]);
      await client.query(
        `UPDATE public.operacion
         SET fecha = COALESCE($2, fecha), updated_at = NOW(), revision = revision + 1
         WHERE id = $1`,
        [edicionId, data.fecha ?? null]
      );
      id = edicionId;
    } else {
      const { rows } = await client.query(
        `INSERT INTO public.operacion
           (tenant_id, usuario_sucursal_id, tipo_id, fecha, estado_financiero, usuario_id, es_presupuesto, operacion_relacionada_id)
         VALUES ($1, $2, $3, COALESCE($4, NOW()), $5, $6, $7, $8) RETURNING id`,
        [tenantId, usuarioSucursalId, tipoId, data.fecha ?? null, estadoFinanciero, usuarioId, esPresupuesto, data.operacion_relacionada_id ?? null]
      );
      id = rows[0].id as string;
    }

    const itemsConImpactoInicial = (data.items ?? []).map((item) => ({
      ...item,
      cantidad_impactada_stock: data.tipo === 'Venta' && !esPresupuesto && !edicionId && data.impactar_stock_ahora !== false
        ? item.cantidad_impactada_stock ?? item.cantidad
        : 0,
    }));
    const itemsAImpactarAhora = itemsConImpactoInicial
      .filter((item) => Number(item.cantidad_impactada_stock) > 0)
      .map((item) => ({ ...item, cantidad: Number(item.cantidad_impactada_stock) }));

    const detalleIds = await this.insertDetalle(client, id, itemsConImpactoInicial, esOperacionComercial);

    if (esPresupuesto && data.tipo === 'Venta' && data.venta?.cliente_id) {
      await this.validarClienteVenta(client, tenantId, data.sucursal_id!, data.venta.cliente_id);
    }

    await this.insertExtension(client, id, data, reparto);

    if (esPresupuesto) {
      if (data.tipo === 'Venta') await this.validarProductosSucursal(client, tenantId, data.sucursal_id!, data.items ?? []);
      return id;
    }

    const actorId = alcance?.usuarioId ?? usuarioId ?? await this.resolverUsuario(client, tenantId, authId);
    if (reparto && reparto.cuentas.length > 0 && data.tipo !== 'Traslado') {
      await this.insertCuentas(client, id, reparto.cuentas, data.fecha, null);
    }

    const cuentasResueltas = reparto?.cuentas ?? [];
    const registrosStock: Array<{
      sucursal?: string;
      clase: 'RECEPCION' | 'ENTREGA' | 'AJUSTE_STOCK';
      lineas: object[];
    }> = [];

    switch (data.tipo) {
      case 'Compra': {
        await this.actualizarCostoCompra(client, tenantId, data.items ?? []);
        const recepciones = [...(data.recepciones ?? [])].sort((a, b) => a.sucursal_id.localeCompare(b.sucursal_id));
        for (const recepcion of recepciones) {
          const items = recepcion.items.map(({ indice_item, cantidad }) => {
            const operacion_detalle_id = detalleIds[indice_item];
            if (!operacion_detalle_id) throw new BusinessError('Alguna de las líneas no pertenece a la compra.');
            return { operacion_detalle_id, cantidad };
          });
          const lineas = await this.registrarRecepcionCompra(client, tenantId, id, { ...recepcion, items }, alcance);
          if (lineas) registrosStock.push({ clase: 'RECEPCION', sucursal: recepcion.sucursal_id, lineas });
        }
        await this.ajustarSaldos(client, cuentasResueltas, 'debito');
        break;
      }
      case 'Venta':
        await this.validarMargenMinimo(client, data.items ?? [], tenantId, data.sucursal_id!, data.cotizacion_version_catalogo, contextoVenta!);
        const salida = await this.moverStock(client, itemsAImpactarAhora, -1);
        if (salida.length) registrosStock.push({ clase: 'ENTREGA', sucursal: data.sucursal_id, lineas: salida });
        await this.ajustarSaldos(client, cuentasResueltas, 'credito');
        break;
      case 'Traslado':
        break;
      case 'Movimiento':
      case 'Ajuste': {
        const signo = this.esCredito(data) ? 1 : -1;
        await this.ajustarSaldos(client, cuentasResueltas, signo > 0 ? 'credito' : 'debito');
        if (data.items?.length) {
          const lineas = await this.moverStock(client, data.items, signo);
          await client.query(
            `UPDATE public.operacion_detalle SET cantidad_impactada_stock = cantidad,
              ultima_modificacion_stock_at = NOW() WHERE operacion_id = $1`, [id]
          );
          registrosStock.push({
            clase: 'AJUSTE_STOCK', sucursal: data.sucursal_id,
            lineas: lineas.map((linea) => ({ ...linea, motivo: data.movimiento?.descripcion })),
          });
          await this.marcarImpacto(client, id);
        }
        break;
      }
    }

    if (cuentasResueltas.length && data.tipo !== 'Traslado') {
      await this.documentarPago(client, tenantId, id, actorId, data.sucursal_id, cuentasResueltas,
        this.esCredito(data) ? 'COBRO' : 'PAGO', data.fecha);
    }
    for (const registro of registrosStock) {
      await this.documentar(client, tenantId, id, actorId, registro.sucursal, registro.clase, registro.lineas);
    }
    if (itemsAImpactarAhora.length > 0 || (cuentasResueltas.length > 0 && data.tipo !== 'Traslado')) {
      await this.marcarImpacto(client, id);
    }

    return id;
  }

  async cancelar(tenantId: string, authId: string, id: string, alcance?: SucursalAlcance) {
    await withTransaction(async (client) => {
      const { rows } = await client.query(
        `SELECT o.id, o.cancelled_at, o.movimientos_registrados, o.operacion_convertida_id, to2.nombre AS tipo_nombre, us.sucursal_id
         FROM public.operacion o
         JOIN public.tipo_operacion to2 ON to2.id = o.tipo_id
         LEFT JOIN public.usuario_sucursal us ON us.id = o.usuario_sucursal_id
         WHERE o.id = $1 AND o.tenant_id = $2
         FOR UPDATE OF o`,
        [id, tenantId]
      );
      const operacion = rows[0];
      if (!operacion) throw new BusinessError('Operación no encontrada');
      const esCompra = operacion.tipo_nombre === 'Compra';
      if (alcance && !esCompra) exigirSucursal(alcance, operacion.sucursal_id, true);
      if (operacion.cancelled_at || operacion.operacion_convertida_id) throw new ConflictError('La operación ya fue cancelada o convertida.');
      if (operacion.movimientos_registrados) {
        throw new ConflictError('La operación ya tiene movimientos de stock o finanzas.');
      }
      const canceladorSucursal = esCompra ? null
        : await this.resolverUsuarioSucursal(client, tenantId, authId, operacion.sucursal_id);
      const cancelador = esCompra ? await this.resolverUsuario(client, tenantId, authId) : null;
      await client.query(
        `UPDATE public.operacion
         SET cancelled_at = NOW(), cancelled_by_usuario_sucursal_id = $2,
             cancelled_by_usuario_id = $3, updated_at = NOW()
         WHERE id = $1`,
        [id, canceladorSucursal, cancelador]
      );
      if (esCompra) {
        await this.revertirAsignacionesCompraCancelada(client, id);
      }
    });
    return this.findById(tenantId, id, alcance);
  }

  async registrarImpactoStock(tenantId: string, id: string, data: RegistrarImpactoStockData, alcance?: SucursalAlcance) {
    await withTransaction(async (client) => {
      const idsDetalle = data.items.map((item) => item.operacion_detalle_id);
      if (new Set(idsDetalle).size !== idsDetalle.length) {
        throw new BusinessError('No se puede impactar la misma línea más de una vez en una sola solicitud.');
      }

      const { rows: operacionRows } = await client.query(
        `SELECT o.id, o.cancelled_at, o.es_presupuesto, to2.nombre AS tipo_nombre, us.sucursal_id
         FROM public.operacion o
         JOIN public.tipo_operacion to2 ON to2.id = o.tipo_id
         LEFT JOIN public.usuario_sucursal us ON us.id = o.usuario_sucursal_id
         WHERE o.id = $1 AND o.tenant_id = $2
         FOR UPDATE OF o`,
        [id, tenantId]
      );
      const operacion = operacionRows[0];
      if (!operacion) throw new BusinessError('Operación no encontrada');
      if (operacion.es_presupuesto) throw new ConflictError('Primero convertí el presupuesto.');
      if (operacion.tipo_nombre === 'Compra') {
        if (operacion.cancelled_at) throw new ConflictError('No se puede recibir una compra cancelada.');
        const lineas = await this.registrarRecepcionCompra(client, tenantId, id, data, alcance);
        if (lineas) await this.documentar(client, tenantId, id, alcance?.usuarioId, data.sucursal_id, 'RECEPCION', lineas);
        return;
      }
      if (alcance) exigirSucursal(alcance, operacion.sucursal_id as string, true);
      if (operacion.cancelled_at) throw new ConflictError('No se puede impactar stock en una operación cancelada.');
      if (operacion.tipo_nombre !== 'Venta') {
        throw new BusinessError('Solo las compras y ventas admiten impactos parciales de stock.');
      }
      if (data.sucursal_id || data.pedido_reposicion_id || data.solicitud_id) {
        throw new BusinessError('La sucursal de la entrega surge de la venta.');
      }

      const { rows: detalles } = await client.query(
        `SELECT od.id, od.producto_sucursal_id, od.cantidad, od.cantidad_impactada_stock,
                p.nombre AS producto_nombre
         FROM public.operacion_detalle od
         JOIN public.producto_sucursal ps ON ps.id = od.producto_sucursal_id
         JOIN public.producto p ON p.id = ps.producto_id
         WHERE od.operacion_id = $1 AND od.id = ANY($2::uuid[])
         ORDER BY od.id
         FOR UPDATE OF od`,
        [id, idsDetalle]
      );
      if (detalles.length !== idsDetalle.length) {
        throw new BusinessError('Alguna de las líneas indicadas no pertenece a la operación.');
      }

      const cantidadPorDetalle = new Map(data.items.map((item) => [item.operacion_detalle_id, item.cantidad]));
      for (const detalle of detalles) {
        const nuevaCantidad = cantidadPorDetalle.get(detalle.id as string)!;
        const pendiente = Number(detalle.cantidad) - Number(detalle.cantidad_impactada_stock);
        if (!Number.isInteger(nuevaCantidad) || nuevaCantidad <= 0 || nuevaCantidad > pendiente) {
          throw new BusinessError(
            `La cantidad a impactar de ${detalle.producto_nombre} debe ser un entero mayor a cero y no superar las ${pendiente} unidades pendientes.`
          );
        }
      }

      const lineas = await this.moverStock(client, detalles.map((detalle) => ({
        producto_sucursal_id: detalle.producto_sucursal_id,
        cantidad: cantidadPorDetalle.get(detalle.id)!,
      })), -1);
      for (const detalle of detalles) {
        const cantidad = cantidadPorDetalle.get(detalle.id as string)!;
        const resultado = await client.query(
          `UPDATE public.operacion_detalle
           SET cantidad_impactada_stock = cantidad_impactada_stock + $1,
               ultima_modificacion_stock_at = NOW()
           WHERE id = $2
             AND cantidad_impactada_stock + $1 <= cantidad`,
          [cantidad, detalle.id]
        );
        if (resultado.rowCount !== 1) {
          throw new ConflictError('La operación cambió mientras se registraba el impacto. Actualizá el detalle e intentá nuevamente.');
        }
      }

      await this.documentar(client, tenantId, id, alcance?.usuarioId, operacion.sucursal_id, 'ENTREGA', lineas);
      await this.marcarImpacto(client, id);
    });
    return this.findById(tenantId, id, alcance);
  }

  async registrarPago(tenantId: string, id: string, data: RegistrarPagoData, alcance?: SucursalAlcance) {
    await withTransaction(async (client) => {
      const { rows: opRows } = await client.query(
        `SELECT o.id, o.cancelled_at, o.es_presupuesto, o.estado_financiero, to2.nombre AS tipo_nombre,
                us.sucursal_id,
                COALESCE(c.total_ars, v.total_ars) AS total_ars
         FROM public.operacion o
         JOIN public.tipo_operacion to2 ON to2.id = o.tipo_id
         LEFT JOIN public.usuario_sucursal us ON us.id = o.usuario_sucursal_id
         LEFT JOIN public.compra c ON c.operacion_id = o.id
         LEFT JOIN public.venta v ON v.operacion_id = o.id
         WHERE o.id = $1 AND o.tenant_id = $2
         FOR UPDATE OF o`,
        [id, tenantId]
      );
      const operacion = opRows[0];
      if (!operacion) throw new BusinessError('Operación no encontrada');
      if (alcance && operacion.tipo_nombre !== 'Compra') exigirSucursal(alcance, operacion.sucursal_id as string, true);
      if (operacion.es_presupuesto) throw new ConflictError('Primero convertí el presupuesto.');
      if (operacion.cancelled_at) throw new ConflictError('No se puede registrar un pago/cobro en una operación cancelada.');
      if (operacion.tipo_nombre !== 'Compra' && operacion.tipo_nombre !== 'Venta') {
        throw new BusinessError('Solo las compras y ventas admiten pagos/cobros asociados.');
      }
      if (operacion.estado_financiero === 'SALDADA' || operacion.estado_financiero === 'SOBREPAGADA') {
        throw new ConflictError('La operación ya está saldada y no admite otro pago/cobro.');
      }

      const total = Number(operacion.total_ars ?? 0);
      if (!(total > 0)) throw new BusinessError('La operación no tiene un total válido para registrar el pago/cobro.');

      const { rows: pagosPrevios } = await client.query(
        `SELECT monto_ars
         FROM public.operacion_cuenta
         WHERE operacion_id = $1
         FOR UPDATE`,
        [id]
      );
      const acumuladoAnterior = redondearMonto(
        pagosPrevios.reduce((sum, pago) => sum + Number(pago.monto_ars ?? 0), 0)
      );
      const pago = await this.resolverPagoParcial(client, tenantId, total, data.cuentas);
      for (const [index, cuenta] of pago.cuentas.entries()) {
        const detalle = data.cuentas[index];
        await this.insertCuentas(
          client,
          id,
          [cuenta],
          detalle?.fecha_efectiva ?? data.fecha_efectiva,
          detalle?.observacion ?? data.observacion
        );
      }
      await this.ajustarSaldos(
        client,
        pago.cuentas,
        operacion.tipo_nombre === 'Compra' ? 'debito' : 'credito'
      );

      await this.documentarPago(client, tenantId, id, alcance?.usuarioId, operacion.sucursal_id, pago.cuentas,
        operacion.tipo_nombre === 'Compra' ? 'PAGO' : 'COBRO', data.fecha_efectiva, data.observacion, data.cuentas);

      const acumulado = redondearMonto(acumuladoAnterior + pago.total);
      const estadoFinanciero = calcularEstadoFinanciero(total, acumulado);
      await client.query(
        `UPDATE public.operacion
         SET estado_financiero = $2, movimientos_registrados = TRUE, updated_at = NOW()
         WHERE id = $1`,
        [id, estadoFinanciero]
      );
    });
    return this.findById(tenantId, id, alcance);
  }

  async eliminarPago(tenantId: string, id: string, pagoId: string, alcance?: SucursalAlcance) {
    const { rows } = await pool.query(
      `SELECT us.sucursal_id, t.nombre AS tipo_nombre, oc.id AS pago_id
       FROM public.operacion o
       JOIN public.tipo_operacion t ON t.id = o.tipo_id
       LEFT JOIN public.operacion_cuenta oc ON oc.operacion_id = o.id AND oc.id = $3
       LEFT JOIN public.usuario_sucursal us ON us.id = o.usuario_sucursal_id
       WHERE o.id = $1 AND o.tenant_id = $2`,
      [id, tenantId, pagoId]
    );
    const operacion = rows[0];
    if (!operacion) throw new BusinessError('Operación no encontrada');
    if (alcance && operacion.tipo_nombre !== 'Compra') exigirSucursal(alcance, operacion.sucursal_id, true);
    if (!operacion.pago_id) throw new BusinessError('Pago/cobro no encontrado');
    throw new ConflictError('Los pagos y cobros registrados forman parte del historial de la operación.');
  }

  private buildEstadoClause(estado: OperacionFiltros['estado']): string {
    if (estado === 'presupuestos') return 'AND o.es_presupuesto AND o.cancelled_at IS NULL';
    if (estado === 'canceladas') return 'AND NOT o.es_presupuesto AND o.cancelled_at IS NOT NULL';
    if (estado === 'todas') return 'AND NOT o.es_presupuesto';
    return 'AND NOT o.es_presupuesto AND o.cancelled_at IS NULL';
  }

  /**
   * Resuelve el reparto de la operación entre sus cuentas financieras.
   *
   * El `porcentaje_extra` se lee siempre de `cuenta_financiera` en la base y
   * nunca del input, para que el cliente no pueda falsear un recargo.
   *
   * La base sobre la que se reparte depende del tipo de operación:
   *  - Venta/Compra: el subtotal declarado de la operación.
   *  - Movimiento: no hay base previa; el monto surge de las propias cuentas,
   *    así que se reparte por monto contra la suma de lo cargado.
   *  - Traslado: solo el costo del flete, si lo hay.
   */
  private async resolverRepartoCuentas(
    client: PoolClient,
    tenantId: string,
    data: OperacionCrearData
  ) {
    const cuentas = data.cuentas ?? [];
    if (cuentas.length === 0) return null;

    const ids = [...new Set(cuentas.map((c) => c.cuenta_financiera_id))];
    const { rows } = await client.query(
      `SELECT id, porcentaje_extra FROM public.cuenta_financiera
       WHERE id = ANY($1::uuid[]) AND tenant_id = $2 AND activa`,
      [ids, tenantId]
    );
    if (rows.length !== ids.length) {
      throw new BusinessError('Alguna de las cuentas financieras indicadas no está habilitada');
    }
    const extraPorCuenta = new Map<string, number>(
      rows.map((r) => [r.id as string, r.porcentaje_extra !== null ? Number(r.porcentaje_extra) : 0])
    );

    const modo: ModoReparto = data.modo_reparto ?? 'monto';
    const base = this.calcularBaseReparto(data, cuentas, extraPorCuenta, modo);

    return resolverReparto(modo, base, cuentas, extraPorCuenta);
  }

  private async resolverPagoParcial(
    client: PoolClient,
    tenantId: string,
    totalOperacion: number,
    cuentas: OperacionCuentaInput[]
  ): Promise<{ cuentas: CuentaRepartoResuelta[]; total: number }> {
    if (cuentas.length === 0) {
      throw new BusinessError('Indicá al menos una cuenta financiera para registrar el pago/cobro.');
    }
    const ids = [...new Set(cuentas.map((cuenta) => cuenta.cuenta_financiera_id))];
    const { rows } = await client.query(
      `SELECT id, porcentaje_extra
       FROM public.cuenta_financiera
       WHERE id = ANY($1::uuid[]) AND tenant_id = $2 AND activa`,
      [ids, tenantId]
    );
    if (rows.length !== ids.length) {
      throw new BusinessError('Alguna de las cuentas financieras indicadas no está habilitada.');
    }
    const extraPorCuenta = new Map<string, number>(
      rows.map((row) => [row.id as string, Number(row.porcentaje_extra ?? 0)])
    );
    const cuentasResueltas = cuentas.map((cuenta) => {
      const monto = redondearMonto(Number(cuenta.monto_ars ?? 0));
      if (!(monto > 0)) throw new BusinessError('Cada pago/cobro debe tener un monto mayor a cero.');
      const porcentajeExtra = extraPorCuenta.get(cuenta.cuenta_financiera_id) ?? 0;
      const base = redondearMonto(monto / (1 + porcentajeExtra / 100));
      return {
        cuenta_financiera_id: cuenta.cuenta_financiera_id,
        porcentaje_venta: totalOperacion > 0 ? redondearMonto((base / totalOperacion) * 100) : 0,
        porcentaje_extra: porcentajeExtra,
        base_ars: base,
        monto_ars: monto,
        monto_usd: cuenta.monto_usd ?? null,
      };
    });
    return {
      cuentas: cuentasResueltas,
      total: redondearMonto(cuentasResueltas.reduce((sum, cuenta) => sum + cuenta.monto_ars, 0)),
    };
  }

  /** Base (sin recargos) sobre la que se reparte, según el tipo de operación. */
  private calcularBaseReparto(
    data: OperacionCrearData,
    cuentas: OperacionCuentaInput[],
    extraPorCuenta: Map<string, number>,
    modo: ModoReparto
  ): number {
    if (data.tipo === 'Movimiento' || data.tipo === 'Ajuste') {
      // El monto del movimiento se deriva de las cuentas, no al revés.
      return cuentas.reduce((acc, c) => {
        const extra = extraPorCuenta.get(c.cuenta_financiera_id) ?? 0;
        return acc + Number(c.monto_ars ?? 0) / (1 + extra / 100);
      }, 0);
    }
    if (data.tipo === 'Traslado') {
      return Number(data.traslado?.costo_flete_ars ?? 0);
    }
    if (data.tipo === 'Venta') {
      const subtotal = Number(data.venta?.subtotal_ars ?? 0);
      const descuento = Number(data.venta?.descuento_ars ?? 0);
      return subtotal - descuento;
    }
    const subtotalCompra = Number(data.compra?.subtotal_ars ?? 0);
    if (subtotalCompra > 0) return subtotalCompra;
    // Sin subtotal declarado, la base es la suma de los ítems: `total_ars` no
    // sirve porque ya trae los recargos de cada cuenta sumados.
    return (data.items ?? []).reduce(
      (acc, item) => acc + Number(item.cantidad ?? 0) * Number(item.costo_unit_ars ?? 0),
      0
    );
  }

  private async resolverUsuarioSucursal(
    client: PoolClient,
    tenantId: string,
    authId: string,
    sucursalId: string
  ): Promise<string> {
    const { rows } = await client.query(
      `SELECT us.id
       FROM public.usuario_sucursal us
       JOIN public.usuario u ON u.id = us.usuario_id
       WHERE u.auth_id = $1 AND us.sucursal_id = $2 AND u.tenant_id = $3 AND us.activo = TRUE
       LIMIT 1`,
      [authId, sucursalId, tenantId]
    );
    if (!rows[0]) {
      throw new BusinessError('El usuario no tiene acceso a la sucursal indicada');
    }
    return rows[0].id as string;
  }

  private async resolverTipoId(client: PoolClient, tipoNombre: string): Promise<string> {
    const { rows } = await client.query(
      'SELECT id FROM public.tipo_operacion WHERE nombre = $1 LIMIT 1',
      [tipoNombre]
    );
    if (!rows[0]) {
      throw new BusinessError(`Tipo de operación inválido: ${tipoNombre}`);
    }
    return rows[0].id as string;
  }

  private async insertDetalle(
    client: PoolClient,
    operacionId: string,
    items: OperacionItemInput[],
    esOperacionComercial: boolean
  ) {
    const detalleIds: string[] = [];
    for (const item of items) {
      const cantidadImpactadaStock = esOperacionComercial
        ? Number(item.cantidad_impactada_stock ?? item.cantidad)
        : 0;
      const { rows } = await client.query<{ id: string }>(
        `INSERT INTO public.operacion_detalle
            (operacion_id, producto_sucursal_id, producto_id, cantidad, cantidad_impactada_stock, ultima_modificacion_stock_at, alicuota_iva, iva_ars, iva_usd, precio_unit_ars, precio_unit_usd, costo_unit_ars, costo_unit_usd)
          VALUES ($1, $2, $13, $3, $4, CASE WHEN $5 THEN NOW() ELSE NULL END, $6, $7, $8, $9, $10, $11, $12)
          RETURNING id`,
        [
          operacionId,
          item.producto_sucursal_id ?? null,
          item.cantidad,
          cantidadImpactadaStock,
          cantidadImpactadaStock > 0,
          item.alicuota_iva ?? null,
          item.iva_ars ?? null,
          item.iva_usd ?? null,
          item.precio_unit_ars ?? null,
          item.precio_unit_usd ?? null,
          item.costo_unit_ars ?? null,
          item.costo_unit_usd ?? null,
          item.producto_id ?? null,
        ]
      );
      detalleIds.push(rows[0].id);
    }
    return detalleIds;
  }

  private async insertExtension(
    client: PoolClient,
    operacionId: string,
    data: OperacionCrearData,
    reparto: ResultadoReparto | null
  ) {
    switch (data.tipo) {
      case 'Compra': {
        const c = data.compra!;
        await client.query(
          `INSERT INTO public.compra
             (operacion_id, proveedor_id, numero_remito, numero_factura, subtotal_ars, subtotal_usd, otros_impuestos_ars, otros_impuestos_usd, total_ars, total_usd)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [
            operacionId, c.proveedor_id, c.numero_remito ?? null, c.numero_factura ?? null,
            c.subtotal_ars ?? null, c.subtotal_usd ?? null, c.otros_impuestos_ars ?? null, c.otros_impuestos_usd ?? null,
            c.total_ars ?? null, c.total_usd ?? null,
          ]
        );
        return;
      }
      case 'Venta': {
        const v = data.venta!;
        // El total real incluye los recargos de las cuentas usadas.
        const totalArs = reparto ? reparto.total : v.total_ars ?? null;
        await client.query(
          `INSERT INTO public.venta
             (operacion_id, cliente_id, numero_comprobante, subtotal_ars, subtotal_usd, descuento_ars, descuento_usd, total_ars, total_usd)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [
            operacionId, v.cliente_id ?? null, v.numero_comprobante ?? null, v.subtotal_ars ?? null, v.subtotal_usd ?? null,
            v.descuento_ars ?? null, v.descuento_usd ?? null, totalArs, v.total_usd ?? null,
          ]
        );
        return;
      }
      case 'Traslado': {
        const t = data.traslado!;
        await client.query(
          `INSERT INTO public.traslado (operacion_id, sucursal_destino_id, costo_flete_ars, flete_pendiente, pedido_reposicion_id, etapa)
           VALUES ($1, $2, $3, $4, $5, 'PENDIENTE_DESPACHO')`,
          [operacionId, t.sucursal_destino_id, t.costo_flete_ars ?? null,
            reparto ? JSON.stringify(reparto.cuentas) : null, t.pedido_reposicion_id ?? null]
        );
        return;
      }
      case 'Movimiento':
      case 'Ajuste': {
        const m = data.movimiento!;
        // El monto del movimiento es lo que efectivamente entra/sale de las cuentas.
        const montoArs = reparto ? reparto.total : m.monto_ars;
        await client.query(
          `INSERT INTO public.movimiento (operacion_id, tipo, descripcion, monto_ars, monto_usd)
           VALUES ($1, $2, $3, $4, $5)`,
          [operacionId, m.tipo, m.descripcion ?? null, montoArs, m.monto_usd ?? null]
        );
        return;
      }
    }
  }

  private async insertCuentas(
    client: PoolClient,
    operacionId: string,
    cuentas: CuentaRepartoResuelta[],
    fechaEfectiva?: string,
    observacion?: string | null
  ) {
    for (const cuenta of cuentas) {
      await client.query(
        `INSERT INTO public.operacion_cuenta
           (operacion_id, cuenta_financiera_id, porcentaje_venta, porcentaje_extra, monto_ars, monto_usd, fecha_efectiva, observacion)
         VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7, NOW()), $8)`,
        [
          operacionId, cuenta.cuenta_financiera_id, cuenta.porcentaje_venta,
          cuenta.porcentaje_extra, cuenta.monto_ars, cuenta.monto_usd ?? null,
          fechaEfectiva ?? null, observacion ?? null,
        ]
      );
    }
  }

  private async validarClienteVenta(
    client: PoolClient,
    tenantId: string,
    sucursalId: string,
    clienteId: string
  ) {
    const { rows } = await client.query(
      `SELECT c.id
       FROM public.cliente c
       JOIN public.cliente_sucursal cs ON cs.cliente_id = c.id
       WHERE c.id = $1
         AND c.tenant_id = $2
         AND c.activo = TRUE
         AND c.deleted_at IS NULL
         AND cs.sucursal_id = $3
       LIMIT 1`,
      [clienteId, tenantId, sucursalId]
    );
    if (!rows[0]) {
      throw new BusinessError('El cliente seleccionado no está habilitado para operar en esta sucursal.');
    }
  }

  private async resolverUsuario(client: PoolClient, tenantId: string, authId: string): Promise<string> {
    const { rows } = await client.query(
      'SELECT id FROM public.usuario WHERE auth_id = $1 AND tenant_id = $2 AND activo = TRUE',
      [authId, tenantId]
    );
    if (!rows[0]) throw new CatalogoError('La cuenta no tiene acceso a este recurso.', 'SIN_PERMISO', 403);
    return rows[0].id;
  }

  private async validarCompra(client: PoolClient, tenantId: string, data: OperacionCrearData) {
    if (data.sucursal_id || (data.items ?? []).some((item) => item.producto_sucursal_id)) {
      throw new BusinessError('Seleccioná la sucursal al registrar la recepción.');
    }
    const productoIds = [...new Set((data.items ?? []).map((item) => item.producto_id))];
    if (productoIds.length === 0 || productoIds.includes(undefined)) {
      throw new BusinessError('La compra requiere productos del catálogo general.');
    }
    const { rows } = await client.query(
      `SELECT id FROM public.producto
       WHERE tenant_id = $1 AND id = ANY($2::uuid[]) AND activo = TRUE AND deleted_at IS NULL`,
      [tenantId, productoIds]
    );
    if (rows.length !== productoIds.length) throw new BusinessError('Algún producto de la compra no está disponible.');

    const proveedor = await client.query(
      'SELECT id FROM public.proveedor WHERE id = $1 AND tenant_id = $2',
      [data.compra?.proveedor_id, tenantId]
    );
    if (!proveedor.rows[0]) throw new BusinessError('El proveedor de la compra no está disponible.');
  }

  private async marcarImpacto(client: PoolClient, operacionId: string) {
    await client.query(
      'UPDATE public.operacion SET movimientos_registrados = TRUE, updated_at = NOW() WHERE id = $1',
      [operacionId]
    );
  }

  private async registrarRecepcionCompra(
    client: PoolClient,
    tenantId: string,
    id: string,
    data: RegistrarImpactoStockData,
    alcance?: SucursalAlcance,
  ) {
    const sucursalId = data.sucursal_id;
    if (!sucursalId) throw new BusinessError('Indicá la sucursal que recibe la mercadería.');
    if (!alcance) throw new CatalogoError('La cuenta no tiene acceso a este recurso.', 'SIN_PERMISO', 403);
    exigirSucursal(alcance, sucursalId, true);
    await new ProductoRepository().validarAccesoSucursales([sucursalId], tenantId, alcance.authId, client, true);

    const pedidoId = data.pedido_reposicion_id;
    const solicitudId = data.solicitud_id;
    let firma: string | null = null;
    if (solicitudId) {
      const lineas = data.items.map((item) => [item.operacion_detalle_id, item.cantidad] as const)
        .sort(([a], [b]) => a.localeCompare(b));
      firma = createHash('sha256').update(JSON.stringify([sucursalId, pedidoId ?? null, lineas])).digest('hex');
      const { rows } = await client.query(
        `SELECT cr.solicitud_firma
         FROM public.compra_recepcion cr
         JOIN public.operacion_detalle od ON od.id = cr.operacion_detalle_id
         WHERE od.operacion_id = $1 AND cr.solicitud_id = $2 LIMIT 1`,
        [id, solicitudId]
      );
      if (rows[0]) {
        if (rows[0].solicitud_firma !== firma) {
          throw new ConflictError('La solicitud ya se usó con otros datos. Volvé a abrir la recepción.');
        }
        return;
      }
    }
    if (pedidoId) {
      const { rows } = await client.query(
        `SELECT id FROM public.pedido_reposicion
         WHERE id = $1 AND tenant_id = $2 AND sucursal_id = $3
           AND estado NOT IN ('recibido', 'completado', 'cancelado')
         FOR UPDATE`,
        [pedidoId, tenantId, sucursalId]
      );
      if (!rows[0]) throw new BusinessError('El pedido de reposición no está pendiente en la sucursal de recepción.');
    }

    const cantidades = new Map(data.items.map((item) => [item.operacion_detalle_id, item.cantidad]));
    const { rows: detalles } = await client.query(
      `SELECT od.id, od.producto_id, od.cantidad, od.cantidad_impactada_stock, p.nombre,
              ps.id AS stock_id, s.es_central AS es_central_destino
       FROM public.operacion_detalle od
       JOIN public.producto p ON p.id = od.producto_id AND p.tenant_id = $3
       JOIN public.sucursal s ON s.id = $4 AND s.tenant_id = $3
       LEFT JOIN public.producto_sucursal ps
         ON ps.producto_id = od.producto_id AND ps.sucursal_id = $4 AND ps.deleted_at IS NULL
       WHERE od.operacion_id = $1 AND od.id = ANY($2::uuid[])
       ORDER BY ps.id, od.id`,
      [id, [...cantidades.keys()], tenantId, sucursalId]
    );
    if (detalles.length !== cantidades.size) {
      throw new BusinessError('Alguna de las líneas indicadas no pertenece a la compra.');
    }

    let lineasAplicadasAlPedido = 0;
    const pedidosConvertidosEnCentral = new Set<string>();
    for (const detalle of detalles) {
      const cantidad = cantidades.get(detalle.id)!;
      if (!Number.isInteger(cantidad) || cantidad <= 0
          || cantidad > Number(detalle.cantidad) - Number(detalle.cantidad_impactada_stock)) {
        throw new BusinessError(`La cantidad recibida de ${detalle.nombre} supera las unidades pendientes o no es válida.`);
      }
      let stockId = detalle.stock_id as string | null;
      const esCentralDestino = detalle.es_central_destino === true;
      if (!stockId && esCentralDestino && detalle.producto_id) {
        const { rows: creadoRows } = await client.query(
          `INSERT INTO public.producto_sucursal (producto_id, sucursal_id, habilitado)
           VALUES ($1, $2, TRUE)
           ON CONFLICT (producto_id, sucursal_id)
           DO UPDATE SET deleted_at = NULL, habilitado = TRUE, updated_at = NOW()
           RETURNING id`,
          [detalle.producto_id, sucursalId]
        );
        stockId = creadoRows[0]?.id ?? null;
      }
      if (!stockId) {
        throw new BusinessError(`El producto ${detalle.nombre} no está habilitado en la sucursal de recepción.`);
      }

      let totalConvertidoAReserva = 0;
      if (esCentralDestino) {
        const { rows: asignaciones } = await client.query(
          `SELECT prca.id,
                  prca.pedido_reposicion_detalle_id,
                  prca.cantidad_asignada,
                  prca.cantidad_ingresada,
                  prd.pedido_reposicion_id
           FROM public.pedido_reposicion_compra_asignacion prca
           JOIN public.pedido_reposicion_detalle prd ON prd.id = prca.pedido_reposicion_detalle_id
           JOIN public.pedido_reposicion pr ON pr.id = prd.pedido_reposicion_id
           WHERE prca.operacion_detalle_id = $1
             AND prca.cantidad_ingresada < prca.cantidad_asignada
             AND pr.estado <> 'cancelado'
           ORDER BY pr.fecha ASC, pr.numero ASC, prca.id ASC
           FOR UPDATE OF prca, prd`,
          [detalle.id]
        );
        let restante = cantidad;
        for (const asig of asignaciones) {
          if (restante <= 0) break;
          const pendienteAsig = Number(asig.cantidad_asignada) - Number(asig.cantidad_ingresada);
          const delta = Math.min(restante, pendienteAsig);
          if (delta <= 0) continue;

          await client.query(
            `UPDATE public.pedido_reposicion_compra_asignacion
             SET cantidad_ingresada = cantidad_ingresada + $1
             WHERE id = $2`,
            [delta, asig.id]
          );
          await client.query(
            `UPDATE public.pedido_reposicion_detalle
             SET cantidad_en_compra = GREATEST(0, cantidad_en_compra - $1),
                 cantidad_asignada  = LEAST(cantidad, cantidad_asignada + $1)
             WHERE id = $2`,
            [delta, asig.pedido_reposicion_detalle_id]
          );
          restante -= delta;
          totalConvertidoAReserva += delta;
          pedidosConvertidosEnCentral.add(asig.pedido_reposicion_id as string);
        }
      }

      const excedenteDisponible = cantidad - totalConvertidoAReserva;
      const stock = totalConvertidoAReserva > 0
        ? await client.query(
            `UPDATE public.producto_sucursal
             SET cantidad_disponible = cantidad_disponible + $2,
                 cantidad_reservada  = cantidad_reservada + $3,
                 updated_at = NOW()
             WHERE id = $1 AND deleted_at IS NULL RETURNING id`,
            [stockId, excedenteDisponible, totalConvertidoAReserva]
          )
        : await client.query(
            `UPDATE public.producto_sucursal
             SET cantidad_disponible = cantidad_disponible + $2, updated_at = NOW()
             WHERE id = $1 AND deleted_at IS NULL RETURNING id`,
            [stockId, cantidad]
          );
      if (!stock.rows[0]) throw new ConflictError('El producto dejó de estar habilitado en la sucursal.');
      await client.query(
        `UPDATE public.operacion_detalle
         SET cantidad_impactada_stock = cantidad_impactada_stock + $2, ultima_modificacion_stock_at = NOW()
         WHERE id = $1`,
        [detalle.id, cantidad]
      );
      const recepcion = await client.query(
        `INSERT INTO public.compra_recepcion
           (operacion_detalle_id, producto_sucursal_id, usuario_id, cantidad, pedido_reposicion_id, solicitud_id, solicitud_firma)
         VALUES ($1, $2, $3, $4, (
           SELECT pedido_reposicion_id FROM public.pedido_reposicion_detalle
           WHERE pedido_reposicion_id = $5 AND producto_sucursal_id = $2
         ), $6, $7)
         RETURNING pedido_reposicion_id`,
        [detalle.id, stockId, alcance.usuarioId, cantidad, pedidoId ?? null, solicitudId ?? null, firma]
      );
      if (recepcion.rows[0].pedido_reposicion_id) {
        lineasAplicadasAlPedido++;
        await client.query(
          `UPDATE public.pedido_reposicion_detalle
           SET cantidad_recibida  = LEAST(cantidad, cantidad_recibida + $1),
               cantidad_enviada   = LEAST(cantidad, GREATEST(cantidad_enviada, LEAST(cantidad, cantidad_recibida + $1))),
               cantidad_asignada  = LEAST(cantidad, GREATEST(cantidad_asignada, LEAST(cantidad, cantidad_recibida + $1))),
               cantidad_en_compra = LEAST(
                 cantidad_en_compra,
                 cantidad - LEAST(cantidad, GREATEST(cantidad_asignada, LEAST(cantidad, cantidad_recibida + $1)))
               ),
               estado_compras = CASE
                 WHEN LEAST(cantidad, GREATEST(cantidad_asignada, LEAST(cantidad, cantidad_recibida + $1))) >= cantidad
                   THEN 'procesado_compra'
                 ELSE 'procesado_parcial'
               END,
               procesado_compras_at = CASE
                 WHEN LEAST(cantidad, GREATEST(cantidad_asignada, LEAST(cantidad, cantidad_recibida + $1))) >= cantidad
                   THEN COALESCE(procesado_compras_at, NOW())
                 ELSE procesado_compras_at
               END
           WHERE pedido_reposicion_id = $2 AND producto_sucursal_id = $3`,
          [cantidad, pedidoId, stockId]
        );
      }
    }

    for (const pid of pedidosConvertidosEnCentral) {
      await recalcularCabeceraPedidoEnTx(client, pid);
    }

    if (pedidoId) {
      if (!lineasAplicadasAlPedido) throw new BusinessError('La recepción debe incluir al menos un producto de ese pedido de reposición.');
      await this.actualizarEstadoPedido(client, pedidoId);
    }
    await this.marcarImpacto(client, id);
    return detalles.map((detalle) => ({ nombre: detalle.nombre, cantidad: cantidades.get(detalle.id) }));
  }

  /**
   * Regla de negocio: el precio de venta no puede quedar por debajo del margen
   * mínimo de utilidad configurado para el producto en esa sucursal.
   *
   *   precio_unit_ars >= costo_reposicion * (1 + margen_minimo / 100)
   *
   * Si el producto no tiene costo de reposición o margen mínimo cargados, no se
   * puede calcular el piso y el ítem no se valida.
   */
  private async validarMargenMinimo(
    client: PoolClient,
    items: OperacionItemInput[],
    tenantId: string,
    sucursalId: string,
    version: string | undefined,
    contexto: Awaited<ReturnType<CotizacionRepository['obtenerPorSucursal']>>
  ) {
    for (const item of items) {
      const { rows } = await client.query(
        `SELECT ps.costo_efectivo_ars AS costo_reposicion, ps.costo_efectivo_usd AS costo_reposicion_usd,
                ps.moneda_costo_efectiva AS moneda_costo_reposicion, ps.margen_minimo,
                p.nombre, ps.moneda_precio_efectiva
         FROM public.producto_sucursal_catalogo ps
         JOIN public.producto p ON p.id = ps.producto_id
         WHERE ps.id = $1 AND ps.sucursal_id = $2 AND p.tenant_id = $3`,
        [item.producto_sucursal_id, sucursalId, tenantId]
      );
      const fila = rows[0];
      if (!fila) throw new BusinessError('Cada producto de la venta debe pertenecer a la sucursal seleccionada.');

      if ((fila.moneda_precio_efectiva === 'USD' || fila.moneda_costo_reposicion === 'USD') && version === undefined) {
        throw new CatalogoError('La venta usa un precio vinculado a USD. Confirmá la cotización del catálogo antes de registrarla.', 'COTIZACION_REQUERIDA', 409);
      }

      const costoArs = costoArsVigente(fila.moneda_costo_reposicion, fila.costo_reposicion, fila.costo_reposicion_usd, contexto);
      const costo = costoArs !== null ? Number(costoArs) : null;
      const margen = fila.margen_minimo !== null ? Number(fila.margen_minimo) : null;
      const precioMinimo = calcularPrecioMinimo(costo, margen);
      if (precioMinimo === null) continue;

      const precio = item.precio_unit_ars !== null && item.precio_unit_ars !== undefined
        ? Number(item.precio_unit_ars)
        : null;
      if (precio === null) continue;

      // Tolerancia de un centavo para no rechazar por redondeo.
      if (precio < precioMinimo - 0.01) {
        throw new BusinessError(
          `El precio de "${fila.nombre}" ($${precio.toFixed(2)}) está por debajo del margen mínimo ` +
          `del ${margen}%. El precio mínimo permitido es $${precioMinimo.toFixed(2)}.`
        );
      }
    }
  }

  private esCredito(data: OperacionCrearData) {
    return data.tipo === 'Venta' || data.movimiento?.tipo === 'ingreso';
  }

  private async siguienteNumero(client: PoolClient, tenantId: string, serie: 'CP' | 'REM') {
    const { rows: [fila] } = await client.query<{ numero: string }>(
      'SELECT public.siguiente_numero_operacion($1, $2)::text AS numero', [tenantId, serie]
    );
    return `${serie}-${fila.numero.padStart(6, '0')}`;
  }

  private async documentar(
    client: PoolClient, tenantId: string, id: string, actor: string | null | undefined,
    sucursal: string | null | undefined,
    clase: 'RECEPCION' | 'ENTREGA' | 'DESPACHO' | 'INGRESO_TRASLADO' | 'PAGO' | 'COBRO' | 'AJUSTE_STOCK',
    lineas: object[], fecha?: string
  ) {
    const numero = await this.siguienteNumero(client, tenantId, clase === 'PAGO' || clase === 'COBRO' ? 'CP' : 'REM');
    await client.query(
      `INSERT INTO public.operacion_documento(operacion_id, usuario_id, sucursal_id, numero, clase, fecha, lineas)
       VALUES ($1, $2, $3, $4, $5, COALESCE($6, NOW()), $7)`,
      [id, actor ?? null, sucursal ?? null, numero, clase, fecha ?? null, JSON.stringify(lineas)]
    );
  }

  private async documentarPago(
    client: PoolClient, tenantId: string, id: string, actor: string | null | undefined,
    sucursal: string | null | undefined, cuentas: CuentaRepartoResuelta[],
    clase: 'PAGO' | 'COBRO', fecha?: string, observacion?: string | null,
    datos?: RegistrarPagoData['cuentas']
  ) {
    const { rows } = await client.query<{ id: string; nombre: string }>(
      'SELECT id, nombre FROM public.cuenta_financiera WHERE tenant_id = $1 AND id = ANY($2::uuid[])',
      [tenantId, cuentas.map((cuenta) => cuenta.cuenta_financiera_id)]
    );
    const nombres = new Map(rows.map(({ id, nombre }) => [id, nombre]));
    await this.documentar(client, tenantId, id, actor, sucursal, clase, cuentas.map((cuenta, indice) => ({
      nombre: nombres.get(cuenta.cuenta_financiera_id),
      monto: cuenta.monto_ars,
      motivo: datos?.[indice]?.observacion ?? observacion,
      fecha: datos?.[indice]?.fecha_efectiva ?? fecha,
    })), fecha ?? datos?.[0]?.fecha_efectiva);
  }

  private async actualizarCostoCompra(client: PoolClient, tenantId: string, items: OperacionItemInput[]) {
    const costos = new Map<string, { moneda: 'ARS' | 'USD'; valor: number }>();
    for (const item of items) {
      const moneda = item.costo_unit_ars == null ? 'USD' : 'ARS';
      const valor = moneda === 'ARS' ? item.costo_unit_ars : item.costo_unit_usd;
      if (valor == null) continue;
      if (!Number.isFinite(valor) || valor < 0) throw new BusinessError('El costo de reposición debe ser un número mayor o igual a cero.');
      const previo = costos.get(item.producto_id!);
      if (previo && (previo.valor !== valor || previo.moneda !== moneda)) {
        throw new BusinessError('Un producto debe tener el mismo costo unitario en toda la compra.');
      }
      costos.set(item.producto_id!, { moneda, valor });
    }
    for (const [productoId, { moneda, valor }] of [...costos].sort(([a], [b]) => a.localeCompare(b))) {
      await client.query(
        `UPDATE public.producto
         SET moneda_costo_reposicion_base = $3, costo_reposicion_base = $4,
             costo_reposicion_base_usd = $5, updated_at = NOW()
         WHERE id = $1 AND tenant_id = $2
           AND (moneda_costo_reposicion_base, costo_reposicion_base, costo_reposicion_base_usd)
               IS DISTINCT FROM ($3::text, $4::numeric, $5::numeric)`,
        [productoId, tenantId, moneda, moneda === 'ARS' ? valor : null, moneda === 'USD' ? valor : null]
      );
    }
  }

  private async validarProductosSucursal(client: PoolClient, tenantId: string, sucursalId: string, items: OperacionItemInput[]) {
    const ids = [...new Set(items.map((item) => item.producto_sucursal_id))];
    const { rows } = await client.query(
      `SELECT ps.id FROM public.producto_sucursal ps JOIN public.producto p ON p.id = ps.producto_id
       WHERE ps.id = ANY($1::uuid[]) AND ps.sucursal_id = $2 AND p.tenant_id = $3
         AND ps.deleted_at IS NULL AND ps.habilitado`,
      [ids, sucursalId, tenantId]
    );
    if (rows.length !== ids.length) throw new BusinessError('Los productos deben estar habilitados en la sucursal seleccionada.');
  }

  private async moverStock(client: PoolClient, items: OperacionItemInput[], signo: 1 | -1) {
    const cantidades = new Map<string, number>();
    for (const item of items) {
      const stockId = item.producto_sucursal_id!;
      cantidades.set(stockId, (cantidades.get(stockId) ?? 0) + item.cantidad);
    }
    if (!cantidades.size) return [];
    const { rows: stocks } = await client.query(
      `SELECT ps.id, ps.cantidad_disponible, p.nombre AS producto_nombre
       FROM public.producto_sucursal ps JOIN public.producto p ON p.id = ps.producto_id
       WHERE ps.id = ANY($1::uuid[]) AND ps.deleted_at IS NULL AND ps.habilitado
       ORDER BY ps.id FOR UPDATE OF ps`,
      [[...cantidades.keys()]]
    );
    if (stocks.length !== cantidades.size) throw new ConflictError('Alguno de los productos dejó de estar disponible en la sucursal.');
    for (const stock of stocks) {
      const cantidad = cantidades.get(stock.id)!;
      if (signo < 0 && Number(stock.cantidad_disponible) < cantidad) {
        throw new CatalogoError(
          `Stock insuficiente para ${stock.producto_nombre}: hay ${stock.cantidad_disponible} y se solicitan ${cantidad}.`,
          'STOCK_INSUFICIENTE', 409
        );
      }
    }
    for (const stock of stocks) {
      await client.query(
        `UPDATE public.producto_sucursal SET cantidad_disponible = cantidad_disponible + $1, updated_at = NOW()
         WHERE id = $2`,
        [signo * cantidades.get(stock.id)!, stock.id]
      );
    }
    return stocks.map((stock) => ({ nombre: stock.producto_nombre as string, cantidad: signo * cantidades.get(stock.id)! }));
  }

  async destinosTraslado(tenantId: string) {
    const { rows } = await pool.query(
      'SELECT id, nombre FROM public.sucursal WHERE tenant_id = $1 AND activo ORDER BY nombre',
      [tenantId]
    );
    return rows;
  }

  private async validarDestinoTraslado(client: PoolClient, tenantId: string, data: OperacionCrearData) {
    const destino = data.traslado!.sucursal_destino_id;
    const { rows } = await client.query(
      'SELECT id FROM public.sucursal WHERE tenant_id = $1 AND id = $2 AND activo', [tenantId, destino]
    );
    if (!rows.length || destino === data.sucursal_id) throw new BusinessError('Elegí una sucursal destino válida.');
    await this.itemsDestinoTraslado(client, destino, data.items ?? []);
    const pedidoId = data.traslado?.pedido_reposicion_id;
    if (pedidoId) {
      const { rows: lineas } = await client.query(
        `SELECT 1
         FROM public.pedido_reposicion pr
         JOIN public.pedido_reposicion_detalle prd ON prd.pedido_reposicion_id = pr.id
         JOIN public.producto_sucursal ps ON ps.id = prd.producto_sucursal_id
         JOIN public.producto_sucursal origen ON origen.producto_id = ps.producto_id
         WHERE pr.id = $1 AND pr.tenant_id = $2 AND pr.sucursal_id = $3
           AND pr.estado NOT IN ('recibido', 'completado', 'cancelado') AND origen.id = ANY($4::uuid[])
         LIMIT 1`,
        [pedidoId, tenantId, destino, data.items?.map((item) => item.producto_sucursal_id)]
      );
      if (!lineas.length) throw new BusinessError('El traslado debe incluir productos de un pedido abierto en el destino.');
    }
    if (Number(data.traslado?.costo_flete_ars ?? 0) > 0 && !data.cuentas?.length) {
      throw new BusinessError('Elegí al menos una cuenta para el flete.');
    }
  }

  private async itemsDestinoTraslado(client: PoolClient, destino: string, items: OperacionItemInput[]) {
    const { rows } = await client.query<{ origen_id: string; destino_id: string }>(
      `SELECT origen.id AS origen_id, destino.id AS destino_id
       FROM public.producto_sucursal origen JOIN public.producto_sucursal destino ON destino.producto_id = origen.producto_id
       WHERE origen.id = ANY($1::uuid[]) AND destino.sucursal_id = $2 AND destino.deleted_at IS NULL AND destino.habilitado`,
      [items.map((item) => item.producto_sucursal_id), destino]
    );
    const destinos = new Map(rows.map((fila) => [fila.origen_id, fila.destino_id]));
    return items.map((item) => {
      const stockId = destinos.get(item.producto_sucursal_id!);
      if (!stockId) throw new BusinessError('Los productos del traslado deben estar habilitados en destino.');
      return { ...item, producto_sucursal_id: stockId };
    });
  }

  async confirmarTraslado(tenantId: string, id: string, alcance: SucursalAlcance, accion: 'despachar' | 'recibir') {
    await withTransaction(async (client) => {
      const { rows: [traslado] } = await client.query(
        `SELECT t.*, us.sucursal_id, o.cancelled_at
         FROM public.operacion o JOIN public.traslado t ON t.operacion_id = o.id
         JOIN public.usuario_sucursal us ON us.id = o.usuario_sucursal_id
         WHERE o.tenant_id = $1 AND o.id = $2 FOR UPDATE OF o, t`,
        [tenantId, id]
      );
      if (!traslado) throw new CatalogoError('Traslado no disponible.', 'RECURSO_NO_DISPONIBLE', 404);
      const despacho = accion === 'despachar';
      const sucursal = despacho ? traslado.sucursal_id : traslado.sucursal_destino_id;
      exigirSucursal(alcance, sucursal, true);
      if (traslado.cancelled_at) throw new ConflictError('El traslado está cancelado.');
      if (despacho && traslado.etapa !== 'PENDIENTE_DESPACHO') return;
      if (!despacho && traslado.etapa === 'RECIBIDO') return;
      if (!despacho && traslado.etapa !== 'EN_TRANSITO') throw new ConflictError('Primero hay que despachar el traslado.');
      if (traslado.pedido_reposicion_id) {
        await client.query('SELECT id FROM public.pedido_reposicion WHERE id = $1 FOR UPDATE', [traslado.pedido_reposicion_id]);
      }

      if (!despacho) {
        const { rows: [remitoReposicion] } = await client.query<{ id: string; pedido_reposicion_id: string }>(
          'SELECT id, pedido_reposicion_id FROM public.pedido_reposicion_remito WHERE traslado_operacion_id = $1 FOR UPDATE',
          [id]
        );
        if (remitoReposicion) {
          const { rows: remitoLineas } = await client.query<{
            id: string;
            pedido_reposicion_detalle_id: string;
            operacion_detalle_id: string;
            cantidad_enviada: number;
            cantidad_recibida: number;
            producto_sucursal_id: string;
          }>(
            `SELECT prrd.id,
                    prrd.pedido_reposicion_detalle_id,
                    prrd.operacion_detalle_id,
                    prrd.cantidad_enviada,
                    prrd.cantidad_recibida,
                    prd.producto_sucursal_id
             FROM public.pedido_reposicion_remito_detalle prrd
             JOIN public.pedido_reposicion_detalle prd ON prd.id = prrd.pedido_reposicion_detalle_id
             WHERE prrd.remito_id = $1
             ORDER BY prrd.id
             FOR UPDATE OF prrd, prd`,
            [remitoReposicion.id]
          );
          const pendientes = remitoLineas
            .map((linea) => ({
              ...linea,
              pendiente: Math.max(0, Number(linea.cantidad_enviada) - Number(linea.cantidad_recibida)),
            }))
            .filter((linea) => linea.pendiente > 0);
          if (pendientes.length > 0) {
            const lineasDoc = await this.moverStock(
              client,
              pendientes.map((linea) => ({
                producto_sucursal_id: linea.producto_sucursal_id,
                cantidad: linea.pendiente,
              })),
              1
            );
            for (const linea of pendientes) {
              await client.query(
                'UPDATE public.pedido_reposicion_remito_detalle SET cantidad_recibida = cantidad_enviada WHERE id = $1',
                [linea.id]
              );
              await client.query(
                `UPDATE public.operacion_detalle
                 SET cantidad_impactada_stock = cantidad_impactada_stock + $1,
                     ultima_modificacion_stock_at = NOW()
                 WHERE id = $2`,
                [linea.pendiente, linea.operacion_detalle_id]
              );
              await client.query(
                `UPDATE public.pedido_reposicion_detalle
                 SET cantidad_recibida = LEAST(cantidad, cantidad_recibida + $1)
                 WHERE id = $2`,
                [linea.pendiente, linea.pedido_reposicion_detalle_id]
              );
            }
            await this.documentar(client, tenantId, id, alcance.usuarioId, sucursal, 'INGRESO_TRASLADO', lineasDoc);
          }
          await client.query(
            'UPDATE public.traslado SET etapa = $2, flete_pendiente = NULL WHERE operacion_id = $1',
            [id, 'RECIBIDO']
          );
          await this.marcarImpacto(client, id);
          await recalcularCabeceraPedidoEnTx(client, remitoReposicion.pedido_reposicion_id);
          return;
        }
      }

      const { rows: items } = await client.query<OperacionItemInput>(
        'SELECT producto_sucursal_id, cantidad FROM public.operacion_detalle WHERE operacion_id = $1', [id]
      );
      const destinoItems = await this.itemsDestinoTraslado(client, traslado.sucursal_destino_id, items);
      const lineas = await this.moverStock(client, despacho ? items : destinoItems, despacho ? -1 : 1);
      const cuentas: CuentaRepartoResuelta[] = traslado.flete_pendiente ?? [];
      if (despacho && cuentas.length) {
        await this.ajustarSaldos(client, cuentas, 'debito');
        await this.insertCuentas(client, id, cuentas, undefined, 'Flete');
        await this.documentarPago(client, tenantId, id, alcance.usuarioId, sucursal, cuentas, 'PAGO', undefined, 'Flete');
      }
      await this.documentar(client, tenantId, id, alcance.usuarioId, sucursal, despacho ? 'DESPACHO' : 'INGRESO_TRASLADO', lineas);
      await client.query(
        'UPDATE public.traslado SET etapa = $2, flete_pendiente = NULL WHERE operacion_id = $1',
        [id, despacho ? 'EN_TRANSITO' : 'RECIBIDO']
      );
      await this.marcarImpacto(client, id);
      if (!despacho && traslado.pedido_reposicion_id) {
        for (const item of destinoItems) {
          await client.query(
            `UPDATE public.pedido_reposicion_detalle
             SET cantidad_recibida  = LEAST(cantidad, cantidad_recibida + $1),
                 cantidad_enviada   = LEAST(cantidad, GREATEST(cantidad_enviada, LEAST(cantidad, cantidad_recibida + $1))),
                 cantidad_asignada  = LEAST(cantidad, GREATEST(cantidad_asignada, LEAST(cantidad, cantidad_recibida + $1))),
                 cantidad_en_compra = LEAST(
                   cantidad_en_compra,
                   cantidad - LEAST(cantidad, GREATEST(cantidad_asignada, LEAST(cantidad, cantidad_recibida + $1)))
                 ),
                 estado_compras = CASE
                   WHEN LEAST(cantidad, GREATEST(cantidad_asignada, LEAST(cantidad, cantidad_recibida + $1))) >= cantidad
                     THEN 'procesado_stock'
                   ELSE 'procesado_parcial'
                 END
             WHERE pedido_reposicion_id = $2 AND producto_sucursal_id = $3`,
            [item.cantidad, traslado.pedido_reposicion_id, item.producto_sucursal_id]
          );
        }
        await this.actualizarEstadoPedido(client, traslado.pedido_reposicion_id);
      }
    });
    return this.findById(tenantId, id, alcance);
  }

  private async revertirAsignacionesCompraCancelada(client: PoolClient, operacionId: string) {
    const { rows: asignaciones } = await client.query<{
      id: string;
      pedido_reposicion_detalle_id: string;
      cantidad_asignada: number;
      pedido_reposicion_id: string;
      cantidad: number;
      linea_asignada: number;
      linea_en_compra: number;
      estado_compras: 'pendiente' | 'procesado_stock' | 'procesado_compra' | 'procesado_parcial';
    }>(
      `SELECT prca.id,
              prca.pedido_reposicion_detalle_id,
              prca.cantidad_asignada,
              prd.pedido_reposicion_id,
              prd.cantidad,
              prd.cantidad_asignada AS linea_asignada,
              prd.cantidad_en_compra AS linea_en_compra,
              prd.estado_compras
       FROM public.pedido_reposicion_compra_asignacion prca
       JOIN public.operacion_detalle od ON od.id = prca.operacion_detalle_id
       JOIN public.pedido_reposicion_detalle prd ON prd.id = prca.pedido_reposicion_detalle_id
       WHERE od.operacion_id = $1
       ORDER BY prd.id
       FOR UPDATE OF prca, prd`,
      [operacionId]
    );
    if (asignaciones.length === 0) return;

    const pedidosAfectados = new Set<string>();
    for (const fila of asignaciones) {
      const nuevoEnCompra = Math.max(0, Number(fila.linea_en_compra) - Number(fila.cantidad_asignada));
      const nuevoEstadoCompras = calcularEstadoComprasLinea(
        Number(fila.cantidad),
        Number(fila.linea_asignada),
        nuevoEnCompra,
        'liberacion',
        fila.estado_compras
      );
      await client.query(
        `UPDATE public.pedido_reposicion_detalle
         SET cantidad_en_compra = $1,
             estado_compras = $2,
             procesado_compras_at = CASE WHEN $2 IN ('procesado_stock', 'procesado_compra') THEN procesado_compras_at ELSE NULL END
         WHERE id = $3`,
        [nuevoEnCompra, nuevoEstadoCompras, fila.pedido_reposicion_detalle_id]
      );
      pedidosAfectados.add(fila.pedido_reposicion_id);
    }

    await client.query(
      `DELETE FROM public.pedido_reposicion_compra_asignacion
       WHERE operacion_detalle_id IN (
         SELECT id FROM public.operacion_detalle WHERE operacion_id = $1
       )`,
      [operacionId]
    );
    await client.query(
      'DELETE FROM public.pedido_reposicion_compra WHERE compra_operacion_id = $1',
      [operacionId]
    );

    for (const pedidoId of pedidosAfectados) {
      await recalcularCabeceraPedidoEnTx(client, pedidoId);
    }
  }

  private async actualizarEstadoPedido(client: PoolClient, pedidoId: string) {
    await recalcularCabeceraPedidoEnTx(client, pedidoId);
  }

  private async ajustarSaldos(
    client: PoolClient,
    cuentas: Array<Pick<CuentaRepartoResuelta, 'cuenta_financiera_id' | 'monto_ars'>>,
    direccion: 'debito' | 'credito'
  ) {
    const montos = new Map<string, number>();
    for (const cuenta of cuentas) {
      const id = cuenta.cuenta_financiera_id;
      montos.set(id, redondearMonto((montos.get(id) ?? 0) + cuenta.monto_ars));
    }
    for (const [id, monto] of [...montos].sort(([a], [b]) => a.localeCompare(b))) {
      const delta = direccion === 'debito' ? -monto : monto;
      const { rows } = await client.query(
        `UPDATE public.cuenta_financiera
         SET saldo_actual = saldo_actual + $1, updated_at = NOW()
         WHERE id = $2 AND activa AND ($1::numeric >= 0 OR saldo_actual + $1 >= 0)
         RETURNING id`,
        [delta, id]
      );
      if (!rows.length) {
        const cuenta = await client.query('SELECT nombre, activa FROM public.cuenta_financiera WHERE id = $1', [id]);
        const nombre = cuenta.rows[0]?.nombre;
        if (!cuenta.rows[0]?.activa) throw new CatalogoError('La cuenta financiera dejó de estar habilitada.', 'CUENTA_INACTIVA', 409);
        throw new CatalogoError(`Saldo insuficiente en la cuenta ${nombre}.`, 'SALDO_INSUFICIENTE', 409);
      }
    }
  }
}
