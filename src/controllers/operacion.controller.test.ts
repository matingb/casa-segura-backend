import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Request, Response } from 'express';
import { OperacionController } from './operacion.controller';
import { OperacionService } from '../services/operacion.service';
import { SucursalAlcance } from '../services/sucursal-alcance.service';
import { BusinessError, ConflictError } from '../utils/errors';

vi.mock('../services/operacion.service');

describe('OperacionController', () => {
  let controller: OperacionController;
  let req: any;
  let res: Partial<Response>;
  const TENANT_ID = 'tenant-123';
  const AUTH_ID = 'auth-123';
  const ALCANCE: SucursalAlcance = {
    authId: AUTH_ID,
    usuarioId: 'usuario-123',
    tenantId: TENANT_ID,
    sucursalIds: ['s-1', 's-2'],
    sucursalesActivasIds: ['s-1', 's-2'],
  };

  beforeEach(() => {
    controller = new OperacionController();
    req = {
      user: { id: AUTH_ID } as any,
      alcance: ALCANCE,
      query: {},
    };
    res = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn(),
    };
  });

  it('debería retornar todas las operaciones cuando no se pasa limit', async () => {
    const mockData = [
      { id: 'op-1', tipo_nombre: 'Venta', sucursal_nombre: 'Central', sucursal_id: 's-1' },
    ];
    vi.mocked(OperacionService.prototype.getAll).mockResolvedValue(mockData as any);

    req.query = { sucursalId: 's-1' };
    await controller.getAll(req, res as Response);

    expect(OperacionService.prototype.getAll).toHaveBeenCalledWith(TENANT_ID, 's-1', undefined, 'activas', ALCANCE);
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({ status: 'success', data: mockData });
  });

  it('debería retornar operaciones paginadas con sucursalId', async () => {
    const mockResult = {
      items: [{ id: 'op-1', tipo_nombre: 'Venta', sucursal_id: 's-1' }],
      hasMore: false,
    };
    vi.mocked(OperacionService.prototype.getPaginated).mockResolvedValue(mockResult as any);

    req.query = { limit: '20', offset: '0', sucursalId: 's-1', tipoId: 't-1' };
    await controller.getAll(req, res as Response);

    expect(OperacionService.prototype.getPaginated).toHaveBeenCalledWith(
      TENANT_ID,
      20,
      0,
      's-1',
      't-1',
      'activas',
      ALCANCE
    );
    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({
      status: 'success',
      data: mockResult.items,
      page: {
        hasMore: false,
      },
    });
  });

  it('debería filtrar únicamente por tipoId cuando no se pasa sucursalId', async () => {
    const mockResult = { items: [], hasMore: false };
    vi.mocked(OperacionService.prototype.getPaginated).mockResolvedValue(mockResult as any);

    req.query = { limit: '10', offset: '0', tipoId: 't-2' };
    await controller.getAll(req, res as Response);

    expect(OperacionService.prototype.getPaginated).toHaveBeenCalledWith(
      TENANT_ID,
      10,
      0,
      undefined,
      't-2',
      'activas',
      ALCANCE
    );
  });

  it('debería retornar 403 si consulta una sucursal fuera de su alcance', async () => {
    req.query = { sucursalId: 's-ajena' };
    await controller.getAll(req, res as Response);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ code: 'SUCURSAL_FUERA_DE_ALCANCE' }));
  });

  it('debería reenviar los filtros de estado_financiero y estado_stock al consultar paginado', async () => {
    vi.mocked(OperacionService.prototype.getPaginatedWithTotal).mockResolvedValue({ items: [], total: 0 } as any);

    req.query = {
      page: '1',
      limit: '10',
      filtro_estado_financiero: 'PENDIENTE',
      filtro_estado_stock: 'PARCIAL',
    };
    await controller.getAll(req, res as Response);

    expect(OperacionService.prototype.getPaginatedWithTotal).toHaveBeenCalledWith(
      TENANT_ID,
      10,
      0,
      undefined,
      undefined,
      {
        sucursal: undefined,
        usuario: undefined,
        estadoFinanciero: 'PENDIENTE',
        estadoStock: 'PARCIAL',
      },
      undefined,
      undefined,
      'activas',
      ALCANCE
    );
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it('debería manejar errores y responder con 500', async () => {
    vi.mocked(OperacionService.prototype.getAll).mockRejectedValue(new Error('DB failure'));

    await controller.getAll(req, res as Response);

    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith({ status: 'error', message: 'DB failure' });
  });

  describe('getById', () => {

    it('debería retornar 200 con la operación encontrada', async () => {
      const mockOp = {
        id: 'op-1',
        tipo_nombre: 'Venta',
        items: [{ id: 'item-1', producto_nombre: 'Cámara', cantidad: 2 }],
        cuentas: [{ id: 'oc-1', cuenta_nombre: 'Efectivo', porcentaje_venta: 100 }],
      };
      vi.mocked(OperacionService.prototype.getById).mockResolvedValue(mockOp as any);
      req.params = { id: 'op-1' };

      await controller.getById(req, res as Response);

      expect(OperacionService.prototype.getById).toHaveBeenCalledWith(TENANT_ID, 'op-1', ALCANCE);
      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({ status: 'success', data: mockOp });
    });

    it('debería retornar 404 si la operación no existe', async () => {
      vi.mocked(OperacionService.prototype.getById).mockResolvedValue(null as any);
      req.params = { id: 'op-999' };

      await controller.getById(req, res as Response);

      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith({ status: 'error', message: 'Operación no encontrada' });
    });

    it('debería responder con 500 ante un error en getById', async () => {
      vi.mocked(OperacionService.prototype.getById).mockRejectedValue(new Error('DB Error'));
      req.params = { id: 'op-1' };

      await controller.getById(req, res as Response);

      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({ status: 'error', message: 'DB Error' });
    });
  });

  describe('registrarPago', () => {
    it('registra un pago parcial con la cuenta, fecha y observación indicadas', async () => {
      const mockOperacion = { id: 'op-1', estado_financiero: 'PARCIAL' };
      vi.mocked(OperacionService.prototype.registrarPago).mockResolvedValue(mockOperacion as any);
      req.params = { id: 'op-1' };
      req.body = {
        fecha_efectiva: '2026-09-14',
        observacion: 'Primera cuota',
        cuentas: [{ cuenta_financiera_id: 'cf-1', monto_ars: 250 }],
      };

      await controller.registrarPago(req, res as Response);

      expect(OperacionService.prototype.registrarPago).toHaveBeenCalledWith(TENANT_ID, 'op-1', {
        fecha_efectiva: '2026-09-14',
        observacion: 'Primera cuota',
        cuentas: [{ cuenta_financiera_id: 'cf-1', monto_ars: 250, monto_usd: undefined }],
      }, ALCANCE);
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('conserva la fecha y observación de cada movimiento', async () => {
      const mockOperacion = { id: 'op-1', estado_financiero: 'PARCIAL' };
      vi.mocked(OperacionService.prototype.registrarPago).mockResolvedValue(mockOperacion as any);
      req.params = { id: 'op-1' };
      req.body = {
        cuentas: [
          { cuenta_financiera_id: 'cf-1', monto_ars: 200, fecha_efectiva: '2026-09-14', observacion: 'Efectivo' },
          { cuenta_financiera_id: 'cf-2', monto_ars: 50, fecha_efectiva: '2026-09-15', observacion: 'Transferencia' },
        ],
      };

      await controller.registrarPago(req, res as Response);

      expect(OperacionService.prototype.registrarPago).toHaveBeenCalledWith(TENANT_ID, 'op-1', {
        fecha_efectiva: undefined,
        observacion: undefined,
        cuentas: [
          { cuenta_financiera_id: 'cf-1', monto_ars: 200, monto_usd: undefined, fecha_efectiva: '2026-09-14', observacion: 'Efectivo' },
          { cuenta_financiera_id: 'cf-2', monto_ars: 50, monto_usd: undefined, fecha_efectiva: '2026-09-15', observacion: 'Transferencia' },
        ],
      }, ALCANCE);
    });

    it('rechaza un pago/cobro sin cuenta financiera', async () => {
      vi.mocked(OperacionService.prototype.registrarPago).mockClear();
      req.params = { id: 'op-1' };
      req.body = { cuentas: [] };

      await controller.registrarPago(req, res as Response);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(OperacionService.prototype.registrarPago).not.toHaveBeenCalled();
    });
  });

  describe('registrarImpactoStock', () => {
    it('registra varias líneas de stock con cantidades enteras', async () => {
      const mockOperacion = { id: 'op-1', estado_stock: 'PARCIAL' };
      vi.mocked(OperacionService.prototype.registrarImpactoStock).mockResolvedValue(mockOperacion as any);
      req.params = { id: 'op-1' };
      req.body = {
        items: [
          { operacion_detalle_id: 'detalle-1', cantidad: 2 },
          { operacion_detalle_id: 'detalle-2', cantidad: 1 },
        ],
      };

      await controller.registrarImpactoStock(req, res as Response);

      expect(OperacionService.prototype.registrarImpactoStock).toHaveBeenCalledWith(TENANT_ID, 'op-1', {
        items: [
          { operacion_detalle_id: 'detalle-1', cantidad: 2 },
          { operacion_detalle_id: 'detalle-2', cantidad: 1 },
        ],
      }, ALCANCE);
      expect(res.status).toHaveBeenCalledWith(200);
    });

    it('rechaza líneas duplicadas o cantidades fraccionarias antes de llamar al servicio', async () => {
      vi.mocked(OperacionService.prototype.registrarImpactoStock).mockClear();
      req.params = { id: 'op-1' };
      req.body = {
        items: [
          { operacion_detalle_id: 'detalle-1', cantidad: 1 },
          { operacion_detalle_id: 'detalle-1', cantidad: 1 },
        ],
      };

      await controller.registrarImpactoStock(req, res as Response);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(OperacionService.prototype.registrarImpactoStock).not.toHaveBeenCalled();
    });
  });

  describe('eliminarPago', () => {
    it('devuelve conflicto al intentar eliminar un pago registrado', async () => {
      const mensaje = 'Los pagos registrados forman parte del historial.';
      vi.mocked(OperacionService.prototype.eliminarPago).mockRejectedValue(new ConflictError(mensaje));
      req.params = { id: 'op-1', pagoId: 'pago-1' };

      await controller.eliminarPago(req, res as Response);

      expect(OperacionService.prototype.eliminarPago).toHaveBeenCalledWith(TENANT_ID, 'op-1', 'pago-1', ALCANCE);
      expect(res.status).toHaveBeenCalledWith(409);
      expect(res.json).toHaveBeenCalledWith({ status: 'error', message: mensaje });
    });

    it('devuelve 404 cuando el pago/cobro no existe', async () => {
      vi.mocked(OperacionService.prototype.eliminarPago).mockRejectedValue(new BusinessError('Pago/cobro no encontrado'));
      req.params = { id: 'op-1', pagoId: 'pago-inexistente' };

      await controller.eliminarPago(req, res as Response);

      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith({ status: 'error', message: 'Pago/cobro no encontrado' });
    });
  });

  describe('create', () => {
    const baseVenta = {
      tipo: 'venta',
      sucursal_id: 's-1',
      items: [{ producto_sucursal_id: 'ps-1', cantidad: 2 }],
      cuentas: [{ cuenta_financiera_id: 'cf-1', monto_ars: 1000 }],
      venta: { total_ars: 1000 },
    };

    it('debería crear una venta y retornar 201', async () => {
      const mockCreada = { id: 'op-1', tipo_nombre: 'Venta' };
      vi.mocked(OperacionService.prototype.crear).mockResolvedValue(mockCreada as any);

      req.body = baseVenta;
      await controller.create(req, res as Response);

      // El controller normaliza el modo de reparto antes de delegar al service.
      expect(OperacionService.prototype.crear).toHaveBeenCalledWith(TENANT_ID, AUTH_ID, {
        ...baseVenta,
        modo_reparto: 'monto',
      }, ALCANCE);
      expect(res.status).toHaveBeenCalledWith(201);
      expect(res.json).toHaveBeenCalledWith({ status: 'success', data: mockCreada });
    });

    it('debería crear una compra válida', async () => {
      const mockCreada = { id: 'op-2', tipo_nombre: 'Compra' };
      vi.mocked(OperacionService.prototype.crear).mockResolvedValue(mockCreada as any);

      req.body = {
        tipo: 'compra',
        items: [{ producto_id: 'p-1', cantidad: 5 }],
        compra: { proveedor_id: 'prov-1' },
      };
      await controller.create(req, res as Response);

      expect(res.status).toHaveBeenCalledWith(201);
    });

    it('acepta la recepción inicial en dos sucursales para la misma línea de compra', async () => {
      const crear = vi.mocked(OperacionService.prototype.crear);
      crear.mockResolvedValue({ id: 'op-2' } as never);
      const recepciones = [
        { sucursal_id: '00000000-0000-0000-0000-000000000020', items: [{ indice_item: 0, cantidad: 2 }] },
        { sucursal_id: '00000000-0000-0000-0000-000000000021', items: [{ indice_item: 0, cantidad: 3 }] },
      ];
      req.body = {
        tipo: 'compra',
        items: [{ producto_id: 'p-1', cantidad: 5 }],
        compra: { proveedor_id: 'prov-1' },
        recepciones,
      };
      await controller.create(req, res as Response);

      expect(res.status).toHaveBeenCalledWith(201);
      expect(crear).toHaveBeenLastCalledWith(TENANT_ID, AUTH_ID, expect.objectContaining({ recepciones }), ALCANCE);
    });

    it('rechaza cuando la suma de destinos supera la cantidad comprada', async () => {
      const crear = vi.mocked(OperacionService.prototype.crear).mockClear();
      req.body = {
        tipo: 'compra',
        items: [{ producto_id: 'p-1', cantidad: 5 }],
        compra: { proveedor_id: 'prov-1' },
        recepciones: [
          { sucursal_id: '00000000-0000-0000-0000-000000000020', items: [{ indice_item: 0, cantidad: 3 }] },
          { sucursal_id: '00000000-0000-0000-0000-000000000021', items: [{ indice_item: 0, cantidad: 3 }] },
        ],
      };
      await controller.create(req, res as Response);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(crear).not.toHaveBeenCalled();
    });

    it('rechaza una cantidad inicial a impactar superior a la cantidad comercial', async () => {
      vi.mocked(OperacionService.prototype.crear).mockClear();
      req.body = {
        ...baseVenta,
        items: [{ producto_sucursal_id: 'ps-1', cantidad: 2, cantidad_impactada_stock: 3 }],
      };

      await controller.create(req, res as Response);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(OperacionService.prototype.crear).not.toHaveBeenCalled();
    });

    it('debería crear un traslado válido', async () => {
      const mockCreada = { id: 'op-3', tipo_nombre: 'Traslado' };
      vi.mocked(OperacionService.prototype.crear).mockResolvedValue(mockCreada as any);

      req.body = {
        tipo: 'traslado',
        sucursal_id: 's-1',
        items: [{ producto_sucursal_id: 'ps-1', cantidad: 3 }],
        traslado: { sucursal_destino_id: 's-2' },
      };
      await controller.create(req, res as Response);

      expect(res.status).toHaveBeenCalledWith(201);
    });

    it('debería crear un movimiento válido', async () => {
      const mockCreada = { id: 'op-4', tipo_nombre: 'Movimiento' };
      vi.mocked(OperacionService.prototype.crear).mockResolvedValue(mockCreada as any);

      req.body = {
        tipo: 'movimiento',
        sucursal_id: 's-1',
        movimiento: { tipo: 'ingreso', monto_ars: 500 },
        cuentas: [{ cuenta_financiera_id: 'cf-1', monto_ars: 500 }],
      };
      await controller.create(req, res as Response);

      expect(res.status).toHaveBeenCalledWith(201);
    });

    it('debería retornar 400 si falta el campo tipo', async () => {
      req.body = { sucursal_id: 's-1' };
      await controller.create(req, res as Response);

      expect(res.status).toHaveBeenCalledWith(400);
    });

    it('debería retornar 400 si falta sucursal_id', async () => {
      req.body = { tipo: 'venta' };
      await controller.create(req, res as Response);

      expect(res.status).toHaveBeenCalledWith(400);
    });

    it('debería retornar 400 si items está vacío en una venta', async () => {
      req.body = { tipo: 'venta', sucursal_id: 's-1', items: [] };
      await controller.create(req, res as Response);

      expect(res.status).toHaveBeenCalledWith(400);
    });

    it('debería retornar 400 si falta compra.proveedor_id', async () => {
      req.body = {
        tipo: 'compra',
        sucursal_id: 's-1',
        items: [{ producto_sucursal_id: 'ps-1', cantidad: 1 }],
        compra: {},
      };
      await controller.create(req, res as Response);

      expect(res.status).toHaveBeenCalledWith(400);
    });

    it('debería retornar 400 si sucursal_destino_id es igual a sucursal_id en traslado', async () => {
      req.body = {
        tipo: 'traslado',
        sucursal_id: 's-1',
        items: [{ producto_sucursal_id: 'ps-1', cantidad: 1 }],
        traslado: { sucursal_destino_id: 's-1' },
      };
      await controller.create(req, res as Response);

      expect(res.status).toHaveBeenCalledWith(400);
    });

    it('debería retornar 400 si falta cuentas en movimiento', async () => {
      req.body = {
        tipo: 'movimiento',
        sucursal_id: 's-1',
        movimiento: { tipo: 'ingreso', monto_ars: 500 },
      };
      await controller.create(req, res as Response);

      expect(res.status).toHaveBeenCalledWith(400);
    });

    it('debería retornar 400 ante un BusinessError (ej. stock insuficiente)', async () => {
      vi.mocked(OperacionService.prototype.crear).mockRejectedValue(new BusinessError('Stock insuficiente para Cámara'));

      req.body = baseVenta;
      await controller.create(req, res as Response);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({ status: 'error', message: 'Stock insuficiente para Cámara' });
    });

    it('debería retornar 500 ante un error genérico', async () => {
      vi.mocked(OperacionService.prototype.crear).mockRejectedValue(new Error('DB Error'));

      req.body = baseVenta;
      await controller.create(req, res as Response);

      expect(res.status).toHaveBeenCalledWith(500);
      expect(res.json).toHaveBeenCalledWith({ status: 'error', message: 'DB Error' });
    });

    describe('reparto entre cuentas', () => {
      it('debería retornar 400 si modo_reparto no es válido', async () => {
        req.body = { ...baseVenta, modo_reparto: 'mitades' };
        await controller.create(req, res as Response);

        expect(res.status).toHaveBeenCalledWith(400);
      });

      it('debería retornar 400 si en modo porcentaje falta porcentaje_venta', async () => {
        req.body = {
          ...baseVenta,
          modo_reparto: 'porcentaje',
          cuentas: [{ cuenta_financiera_id: 'cf-1', monto_ars: 1000 }],
        };
        await controller.create(req, res as Response);

        expect(res.status).toHaveBeenCalledWith(400);
      });

      it('debería retornar 400 si en modo monto falta monto_ars', async () => {
        req.body = {
          ...baseVenta,
          modo_reparto: 'monto',
          cuentas: [{ cuenta_financiera_id: 'cf-1', porcentaje_venta: 100 }],
        };
        await controller.create(req, res as Response);

        expect(res.status).toHaveBeenCalledWith(400);
      });

      it('debería aceptar el reparto por porcentaje y propagar el modo al service', async () => {
        vi.mocked(OperacionService.prototype.crear).mockResolvedValue({ id: 'op-9' } as any);

        req.body = {
          ...baseVenta,
          modo_reparto: 'porcentaje',
          cuentas: [
            { cuenta_financiera_id: 'cf-1', porcentaje_venta: 50 },
            { cuenta_financiera_id: 'cf-2', porcentaje_venta: 50 },
          ],
        };
        await controller.create(req, res as Response);

        expect(res.status).toHaveBeenCalledWith(201);
        expect(OperacionService.prototype.crear).toHaveBeenCalledWith(
          TENANT_ID,
          AUTH_ID,
          expect.objectContaining({ modo_reparto: 'porcentaje' }),
          ALCANCE
        );
      });

      it('los movimientos siempre reparten por monto, sin exigir monto_ars suelto', async () => {
        vi.mocked(OperacionService.prototype.crear).mockResolvedValue({ id: 'op-10' } as any);

        req.body = {
          tipo: 'movimiento',
          sucursal_id: 's-1',
          movimiento: { tipo: 'ingreso' },
          cuentas: [{ cuenta_financiera_id: 'cf-1', monto_ars: 500 }],
        };
        await controller.create(req, res as Response);

        expect(res.status).toHaveBeenCalledWith(201);
        expect(OperacionService.prototype.crear).toHaveBeenCalledWith(
          TENANT_ID,
          AUTH_ID,
          expect.objectContaining({ modo_reparto: 'monto' }),
          ALCANCE
        );
      });

      it('debería retornar 400 si una cuenta viene sin cuenta_financiera_id', async () => {
        req.body = { ...baseVenta, cuentas: [{ monto_ars: 1000 }] };
        await controller.create(req, res as Response);

        expect(res.status).toHaveBeenCalledWith(400);
      });
    });
  });
});

