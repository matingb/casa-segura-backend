import { describe, expect, it, vi } from 'vitest';
import { BusinessError } from '../utils/errors';
import { ProductoSucursalService, validarCantidades, validarMargenMinimoConfiguracion } from './producto-sucursal.service';
import { ProductoSucursalRepository } from '../repositories/producto-sucursal.repository';
import { CotizacionRepository } from '../repositories/cotizacion.repository';
import { pool } from '../config/db';

vi.mock('../repositories/producto-sucursal.repository');
vi.mock('../repositories/cotizacion.repository');
vi.mock('../config/db', () => ({ pool: { connect: vi.fn() } }));

it('revierte el cambio cuando al borrar el costo propio el costo heredado supera el margen', async () => {
  const client = { query: vi.fn(), release: vi.fn() };
  vi.mocked(pool.connect).mockResolvedValue(client as never);
  vi.mocked(CotizacionRepository.prototype.obtenerPorSucursal).mockResolvedValue({
    cotizacion_usd_ars: '1200.000000', cotizacion_version: 'pdv', actualizada_at: null,
  });
  vi.mocked(ProductoSucursalRepository.prototype.findById)
    .mockResolvedValueOnce({ sucursal_id: 'sucursal', costo_reposicion_ars_resuelto: '6000.00' })
    .mockResolvedValueOnce({
      costo_reposicion_ars_resuelto: '12000.00', costo_efectivo_usd: '10.0000', moneda_costo_efectiva: 'USD',
      precio_venta_ars_resuelto: '13000.00', precio_efectivo_usd: null, moneda_precio_efectiva: 'ARS',
      margen_minimo: '10.00',
    });
  vi.mocked(ProductoSucursalRepository.prototype.update).mockResolvedValueOnce({ id: 'stock' });

  await expect(new ProductoSucursalService().update('stock', { costo: null }, 'tenant')).rejects.toThrow(BusinessError);
  expect(ProductoSucursalRepository.prototype.update).toHaveBeenCalledWith('stock', expect.objectContaining({
    costo_reposicion: null, costo_reposicion_usd: null, moneda_costo_reposicion: 'ARS',
  }), 'tenant', client, undefined);
  expect(client.query.mock.calls.map(([sql]) => sql)).toEqual(['BEGIN', 'ROLLBACK']);
});

describe('validarMargenMinimoConfiguracion', () => {
  it('acepta un precio de venta que alcanza el margen configurado', () => {
    expect(() => validarMargenMinimoConfiguracion({
      costo_reposicion: 100,
      precio_venta_ars: 130,
      margen_minimo: 30,
    })).not.toThrow();
  });

  it('rechaza persistir un precio de venta por debajo del margen minimo', () => {
    expect(() => validarMargenMinimoConfiguracion({
      costo_reposicion: 100,
      precio_venta_ars: 129.99,
      margen_minimo: 30,
    })).toThrow(BusinessError);
  });

  it('no agrega una restriccion cuando no hay margen configurado', () => {
    expect(() => validarMargenMinimoConfiguracion({
      costo_reposicion: 100,
      precio_venta_ars: 80,
      margen_minimo: null,
    })).not.toThrow();
  });
});

describe('validarMargenMinimoConfiguracion con costo y precio en USD', () => {
  it('compara en USD sin depender del redondeo de los equivalentes', () => {
    expect(() => validarMargenMinimoConfiguracion({
      costo_reposicion: 12345.68, precio_venta_ars: 13580.25, margen_minimo: 10,
      costo_usd: '10.0000', precio_venta_usd_principal: '11.0000',
    })).not.toThrow();
    expect(() => validarMargenMinimoConfiguracion({
      costo_reposicion: 12000, precio_venta_ars: 13200, margen_minimo: 10,
      costo_usd: '10.0000', precio_venta_usd_principal: '10.9999',
    })).toThrow(BusinessError);
  });
});

describe('validarCantidades', () => {
  it('acepta enteros no negativos y campos ausentes', () => {
    expect(() => validarCantidades({ cantidad_disponible: 10, cantidad_reservada: 0 })).not.toThrow();
    expect(() => validarCantidades({})).not.toThrow();
  });

  it('rechaza negativos, decimales y vacíos', () => {
    expect(() => validarCantidades({ cantidad_disponible: -1 })).toThrow('La cantidad disponible debe ser un número entero mayor o igual a 0.');
    expect(() => validarCantidades({ cantidad_reservada: 1.5 })).toThrow('La cantidad reservada debe ser un número entero mayor o igual a 0.');
    expect(() => validarCantidades({ cantidad_disponible: null as unknown as number })).toThrow(BusinessError);
  });
});
