import { describe, it, expect, vi, afterEach } from 'vitest';
import { pool } from '../config/db';
import { ClienteRepository } from './cliente.repository';

describe('ClienteRepository.findPaginatedWithTotal', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('filtra por región utilizando la región asignada al cliente (cliente_region)', async () => {
    const query = vi.spyOn(pool, 'query').mockImplementation((async (sql: string) => {
      if (sql.includes('SELECT COUNT(*)')) {
        return { rows: [{ count: '1' }] } as never;
      }
      return { rows: [{ id: 'cli-1', nombre: 'Cliente Mendoza' }] } as never;
    }) as never);

    const repo = new ClienteRepository();
    const resultado = await repo.findPaginatedWithTotal(
      'tenant-1',
      10,
      0,
      undefined,
      { region: 'Cuyo' }
    );

    expect(resultado.total).toBe(1);
    expect(resultado.items).toHaveLength(1);
    expect(query).toHaveBeenCalledTimes(2);

    const countSql = query.mock.calls[0][0] as string;
    const countParams = query.mock.calls[0][1] as unknown[];
    expect(countSql).toContain('public.cliente_region cr');
    expect(countSql).toContain('cr.cliente_id = c.id AND cr.sucursal_id = cs.sucursal_id');
    expect(countParams).toEqual(['tenant-1', null, 'Cuyo']);

    const dataSql = query.mock.calls[1][0] as string;
    expect(dataSql).toContain('public.cliente_region cr');
  });

  it('combina filtro de región y sucursal dentro del alcance de sucursales del usuario', async () => {
    const query = vi.spyOn(pool, 'query').mockImplementation((async (sql: string) => {
      if (sql.includes('SELECT COUNT(*)')) {
        return { rows: [{ count: '1' }] } as never;
      }
      return { rows: [{ id: 'cli-1', nombre: 'Cliente Mendoza' }] } as never;
    }) as never);

    const repo = new ClienteRepository();
    const resultado = await repo.findPaginatedWithTotal(
      'tenant-1',
      10,
      0,
      undefined,
      { region: 'Cuyo', sucursal: 'Mendoza' },
      undefined,
      undefined,
      ['suc-mendoza']
    );

    expect(resultado.total).toBe(1);
    const countSql = query.mock.calls[0][0] as string;
    const countParams = query.mock.calls[0][1] as unknown[];
    expect(countSql).toContain('AND s.nombre = $3');
    expect(countSql).toContain('public.cliente_region cr');
    expect(countParams).toEqual(['tenant-1', ['suc-mendoza'], 'Mendoza', 'Cuyo']);
  });
});
