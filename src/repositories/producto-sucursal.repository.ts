import { pool } from '../config/db';
import { PoolClient } from 'pg';
import { Moneda, PrecioInput } from '../utils/moneda';
import { withTransaction } from '../utils/db-transaction';
import { BusinessError } from '../utils/errors';
import { getLimitSentinel, sliceWithHasMore } from '../utils/pagination';
import { buildMultiOrderByClause, parseSortParam } from '../utils/sorting';

const JOIN_QUERY = `
  SELECT ps.*,
         p.codigo          AS producto_codigo,
         p.nombre          AS producto_nombre,
         p.marca           AS producto_marca,
         p.modelo          AS producto_modelo,
         p.imagen_url      AS producto_imagen_url,
         p.subtipo_id      AS producto_subtipo_id,
         p.activo          AS producto_activo,
         p.precio_base_ars_resuelto AS producto_precio_base,
         p.precio_resuelto AS producto_precio_resuelto,
         p.costo_reposicion_base_ars_resuelto AS producto_costo_reposicion_base,
         p.costo_reposicion_base_resuelto AS producto_costo_reposicion_resuelto,
         p.descuento_base  AS producto_descuento_base,
         s.nombre          AS sucursal_nombre
  FROM public.producto_sucursal_catalogo ps
  JOIN public.producto_catalogo p ON p.id = ps.producto_id
  JOIN public.sucursal  s ON s.id = ps.sucursal_id
`;

export interface ProductoSucursalFiltros {
  codigo?: string;
  nombre?: string;
  marca?: string;
  modelo?: string;
  subtipo?: string;
  sucursal?: string;
  estado?: string;
}

const SORTABLE_COLUMNS: Record<string, string> = {
  codigo: 'p.codigo',
  nombre: 'p.nombre',
  marca: 'p.marca',
  modelo: 'p.modelo',
  subtipo: 'sub.nombre',
  sucursal: 's.nombre',
  estado: 'ps.habilitado',
  cantidadDisponible: 'ps.cantidad_disponible',
  cantidadReservada: 'ps.cantidad_reservada',
  stockMinimo: 'ps.stock_minimo',
  costoReposicion: 'ps.costo_reposicion_ars_resuelto',
  precioVentaArs: 'ps.precio_venta_ars_resuelto',
  precioVentaUsd: 'ps.precio_venta_usd_resuelto',
  precioArs: 'ps.precio_venta_ars_resuelto',
  precioUsd: 'ps.precio_venta_usd_resuelto',
};

export interface ProductoSucursalData {
  producto_id: string;
  sucursal_id: string;
  costo?: PrecioInput | null;
  costo_reposicion?: number | string | null;
  costo_reposicion_usd?: string | null;
  moneda_costo_reposicion?: Moneda;
  precio?: PrecioInput | null;
  precio_venta_ars?: number | string | null;
  precio_venta_usd?: number | string | null;
  moneda_precio_venta?: Moneda;
  precio_referencia_confirmada?: boolean;
  iva?: number | null;
  margen_minimo?: number | null;
  /** Nivel 3 de la cascada de descuentos, topeado por margen_minimo. */
  descuento?: number | null;
  stock_minimo?: number | null;
  habilitado?: boolean;
  /** Corrección manual de stock (solo vía update, no en el alta). */
  cantidad_disponible?: number;
  cantidad_reservada?: number;
}

export class ProductoSucursalRepository {
  async findAll(tenantId: string, operativo = false, sucursalIds?: string[], sucursalId?: string) {
    if (sucursalIds && sucursalIds.length === 0) return [];
    const params: unknown[] = [tenantId];
    const alcanceSql = sucursalIds ? (params.push(sucursalIds), `AND ps.sucursal_id = ANY($${params.length}::uuid[])`) : '';
    const sucursalSql = sucursalId ? (params.push(sucursalId), `AND ps.sucursal_id = $${params.length}`) : '';
    const query = `
      ${JOIN_QUERY}
      WHERE p.tenant_id = $1 AND p.deleted_at IS NULL AND ps.deleted_at IS NULL
      ${alcanceSql} ${sucursalSql}
      ${operativo ? 'AND p.activo = TRUE AND ps.habilitado = TRUE' : ''}
      ORDER BY s.nombre, p.nombre
    `;
    const { rows } = await pool.query(query, params);
    return rows;
  }

  async findPaginated(tenantId: string, limit: number, offset: number, search?: string, sucursalId?: string, operativo = false, sucursalIds?: string[]) {
    if (sucursalIds && sucursalIds.length === 0) return { items: [], hasMore: false };
    const sentinel = getLimitSentinel(limit);
    const params: unknown[] = [tenantId];
    let alcanceClause = '';
    if (sucursalIds) {
      params.push(sucursalIds);
      alcanceClause = `AND ps.sucursal_id = ANY($${params.length}::uuid[])`;
    }
    let searchClause = '';
    if (search) {
      params.push(`%${search}%`);
      const idx = params.length;
      searchClause = `AND (p.nombre ILIKE $${idx} OR p.codigo ILIKE $${idx} OR p.marca ILIKE $${idx} OR p.modelo ILIKE $${idx})`;
    }
    let sucursalClause = '';
    if (sucursalId) {
      params.push(sucursalId);
      const idx = params.length;
      sucursalClause = `AND ps.sucursal_id = $${idx}`;
    }
    params.push(sentinel, offset);
    const limitIndex = params.length - 1;
    const offsetIndex = params.length;
    const { rows } = await pool.query(
      `${JOIN_QUERY}
       WHERE p.tenant_id = $1 AND p.deleted_at IS NULL AND ps.deleted_at IS NULL
       ${alcanceClause} ${operativo ? 'AND p.activo = TRUE AND ps.habilitado = TRUE' : ''} ${searchClause} ${sucursalClause}
       ORDER BY s.nombre, p.nombre
       LIMIT $${limitIndex} OFFSET $${offsetIndex}`,
      params
    );
    return sliceWithHasMore(rows, limit);
  }

  async findPaginatedWithTotal(
    tenantId: string,
    limit: number,
    offset: number,
    search?: string,
    sucursalId?: string,
    filtros?: ProductoSucursalFiltros,
    sortBy?: string,
    sortDir?: string,
    operativo = false,
    sucursalIds?: string[]
  ) {
    if (sucursalIds && sucursalIds.length === 0) return { items: [], total: 0 };
    const params: unknown[] = [tenantId];
    let alcanceClause = '';
    if (sucursalIds) {
      params.push(sucursalIds);
      alcanceClause = `AND ps.sucursal_id = ANY($${params.length}::uuid[])`;
    }
    let searchClause = '';
    if (search) {
      params.push(`%${search}%`);
      const idx = params.length;
      searchClause = `AND (p.nombre ILIKE $${idx} OR p.codigo ILIKE $${idx} OR p.marca ILIKE $${idx} OR p.modelo ILIKE $${idx})`;
    }
    let sucursalClause = '';
    if (sucursalId) {
      params.push(sucursalId);
      const idx = params.length;
      sucursalClause = `AND ps.sucursal_id = $${idx}`;
    }

    const filterClauses: string[] = [];
    if (filtros?.codigo) {
      params.push(`%${filtros.codigo}%`);
      filterClauses.push(`p.codigo ILIKE $${params.length}`);
    }
    if (filtros?.nombre) {
      params.push(`%${filtros.nombre}%`);
      filterClauses.push(`p.nombre ILIKE $${params.length}`);
    }
    if (filtros?.marca) {
      params.push(filtros.marca);
      filterClauses.push(`p.marca = $${params.length}`);
    }
    if (filtros?.modelo) {
      params.push(filtros.modelo);
      filterClauses.push(`p.modelo = $${params.length}`);
    }
    if (filtros?.subtipo) {
      params.push(filtros.subtipo);
      filterClauses.push(`sub.nombre = $${params.length}`);
    }
    if (filtros?.sucursal) {
      params.push(filtros.sucursal);
      filterClauses.push(`s.nombre = $${params.length}`);
    }
    if (filtros?.estado) {
      params.push(filtros.estado === 'Habilitado');
      filterClauses.push(`ps.habilitado = $${params.length}`);
    }
    const filtersSql = filterClauses.length ? `AND ${filterClauses.join(' AND ')}` : '';

    const orderBy = buildMultiOrderByClause(parseSortParam(sortBy, sortDir), SORTABLE_COLUMNS, 's.nombre ASC, p.nombre ASC')
      .split(', ').map((orden) => `${orden} NULLS LAST`).join(', ') + ', ps.id ASC';

    const countQuery = `
      SELECT COUNT(*) FROM public.producto_sucursal ps
      JOIN public.producto p ON p.id = ps.producto_id
      JOIN public.sucursal s ON s.id = ps.sucursal_id
      LEFT JOIN public.subtipo sub ON sub.id = p.subtipo_id
      WHERE p.tenant_id = $1 AND p.deleted_at IS NULL AND ps.deleted_at IS NULL
      ${alcanceClause} ${operativo ? 'AND p.activo = TRUE AND ps.habilitado = TRUE' : ''} ${searchClause} ${sucursalClause} ${filtersSql}
    `;
    const dataParams = [...params, limit, offset];
    const dataQuery = `
      SELECT ps.*,
             p.codigo          AS producto_codigo,
             p.nombre          AS producto_nombre,
             p.marca           AS producto_marca,
             p.modelo          AS producto_modelo,
             p.imagen_url      AS producto_imagen_url,
             p.subtipo_id      AS producto_subtipo_id,
             p.activo          AS producto_activo,
             p.precio_base_ars_resuelto AS producto_precio_base,
             p.precio_resuelto AS producto_precio_resuelto,
             p.costo_reposicion_base_ars_resuelto AS producto_costo_reposicion_base,
             p.costo_reposicion_base_resuelto AS producto_costo_reposicion_resuelto,
             p.descuento_base  AS producto_descuento_base,
             s.nombre          AS sucursal_nombre
      FROM public.producto_sucursal_catalogo ps
      JOIN public.producto_catalogo p ON p.id = ps.producto_id
      JOIN public.sucursal  s ON s.id = ps.sucursal_id
      LEFT JOIN public.subtipo sub ON sub.id = p.subtipo_id
      WHERE p.tenant_id = $1 AND p.deleted_at IS NULL AND ps.deleted_at IS NULL
      ${alcanceClause} ${operativo ? 'AND p.activo = TRUE AND ps.habilitado = TRUE' : ''} ${searchClause} ${sucursalClause} ${filtersSql}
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
    if (sucursalIds && sucursalIds.length === 0) return [];
    const alcance = sucursalIds ? 'AND ps.sucursal_id = ANY($2::uuid[])' : '';
    const params: unknown[] = sucursalIds ? [tenantId, sucursalIds] : [tenantId];
    const columnasPermitidas: Record<string, string> = {
      codigo: 'p.codigo',
      nombre: 'p.nombre',
      marca: 'p.marca',
      modelo: 'p.modelo',
    };

    if (campo === 'subtipo') {
      const { rows } = await pool.query(
        `SELECT DISTINCT sub.nombre AS valor
      FROM public.producto_sucursal_catalogo ps
      JOIN public.producto_catalogo p ON p.id = ps.producto_id
         JOIN public.subtipo sub ON sub.id = p.subtipo_id
         WHERE p.tenant_id = $1 AND p.deleted_at IS NULL AND ps.deleted_at IS NULL AND sub.nombre IS NOT NULL ${alcance}
         ORDER BY valor`,
        params
      );
      return rows.map((r) => r.valor);
    }

    if (campo === 'sucursal') {
      const { rows } = await pool.query(
        `SELECT DISTINCT s.nombre AS valor
         FROM public.producto_sucursal ps
         JOIN public.producto p ON p.id = ps.producto_id
         JOIN public.sucursal s ON s.id = ps.sucursal_id
         WHERE p.tenant_id = $1 AND p.deleted_at IS NULL AND ps.deleted_at IS NULL AND s.nombre IS NOT NULL ${alcance}
         ORDER BY valor`,
        params
      );
      return rows.map((r) => r.valor);
    }

    if (campo === 'estado') {
      const { rows } = await pool.query(
        `SELECT DISTINCT CASE WHEN ps.habilitado THEN 'Habilitado' ELSE 'Deshabilitado' END AS valor
         FROM public.producto_sucursal ps JOIN public.producto p ON p.id = ps.producto_id
         WHERE p.tenant_id = $1 AND p.deleted_at IS NULL AND ps.deleted_at IS NULL ${alcance}
         ORDER BY valor`, params
      );
      return rows.map((r) => r.valor);
    }

    const columna = columnasPermitidas[campo];
    if (!columna) return [];

    const { rows } = await pool.query(
      `SELECT DISTINCT ${columna} AS valor
       FROM public.producto_sucursal ps
       JOIN public.producto p ON p.id = ps.producto_id
       WHERE p.tenant_id = $1 AND p.deleted_at IS NULL AND ps.deleted_at IS NULL AND ${columna} IS NOT NULL AND ${columna} <> '' ${alcance}
       ORDER BY valor`,
      params
    );
    return rows.map((r) => r.valor);
  }

  async findById(id: string, tenantId: string, client?: PoolClient, sucursalIds?: string[]) {
    if (sucursalIds && sucursalIds.length === 0) return null;
    const query = `
      ${JOIN_QUERY}
      WHERE ps.id = $1 AND p.tenant_id = $2 AND p.deleted_at IS NULL AND ps.deleted_at IS NULL
        AND ($3::uuid[] IS NULL OR ps.sucursal_id = ANY($3::uuid[]))
      LIMIT 1
    `;
    const { rows } = await (client ?? pool).query(query, [id, tenantId, sucursalIds ?? null]);
    return rows[0] ?? null;
  }

  async create(data: ProductoSucursalData, tenantId: string, client?: PoolClient, sucursalIds?: string[]) {
    if (sucursalIds && !sucursalIds.includes(data.sucursal_id)) return null;
    const { rows } = await (client ?? pool).query(
      `INSERT INTO public.producto_sucursal
        (producto_id, sucursal_id, costo_reposicion, precio_venta_ars, precio_venta_usd, iva, margen_minimo, descuento, stock_minimo, habilitado, moneda_precio_venta, precio_referencia_confirmada,
         moneda_costo_reposicion, costo_reposicion_usd, cantidad_disponible)
       SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $12, $13, $14, $15, $16
       FROM public.producto p
       JOIN public.sucursal s ON s.id = $2 AND s.tenant_id = p.tenant_id
       WHERE p.id = $1 AND p.tenant_id = $11 AND p.deleted_at IS NULL
         AND ($17::uuid[] IS NULL OR s.id = ANY($17::uuid[])) AND s.activo = TRUE
       RETURNING *`,
      [
        data.producto_id,
        data.sucursal_id,
        data.costo_reposicion ?? null,
        data.precio_venta_ars ?? null,
        data.precio_venta_usd ?? null,
        data.iva ?? 21,
        data.margen_minimo ?? null,
        data.descuento ?? null,
        data.stock_minimo ?? 0,
        data.habilitado ?? true,
        tenantId,
        data.moneda_precio_venta ?? 'ARS',
        data.precio_referencia_confirmada ?? true,
        data.moneda_costo_reposicion ?? 'ARS',
        data.costo_reposicion_usd ?? null,
        data.cantidad_disponible ?? 0,
        sucursalIds ?? null,
      ]
    );
    return rows[0];
  }

  async update(id: string, data: Partial<ProductoSucursalData>, tenantId: string, client?: PoolClient, sucursalIds?: string[]) {
    if (sucursalIds && sucursalIds.length === 0) return null;
    const fields = [
      'costo_reposicion',
      'costo_reposicion_usd',
      'moneda_costo_reposicion',
      'precio_venta_ars',
      'precio_venta_usd',
      'moneda_precio_venta',
      'precio_referencia_confirmada',
      'iva',
      'margen_minimo',
      'descuento',
      'stock_minimo',
      'habilitado',
      'cantidad_disponible',
      'cantidad_reservada',
    ];

    const updates: string[] = [];
    const values: unknown[] = [];
    let idx = 1;

    for (const field of fields) {
      if (field in data) {
        updates.push(`${field} = $${idx++}`);
        values.push((data as Record<string, unknown>)[field]);
      }
    }

    if (updates.length === 0) return null;

    values.push(id, tenantId, sucursalIds ?? null);

    const { rows } = await (client ?? pool).query(
      `UPDATE public.producto_sucursal ps
       SET ${updates.join(', ')}
       FROM public.producto p
       WHERE ps.id = $${idx++}
         AND ps.producto_id = p.id
         AND p.tenant_id = $${idx} AND p.deleted_at IS NULL AND ps.deleted_at IS NULL
         AND ($${idx + 1}::uuid[] IS NULL OR ps.sucursal_id = ANY($${idx + 1}::uuid[]))
       RETURNING ps.*`,
      values
    );
    return rows[0] ?? null;
  }

  async softDelete(id: string, tenantId: string, sucursalIds?: string[]) {
    if (sucursalIds && sucursalIds.length === 0) return null;
    return withTransaction(async (client) => {
      const { rows } = await client.query(
        `SELECT ps.id, ps.cantidad_disponible, ps.cantidad_reservada
         FROM public.producto_sucursal ps
         JOIN public.producto p ON p.id = ps.producto_id
         WHERE ps.id = $1 AND p.tenant_id = $2 AND ps.deleted_at IS NULL
           AND ($3::uuid[] IS NULL OR ps.sucursal_id = ANY($3::uuid[]))
         FOR UPDATE`,
        [id, tenantId, sucursalIds ?? null]
      );
      const item = rows[0];
      if (!item) return null;
      if (Number(item.cantidad_disponible) !== 0 || Number(item.cantidad_reservada) !== 0) {
        throw new BusinessError('No se puede eliminar la configuración porque tiene stock disponible o reservado.');
      }
      const { rows: updatedRows } = await client.query(
        `UPDATE public.producto_sucursal
         SET deleted_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [id]
      );
      return updatedRows[0];
    });
  }
}
