import { beforeEach, describe, expect, it, vi } from 'vitest';
import { pool } from '../config/db';
import { withTransaction } from '../utils/db-transaction';
import { calcularEstadoFinanciero, calcularEstadoStock, OperacionRepository } from './operacion.repository';

vi.mock('../utils/db-transaction', () => ({
  withTransaction: vi.fn(),
}));

describe('calcularEstadoFinanciero', () => {
  it('distingue pendiente, parcial, saldada y sobrepagada con tolerancia de centavos', () => {
    expect(calcularEstadoFinanciero(1_000, 0)).toBe('PENDIENTE');
    expect(calcularEstadoFinanciero(1_000, 350)).toBe('PARCIAL');
    expect(calcularEstadoFinanciero(1_000, 1_000.005)).toBe('SALDADA');
    expect(calcularEstadoFinanciero(1_000, 1_000.02)).toBe('SOBREPAGADA');
  });
});

describe('calcularEstadoStock', () => {
  it('deriva pendiente, parcial y completo a partir de los acumulados por línea', () => {
    expect(calcularEstadoStock([
      { cantidad: 10, cantidad_impactada_stock: 0 },
      { cantidad: 5, cantidad_impactada_stock: 0 },
    ])).toBe('PENDIENTE');
    expect(calcularEstadoStock([
      { cantidad: 10, cantidad_impactada_stock: 4 },
      { cantidad: 5, cantidad_impactada_stock: 0 },
    ])).toBe('PARCIAL');
    expect(calcularEstadoStock([
      { cantidad: 10, cantidad_impactada_stock: 10 },
      { cantidad: 5, cantidad_impactada_stock: 5 },
    ])).toBe('COMPLETO');
  });
});

const alcanceCompra = {
  authId: 'auth-1', usuarioId: 'usuario-1', tenantId: 'tenant-1',
  sucursalIds: ['sucursal-1'], sucursalesActivasIds: ['sucursal-1'],
};

describe('OperacionRepository.eliminarPago', () => {
  it('conserva el pago y rechaza su eliminación', async () => {
    const query = vi.spyOn(pool, 'query').mockResolvedValue({ rows: [{ tipo_nombre: 'Compra', pago_id: 'pago-a' }] } as never);
    try {
      const repo = new OperacionRepository();
      await expect(repo.eliminarPago('tenant-1', 'op-1', 'pago-a', alcanceCompra)).rejects
        .toThrow('forman parte del historial');
      expect(query).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('SELECT'), ['op-1', 'tenant-1', 'pago-a']);
    } finally {
      query.mockRestore();
    }
  });
});

describe('OperacionRepository.cancelar', () => {
  it('rechaza una operación con impacto antes de aplicar cambios', async () => {
    const query = vi.fn().mockResolvedValue({
      rows: [{ tipo_nombre: 'Compra', movimientos_registrados: true, cancelled_at: null }],
    });
    vi.mocked(withTransaction).mockImplementation((callback) => callback({ query } as never));

    await expect(new OperacionRepository().cancelar('tenant-1', 'auth-1', 'op-1', alcanceCompra))
      .rejects.toThrow('ya tiene movimientos de stock o finanzas');
    expect(query).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('FOR UPDATE OF o'), ['op-1', 'tenant-1']);
  });
});

describe('OperacionRepository.registrarImpactoStock', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('descuenta únicamente el nuevo impacto de una venta y actualiza el acumulado en la misma transacción', async () => {
    const client = {
      query: vi.fn()
        .mockResolvedValueOnce({ rows: [{ id: 'op-1', tipo_nombre: 'Venta', cancelled_at: null }] })
        .mockResolvedValueOnce({ rows: [{
          id: 'detalle-1',
          producto_sucursal_id: 'stock-1',
          cantidad: 10,
          cantidad_impactada_stock: 4,
          producto_nombre: 'Cámara',
        }] })
        .mockResolvedValueOnce({ rows: [{ id: 'stock-1', cantidad_disponible: 8, producto_nombre: 'Cámara' }] })
        .mockResolvedValueOnce({ rows: [] }) // Stock update
        .mockResolvedValueOnce({ rowCount: 1, rows: [] }) // Line update
        .mockResolvedValueOnce({ rows: [{ numero: '1' }] })
        .mockResolvedValue({ rows: [] }),
    } as any;
    vi.mocked(withTransaction).mockImplementation((callback) => callback(client));

    const repo = new OperacionRepository();
    vi.spyOn(repo, 'findById').mockResolvedValue({ id: 'op-1', estado_stock: 'PARCIAL' } as any);

    await expect(repo.registrarImpactoStock('tenant-1', 'op-1', {
      items: [{ operacion_detalle_id: 'detalle-1', cantidad: 3 }],
    })).resolves.toMatchObject({ id: 'op-1', estado_stock: 'PARCIAL' });

    expect(client.query).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO public.operacion_documento'),
      expect.arrayContaining(['op-1', 'REM-000001', 'ENTREGA']));

    expect(client.query).toHaveBeenCalledWith(
      expect.stringContaining('SET cantidad_impactada_stock = cantidad_impactada_stock + $1'),
      [3, 'detalle-1']
    );
    expect(client.query).toHaveBeenCalledWith(
      expect.stringContaining('ultima_modificacion_stock_at = NOW()'),
      [3, 'detalle-1']
    );
    expect(client.query).toHaveBeenCalledWith(
      expect.stringContaining('SET cantidad_disponible = cantidad_disponible + $1'),
      [-3, 'stock-1']
    );
  });

  it('rechaza una recepción mayor a la cantidad pendiente antes de modificar el stock', async () => {
    const client = {
      query: vi.fn()
        .mockResolvedValueOnce({ rows: [{ id: 'op-1', tipo_nombre: 'Compra', cancelled_at: null }] })
        .mockResolvedValueOnce({ rows: [{ id: 'sucursal-1' }] })
        .mockResolvedValueOnce({ rows: [{
          id: 'detalle-1',
          stock_id: 'stock-1',
          cantidad: 5,
          cantidad_impactada_stock: 4,
          nombre: 'Cámara',
        }] }),
    } as any;
    vi.mocked(withTransaction).mockImplementation((callback) => callback(client));

    const repo = new OperacionRepository();

    await expect(repo.registrarImpactoStock('tenant-1', 'op-1', {
      sucursal_id: 'sucursal-1',
      items: [{ operacion_detalle_id: 'detalle-1', cantidad: 2 }],
    }, alcanceCompra)).rejects.toThrow('supera las unidades pendientes');

    expect(client.query).toHaveBeenCalledTimes(3);
  });

  it('al recibir una compra en Casa Central convierte pre-asignaciones de pedidos en reserva y manda solo el excedente a disponible', async () => {
    const client = {
      query: vi.fn()
        // 1. SELECT operacion FOR UPDATE
        .mockResolvedValueOnce({ rows: [{ id: 'op-1', tipo_nombre: 'Compra', cancelled_at: null }] })
        // 2. validarAccesoSucursales
        .mockResolvedValueOnce({ rows: [{ id: 'sucursal-1' }] })
        // 3. SELECT detalles con es_central_destino = true
        .mockResolvedValueOnce({ rows: [{
          id: 'detalle-1',
          producto_id: 'prod-1',
          stock_id: 'stock-central-1',
          es_central_destino: true,
          cantidad: 15,
          cantidad_impactada_stock: 0,
          nombre: 'Alambre',
        }] })
        // 4. SELECT pedido_reposicion_compra_asignacion FOR UPDATE (10 u. pre-asignadas)
        .mockResolvedValueOnce({ rows: [{
          id: 'prca-1',
          pedido_reposicion_detalle_id: 'linea-1',
          cantidad_asignada: 10,
          cantidad_ingresada: 0,
          pedido_reposicion_id: 'pr-1',
        }] })
        // 5. UPDATE pedido_reposicion_compra_asignacion
        .mockResolvedValueOnce({ rows: [] })
        // 6. UPDATE pedido_reposicion_detalle (en_compra -> asignada)
        .mockResolvedValueOnce({ rows: [] })
        // 7. UPDATE producto_sucursal (disponible + 5, reservada + 10)
        .mockResolvedValueOnce({ rows: [{ id: 'stock-central-1' }] })
        // 8. UPDATE operacion_detalle
        .mockResolvedValueOnce({ rows: [] })
        // 9. INSERT compra_recepcion
        .mockResolvedValueOnce({ rows: [{ pedido_reposicion_id: null }] })
        // 10. recalcularCabeceraPedidoEnTx
        .mockResolvedValueOnce({ rows: [] })
        // 11. marcarImpacto
        .mockResolvedValueOnce({ rows: [] })
        // 12. siguienteNumero REM
        .mockResolvedValueOnce({ rows: [{ numero: '1' }] })
        .mockResolvedValue({ rows: [] }),
    } as any;
    vi.mocked(withTransaction).mockImplementation((callback) => callback(client));

    const repo = new OperacionRepository();
    vi.spyOn(repo, 'findById').mockResolvedValue({ id: 'op-1', estado_stock: 'COMPLETO' } as any);

    await repo.registrarImpactoStock('tenant-1', 'op-1', {
      sucursal_id: 'sucursal-1',
      items: [{ operacion_detalle_id: 'detalle-1', cantidad: 15 }],
    }, alcanceCompra);

    expect(client.query).toHaveBeenCalledWith(
      expect.stringContaining('cantidad_reservada  = cantidad_reservada + $3'),
      ['stock-central-1', 5, 10]
    );
    expect(client.query).toHaveBeenCalledWith(
      expect.stringContaining('cantidad_en_compra = GREATEST(0, cantidad_en_compra - $1)'),
      [10, 'linea-1']
    );
  });
});

describe('OperacionRepository.crear', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('registra el autor y las líneas de una compra pendiente sin afectar stock', async () => {
    const client = {
      query: vi.fn()
        .mockResolvedValueOnce({ rows: [{ id: 'usuario-1' }] })
        .mockResolvedValueOnce({ rows: [{ id: 'producto-1' }] })
        .mockResolvedValueOnce({ rows: [{ id: 'proveedor-1' }] })
        .mockResolvedValueOnce({ rows: [{ id: 'tipo-compra-1' }] })
        .mockResolvedValueOnce({ rows: [{ id: 'op-1' }] })
        .mockResolvedValueOnce({ rows: [{ id: 'detalle-1' }] })
        .mockResolvedValue({ rows: [] }),
    };
    vi.mocked(withTransaction).mockImplementation((callback) => callback(client as never));

    const repo = new OperacionRepository();
    vi.spyOn(repo, 'findById').mockResolvedValue({ id: 'op-1' } as never);

    await expect(repo.crear('tenant-1', 'auth-1', {
      tipo: 'Compra',
      registrar_finanzas_ahora: false,
      items: [{ producto_id: 'producto-1', cantidad: 5 }],
      compra: { proveedor_id: 'proveedor-1' },
    })).resolves.toEqual({ id: 'op-1' });

    expect(client.query).toHaveBeenCalledWith(
      expect.stringMatching(/INSERT INTO public\.operacion\s*\(/),
      ['tenant-1', null, 'tipo-compra-1', null, 'PENDIENTE', 'usuario-1', false, null]
    );
    const detalle = client.query.mock.calls.find(([sql]) => sql.includes('INSERT INTO public.operacion_detalle'))!;
    expect(detalle[1]).toMatchObject({ 0: 'op-1', 2: 5, 3: 0, 12: 'producto-1' });
    expect(client.query.mock.calls.some(([sql]) => sql.includes('UPDATE public.producto_sucursal'))).toBe(false);
  });
});

describe('OperacionRepository.confirmarTraslado', () => {
  it('valida la sucursal de destino aun si la recepción ya estaba confirmada', async () => {
    const query = vi.fn().mockResolvedValue({
      rows: [{ etapa: 'RECIBIDO', sucursal_id: 'sucursal-1', sucursal_destino_id: 'sucursal-2' }],
    });
    vi.mocked(withTransaction).mockImplementation((callback) => callback({ query } as never));

    await expect(new OperacionRepository().confirmarTraslado('tenant-1', 'op-1', alcanceCompra, 'recibir'))
      .rejects.toMatchObject({ status: 403, code: 'SUCURSAL_FUERA_DE_ALCANCE' });
    expect(query).toHaveBeenCalledTimes(1);
  });
});

describe('OperacionRepository.modificar', () => {
  it('devuelve la operación consolidada al reintentar la conversión', async () => {
    const query = vi.fn().mockResolvedValue({
      rows: [{ tipo_nombre: 'Compra', es_presupuesto: true, operacion_convertida_id: 'compra-1' }],
    });
    vi.mocked(withTransaction).mockImplementation((callback) => callback({ query } as never));
    const repo = new OperacionRepository();
    vi.spyOn(repo, 'findById').mockResolvedValue({ id: 'compra-1' } as never);

    await expect(repo.modificar('tenant-1', 'auth-1', 'pre-1', { tipo: 'Compra', revision: 1 }, alcanceCompra, true))
      .resolves.toMatchObject({ id: 'compra-1' });
    expect(query).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('FOR UPDATE OF o'), ['tenant-1', 'pre-1']);
  });
});
