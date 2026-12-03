import { pool } from '../config/db';
import { getLimitSentinel, sliceWithHasMore } from '../utils/pagination';
import { buildMultiOrderByClause, parseSortParam } from '../utils/sorting';
import { withTransaction } from '../utils/db-transaction';
import { BusinessError } from '../utils/errors';
import { SucursalAlcance, exigirSucursal } from '../services/sucursal-alcance.service';

export interface PedidoReposicionItemInput {
  producto_sucursal_id: string;
  cantidad: number;
}

export interface PedidoReposicionCrearData {
  sucursal_id?: string;
  proveedor_id?: string | null;
  items: PedidoReposicionItemInput[];
  origen?: string;
}

export interface PedidoReposicionFiltros {
  producto?: string;
  sucursal?: string;
  proveedor?: string;
  estado?: string;
  usuario?: string;
}

const SORTABLE_COLUMNS: Record<string, string> = {
  producto: 'producto_nombre',
  sucursal: 's.nombre',
  proveedor: 'pv.nombre',
  estado: 'pr.estado',
  usuario: 'u.nombre',
  cantidad: 'cantidad',
  fecha: 'pr.fecha',
};

const ITEMS_AGG_SQL = `
  COALESCE((
    SELECT json_agg(
      json_build_object(
        'id', prd.id,
        'producto_sucursal_id', prd.producto_sucursal_id,
        'producto_id', p.id,
        'producto_codigo', p.codigo,
        'producto_nombre', p.nombre,
        'cantidad', prd.cantidad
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
    SELECT COUNT(DISTINCT o.id)::integer
    FROM public.compra_recepcion cr
    JOIN public.operacion_detalle od ON od.id = cr.operacion_detalle_id
    JOIN public.operacion o ON o.id = od.operacion_id
    WHERE cr.pedido_reposicion_id = pr.id
      AND o.cancelled_at IS NULL
  ) AS compras_count
`;

export class PedidoReposicionRepository {
  async resolverSucursalDeItems(
    tenantId: string,
    items: PedidoReposicionItemInput[],
    sucursalIdEsperada?: string
  ): Promise<string | null> {
    const ids = [...new Set(items.map((item) => item.producto_sucursal_id))];
    if (ids.length === 0) return null;

    const { rows } = await pool.query(
      `SELECT ps.id, ps.sucursal_id
       FROM public.producto_sucursal ps
       JOIN public.producto p ON p.id = ps.producto_id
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
    return sucursalId;
  }

  async findAll(tenantId: string, sucursalId?: string, sucursalIds?: string[]) {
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
      WHERE pr.tenant_id = $1 ${sucursalClause} ${alcanceClause}
      ORDER BY pr.fecha DESC
    `;
    const { rows } = await pool.query(query, params);
    return rows;
  }

  async findPaginated(tenantId: string, limit: number, offset: number, sucursalId?: string, sucursalIds?: string[]) {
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
       ORDER BY pr.fecha DESC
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
    filtros?: PedidoReposicionFiltros,
    sortBy?: string,
    sortDir?: string,
    sucursalIds?: string[]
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
      filterClauses.push(`EXISTS (
        SELECT 1
        FROM public.pedido_reposicion_detalle prd
        JOIN public.producto_sucursal ps ON ps.id = prd.producto_sucursal_id
        JOIN public.producto p ON p.id = ps.producto_id
        WHERE prd.pedido_reposicion_id = pr.id
          AND (p.nombre ILIKE $${params.length} OR p.codigo ILIKE $${params.length})
      )`);
    }
    if (filtros?.sucursal) {
      params.push(filtros.sucursal);
      filterClauses.push(`s.nombre = $${params.length}`);
    }
    if (filtros?.proveedor) {
      params.push(filtros.proveedor);
      filterClauses.push(`pv.nombre = $${params.length}`);
    }
    if (filtros?.estado) {
      params.push(filtros.estado);
      filterClauses.push(`pr.estado = $${params.length}`);
    }
    if (filtros?.usuario) {
      params.push(`%${filtros.usuario}%`);
      filterClauses.push(`u.nombre ILIKE $${params.length}`);
    }
    const filtersSql = filterClauses.length ? `AND ${filterClauses.join(' AND ')}` : '';

    const orderBy = buildMultiOrderByClause(parseSortParam(sortBy, sortDir), SORTABLE_COLUMNS, 'pr.fecha DESC');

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
      items: dataResult.rows,
      total: Number(countResult.rows[0].count),
    };
  }

  async findById(tenantId: string, id: string, alcance?: SucursalAlcance) {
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
    if (alcance) {
      exigirSucursal(alcance, pedido.sucursal_id as string);
    }

    const [{ rows: items }, { rows: compras }, { rows: traslados }] = await Promise.all([
      pool.query(
        `SELECT prd.id,
                prd.pedido_reposicion_id,
                prd.producto_sucursal_id,
                prd.cantidad,
                p.id     AS producto_id,
                p.codigo AS producto_codigo,
                p.nombre AS producto_nombre,
                p.marca  AS producto_marca,
                p.modelo AS producto_modelo,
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
      pool.query(
        `SELECT DISTINCT o.id,
                o.fecha,
                o.estado_financiero,
                o.cancelled_at,
                c.total_ars,
                c.numero_remito,
                c.numero_factura,
                pv.nombre AS proveedor_nombre
         FROM public.compra_recepcion cr
         JOIN public.operacion_detalle od ON od.id = cr.operacion_detalle_id
         JOIN public.operacion o ON o.id = od.operacion_id
         JOIN public.compra c ON c.operacion_id = o.id
         JOIN public.proveedor pv ON pv.id = c.proveedor_id
         WHERE cr.pedido_reposicion_id = $1
         ORDER BY o.fecha DESC`,
        [id]
      ),
      pool.query(
        `SELECT o.id, o.numero, t.etapa, s.nombre AS origen, o.cancelled_at IS NOT NULL AS cancelado
         FROM public.traslado t
         JOIN public.operacion o ON o.id = t.operacion_id AND o.tenant_id = $2
         JOIN public.usuario_sucursal us ON us.id = o.usuario_sucursal_id
         JOIN public.sucursal s ON s.id = us.sucursal_id
         WHERE t.pedido_reposicion_id = $1 ORDER BY o.fecha DESC`, [id, tenantId]
      ),
    ]);

    return {
      ...pedido,
      traslados,
      items: items.map((item) => ({
        ...item,
        cantidad: Number(item.cantidad),
        cantidad_comprada: Number(item.cantidad_comprada ?? 0),
        cantidad_pendiente: Math.max(0, Number(item.cantidad) - Number(item.cantidad_comprada ?? 0) - Number(item.cantidad_trasladada ?? 0)),
        costo_reposicion_ars: item.costo_reposicion_ars !== null && item.costo_reposicion_ars !== undefined
          ? Number(item.costo_reposicion_ars)
          : null,
      })),
      compras,
    };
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

  async insert(tenantId: string, usuarioId: string, sucursalId: string, data: PedidoReposicionCrearData) {
    const id = await withTransaction(async (client) => {
      const primerItem = data.items[0];
      const { rows } = await client.query(
        `INSERT INTO public.pedido_reposicion (tenant_id, sucursal_id, producto_sucursal_id, usuario_id, proveedor_id, cantidad, origen)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING id`,
        [
          tenantId,
          sucursalId,
          primerItem?.producto_sucursal_id ?? null,
          usuarioId,
          data.proveedor_id ?? null,
          primerItem?.cantidad ?? null,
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

    return this.findById(tenantId, id);
  }
}
