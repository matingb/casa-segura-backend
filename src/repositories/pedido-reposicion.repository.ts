import { pool } from '../config/db';
import { getLimitSentinel, sliceWithHasMore } from '../utils/pagination';
import { buildMultiOrderByClause, parseSortParam } from '../utils/sorting';

export interface PedidoReposicionCrearData {
  producto_sucursal_id: string;
  proveedor_id: string;
  cantidad: number;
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
  producto: 'p.nombre',
  sucursal: 's.nombre',
  proveedor: 'pv.nombre',
  estado: 'pr.estado',
  usuario: 'u.nombre',
  cantidad: 'pr.cantidad',
  fecha: 'pr.fecha',
};

export class PedidoReposicionRepository {
  async findSucursalIdByProductoSucursal(tenantId: string, productoSucursalId: string): Promise<string | null> {
    const { rows } = await pool.query(
      `SELECT ps.sucursal_id
       FROM public.producto_sucursal ps
       JOIN public.producto p ON p.id = ps.producto_id
       WHERE p.tenant_id = $1 AND ps.id = $2 AND ps.deleted_at IS NULL AND p.deleted_at IS NULL
       LIMIT 1`,
      [tenantId, productoSucursalId]
    );
    return (rows[0]?.sucursal_id as string) ?? null;
  }

  async findAll(tenantId: string, sucursalId?: string, sucursalIds?: string[]) {
    if (sucursalIds && sucursalIds.length === 0) return [];
    const params: unknown[] = [tenantId];
    let sucursalClause = '';
    if (sucursalId) {
      params.push(sucursalId);
      sucursalClause = `AND ps.sucursal_id = $${params.length}`;
    }
    let alcanceClause = '';
    if (sucursalIds) {
      params.push(sucursalIds);
      alcanceClause = `AND ps.sucursal_id = ANY($${params.length}::uuid[])`;
    }
    const query = `
      SELECT pr.*,
             p.nombre    AS producto_nombre,
             p.codigo    AS producto_codigo,
             s.nombre    AS sucursal_nombre,
             u.nombre    AS usuario_nombre,
             pv.nombre   AS proveedor_nombre
      FROM public.pedido_reposicion pr
      JOIN public.producto_sucursal ps ON ps.id = pr.producto_sucursal_id
      JOIN public.producto           p ON p.id  = ps.producto_id
      JOIN public.sucursal           s ON s.id  = ps.sucursal_id
      JOIN public.usuario            u ON u.id  = pr.usuario_id
      JOIN public.proveedor         pv ON pv.id = pr.proveedor_id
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
      sucursalClause = `AND ps.sucursal_id = $${params.length}`;
    }
    let alcanceClause = '';
    if (sucursalIds) {
      params.push(sucursalIds);
      alcanceClause = `AND ps.sucursal_id = ANY($${params.length}::uuid[])`;
    }
    const { rows } = await pool.query(
      `SELECT pr.*,
              p.nombre    AS producto_nombre,
              p.codigo    AS producto_codigo,
              s.nombre    AS sucursal_nombre,
              u.nombre    AS usuario_nombre,
              pv.nombre   AS proveedor_nombre
       FROM public.pedido_reposicion pr
       JOIN public.producto_sucursal ps ON ps.id = pr.producto_sucursal_id
       JOIN public.producto           p ON p.id  = ps.producto_id
       JOIN public.sucursal           s ON s.id  = ps.sucursal_id
       JOIN public.usuario            u ON u.id  = pr.usuario_id
       JOIN public.proveedor         pv ON pv.id = pr.proveedor_id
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
      sucursalClause = `AND ps.sucursal_id = $${params.length}`;
    }
    let alcanceClause = '';
    if (sucursalIds) {
      params.push(sucursalIds);
      alcanceClause = `AND ps.sucursal_id = ANY($${params.length}::uuid[])`;
    }

    const filterClauses: string[] = [];
    if (filtros?.producto) {
      params.push(`%${filtros.producto}%`);
      filterClauses.push(`p.nombre ILIKE $${params.length}`);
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
      JOIN public.producto_sucursal ps ON ps.id = pr.producto_sucursal_id
      JOIN public.producto           p ON p.id  = ps.producto_id
      JOIN public.sucursal           s ON s.id  = ps.sucursal_id
      JOIN public.usuario            u ON u.id  = pr.usuario_id
      JOIN public.proveedor         pv ON pv.id = pr.proveedor_id
      WHERE pr.tenant_id = $1 ${sucursalClause} ${alcanceClause} ${filtersSql}
    `;
    const dataParams = [...params, limit, offset];
    const dataQuery = `
      SELECT pr.*,
             p.nombre    AS producto_nombre,
             p.codigo    AS producto_codigo,
             s.nombre    AS sucursal_nombre,
             u.nombre    AS usuario_nombre,
             pv.nombre   AS proveedor_nombre
      FROM public.pedido_reposicion pr
      JOIN public.producto_sucursal ps ON ps.id = pr.producto_sucursal_id
      JOIN public.producto           p ON p.id  = ps.producto_id
      JOIN public.sucursal           s ON s.id  = ps.sucursal_id
      JOIN public.usuario            u ON u.id  = pr.usuario_id
      JOIN public.proveedor         pv ON pv.id = pr.proveedor_id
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

  async findValoresUnicos(tenantId: string, campo: string, sucursalIds?: string[]): Promise<string[]> {
    if (sucursalIds && sucursalIds.length === 0) return [];
    const params: unknown[] = [tenantId];
    let alcanceClause = '';
    if (sucursalIds) {
      params.push(sucursalIds);
      alcanceClause = `AND ps.sucursal_id = ANY($${params.length}::uuid[])`;
    }

    if (campo === 'producto') {
      const { rows } = await pool.query(
        `SELECT DISTINCT p.nombre AS valor
         FROM public.pedido_reposicion pr
         JOIN public.producto_sucursal ps ON ps.id = pr.producto_sucursal_id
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
         JOIN public.producto_sucursal ps ON ps.id = pr.producto_sucursal_id
         JOIN public.sucursal s ON s.id = ps.sucursal_id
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
         JOIN public.producto_sucursal ps ON ps.id = pr.producto_sucursal_id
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
         JOIN public.producto_sucursal ps ON ps.id = pr.producto_sucursal_id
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
         JOIN public.producto_sucursal ps ON ps.id = pr.producto_sucursal_id
         WHERE pr.tenant_id = $1 ${alcanceClause} AND pr.estado IS NOT NULL AND pr.estado <> ''
         ORDER BY valor`,
        params
      );
      return rows.map((r) => r.valor);
    }

    return [];
  }

  async insert(tenantId: string, usuarioId: string, data: PedidoReposicionCrearData) {
    const { rows } = await pool.query(
      `INSERT INTO public.pedido_reposicion (tenant_id, producto_sucursal_id, usuario_id, proveedor_id, cantidad, origen)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING *`,
      [tenantId, data.producto_sucursal_id, usuarioId, data.proveedor_id, data.cantidad, data.origen ?? 'manual']
    );
    return rows[0];
  }
}
