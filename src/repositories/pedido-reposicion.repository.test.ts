import { beforeEach, describe, expect, it, vi } from 'vitest';
import { pool } from '../config/db';
import { withTransaction } from '../utils/db-transaction';
import { ConflictError } from '../utils/errors';
import { SucursalAlcance } from '../services/sucursal-alcance.service';
import {
  PedidoReposicionRepository,
  proyectarPedidoSegunRol,
} from './pedido-reposicion.repository';
import {
  calcularDesgloseLinea,
  calcularEstadoLogisticoPedido,
  calcularEstadosCoincidentesPedido,
} from '../utils/reposicion-estados';

vi.mock('../utils/db-transaction', () => ({
  withTransaction: vi.fn(),
}));

const TENANT_ID = 'tenant-1';
const CENTRAL_ID = 'suc-central';
const PDV_NORTE_ID = 'suc-norte';

const alcanceCentral: SucursalAlcance = {
  authId: 'auth-central',
  usuarioId: 'user-central',
  tenantId: TENANT_ID,
  sucursalIds: [CENTRAL_ID],
  sucursalesActivasIds: [CENTRAL_ID],
  centralSucursalId: CENTRAL_ID,
  tieneAccesoCentral: true,
};

const alcancePdv: SucursalAlcance = {
  authId: 'auth-pdv',
  usuarioId: 'user-pdv',
  tenantId: TENANT_ID,
  sucursalIds: [PDV_NORTE_ID],
  sucursalesActivasIds: [PDV_NORTE_ID],
  centralSucursalId: CENTRAL_ID,
  tieneAccesoCentral: false,
};

const alcanceAdminMulti: SucursalAlcance = {
  authId: 'auth-admin',
  usuarioId: 'user-admin',
  tenantId: TENANT_ID,
  sucursalIds: [CENTRAL_ID, PDV_NORTE_ID],
  sucursalesActivasIds: [CENTRAL_ID, PDV_NORTE_ID],
  centralSucursalId: CENTRAL_ID,
  tieneAccesoCentral: true,
};

describe('reposicion-estados y privacidad por rol', () => {
  it('calcula buckets exactos y dualidad parcial incluso en recepción parcial', () => {
    const linea = {
      cantidad: 10,
      cantidad_asignada: 8,
      cantidad_en_compra: 2,
      cantidad_enviada: 5,
      cantidad_recibida: 3,
    };
    expect(calcularDesgloseLinea(linea)).toEqual({
      sin_stock: 2,
      asignado_sin_enviar: 3,
      enviado: 2,
      recibido: 3,
    });
    expect(calcularEstadoLogisticoPedido([linea], true)).toBe('parcial');
    expect(calcularEstadosCoincidentesPedido([linea], true)).toEqual(
      expect.arrayContaining([
        'sin_stock',
        'en_revision',
        'asignado_sin_enviar',
        'enviado',
        'recibido',
        'parcial',
      ])
    );
  });

  it('distingue sin_stock editable vs en_revision cuando aún no hay unidades asignadas', () => {
    const lineas = [{ cantidad: 10, cantidad_asignada: 0, cantidad_enviada: 0, cantidad_recibida: 0 }];
    expect(calcularEstadoLogisticoPedido(lineas, false)).toBe('sin_stock');
    expect(calcularEstadoLogisticoPedido(lineas, true)).toBe('en_revision');
  });

  it('oculta estrictamente los estados internos de Compras cuando proyecta para PDV', () => {
    const rawPedido = {
      id: 'pr-1',
      numero: 'PR-0001',
      tenant_id: TENANT_ID,
      sucursal_id: PDV_NORTE_ID,
      sucursal_nombre: 'Sucursal Norte',
      usuario_id: 'user-pdv',
      usuario_nombre: 'Donatella',
      proveedor_id: 'prov-1',
      proveedor_nombre: 'Dahua',
      urgencia: 'alta',
      notas: 'Urgente',
      en_revision: true,
      estado: 'en_revision',
      compras_count: 1,
      compras: [{ id: 'op-compra-1' }],
      fecha: '2026-12-07T10:00:00Z',
      items: [
        {
          id: 'linea-1',
          producto_sucursal_id: 'ps-norte-1',
          producto_id: 'prod-1',
          producto_codigo: 'PROD-001',
          producto_nombre: 'Alambre',
          cantidad: 15,
          cantidad_asignada: 5,
          cantidad_en_compra: 10,
          cantidad_enviada: 0,
          cantidad_recibida: 0,
          estado_compras: 'procesado_compra',
          procesado_compras_at: '2026-12-07T11:00:00Z',
          nota_compras: 'Pedido a proveedor X',
        },
      ],
    };

    const vistaPdv = proyectarPedidoSegunRol(rawPedido, false);
    expect(vistaPdv).not.toHaveProperty('compras');
    expect(vistaPdv).not.toHaveProperty('compras_count');
    expect(vistaPdv).not.toHaveProperty('proveedor_id');
    expect(vistaPdv).not.toHaveProperty('proveedor_nombre');
    expect(vistaPdv.resumen_cantidades).not.toHaveProperty('en_compra');
    expect(vistaPdv.items[0]).not.toHaveProperty('estado_compras');
    expect(vistaPdv.items[0]).not.toHaveProperty('nota_compras');
    expect(vistaPdv.items[0]).not.toHaveProperty('procesado_compras_at');
    expect(vistaPdv.items[0]).not.toHaveProperty('cantidad_en_compra');
    expect(vistaPdv.items[0]).not.toHaveProperty('pendiente_compras');

    const vistaCentral = proyectarPedidoSegunRol(rawPedido, true);
    expect(vistaCentral.items[0].estado_compras).toBe('procesado_compra');
    expect(vistaCentral.items[0].cantidad_en_compra).toBe(10);
    expect(vistaCentral.items[0].pendiente_compras).toBe(0);
    expect(vistaCentral.resumen_cantidades.en_compra).toBe(10);
  });
});

describe('PedidoReposicionRepository', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('impide a un usuario solo PDV operar en modo Central', async () => {
    const repo = new PedidoReposicionRepository();
    await expect(
      repo.resolverContexto(TENANT_ID, alcancePdv, { modo: 'central' })
    ).rejects.toMatchObject({ status: 403, code: 'SIN_PERMISO' });
  });

  it('permite a un usuario multi-sucursal alternar entre modo Central y modo PDV', async () => {
    const repo = new PedidoReposicionRepository();
    await expect(
      repo.resolverContexto(TENANT_ID, alcanceAdminMulti, { modo: 'central' })
    ).resolves.toMatchObject({ esCentral: true, sucursalIdsVisibles: undefined });

    await expect(
      repo.resolverContexto(TENANT_ID, alcanceAdminMulti, {
        modo: 'pdv',
        contextoSucursalId: PDV_NORTE_ID,
      })
    ).resolves.toMatchObject({ esCentral: false, sucursalIdsVisibles: [PDV_NORTE_ID] });
  });

  it('bloquea la edición del pedido una vez marcado En Revisión', async () => {
    const client = {
      query: vi
        .fn()
        .mockResolvedValueOnce({
          rows: [{ id: 'pr-1', sucursal_id: PDV_NORTE_ID, estado: 'en_revision', en_revision: true }],
        })
        .mockResolvedValueOnce({ rows: [{ procesado: false }] }),
    };
    vi.mocked(withTransaction).mockImplementation((cb) => cb(client as never));

    const repo = new PedidoReposicionRepository();
    await expect(
      repo.actualizar(
        TENANT_ID,
        'pr-1',
        { urgencia: 'critica', items: [{ producto_sucursal_id: 'ps-1', cantidad: 5 }] },
        alcancePdv,
        { modo: 'pdv', contextoSucursalId: PDV_NORTE_ID }
      )
    ).rejects.toThrow(ConflictError);
  });

  it('asignarTrasladoLote descuenta disponible y suma reservada en Casa Central atómicamente', async () => {
    const client = {
      query: vi
        .fn()
        // 1. SELECT stocksCentral FOR UPDATE
        .mockResolvedValueOnce({
          rows: [{ id: 'ps-central-1', producto_id: 'prod-1', cantidad_disponible: 10, producto_nombre: 'Alambre' }],
        })
        // 2. SELECT lineasRows FOR UPDATE
        .mockResolvedValueOnce({
          rows: [
            {
              id: 'linea-1',
              pedido_reposicion_id: 'pr-1',
              pedido_numero: 'PR-0001',
              pedido_estado: 'sin_stock',
              producto_id: 'prod-1',
              cantidad: 10,
              cantidad_asignada: 0,
              cantidad_en_compra: 0,
              estado_compras: 'pendiente',
            },
          ],
        })
        .mockResolvedValue({ rows: [] }),
    };
    vi.mocked(withTransaction).mockImplementation((cb) => cb(client as never));

    const repo = new PedidoReposicionRepository();
    const res = await repo.asignarTrasladoLote(TENANT_ID, alcanceCentral, {
      productos: [
        {
          producto_id: 'prod-1',
          asignaciones: [{ linea_id: 'linea-1', cantidad: 6 }],
        },
      ],
    });

    expect(res).toEqual({
      productos_procesados: 1,
      unidades_asignadas: 6,
      pedidos_actualizados: 1,
    });
    expect(client.query).toHaveBeenCalledWith(
      expect.stringContaining('cantidad_disponible = cantidad_disponible - $1'),
      [6, 'ps-central-1']
    );
    expect(client.query).toHaveBeenCalledWith(
      expect.stringContaining('SET cantidad_asignada    = $1'),
      [6, 'procesado_parcial', false, 'linea-1']
    );
  });

  it('asignarTrasladoLote rechaza con 409 STOCK_INSUFICIENTE cuando el stock disponible no alcanza', async () => {
    const client = {
      query: vi.fn().mockResolvedValueOnce({
        rows: [{ id: 'ps-central-1', producto_id: 'prod-1', cantidad_disponible: 3, producto_nombre: 'Alambre' }],
      }),
    };
    vi.mocked(withTransaction).mockImplementation((cb) => cb(client as never));

    const repo = new PedidoReposicionRepository();
    await expect(
      repo.asignarTrasladoLote(TENANT_ID, alcanceCentral, {
        productos: [{ producto_id: 'prod-1', asignaciones: [{ linea_id: 'linea-1', cantidad: 5 }] }],
      })
    ).rejects.toMatchObject({ status: 409, code: 'STOCK_INSUFICIENTE' });
  });

  it('comprarYAsignarLote crea Operación Compra y deja las unidades en cantidad_en_compra', async () => {
    const client = {
      query: vi
        .fn()
        // 1. proveedor
        .mockResolvedValueOnce({ rows: [{ id: 'prov-1' }] })
        // 2. producto_catalogo
        .mockResolvedValueOnce({
          rows: [{ id: 'prod-1', nombre: 'Alambre', costo_reposicion_base_ars_resuelto: '1500.00' }],
        })
        // 3. lineas pedido FOR UPDATE
        .mockResolvedValueOnce({
          rows: [
            {
              id: 'linea-1',
              pedido_reposicion_id: 'pr-1',
              pedido_numero: 'PR-0001',
              pedido_estado: 'sin_stock',
              producto_id: 'prod-1',
              cantidad: 10,
              cantidad_asignada: 0,
              cantidad_en_compra: 0,
              estado_compras: 'pendiente',
            },
          ],
        })
        // 4. tipo_operacion Compra
        .mockResolvedValueOnce({ rows: [{ id: 'tipo-compra' }] })
        // 5. INSERT operacion
        .mockResolvedValueOnce({ rows: [{ id: 'op-compra-1', numero: 'OP-CENTRAL-000001' }] })
        // 6. INSERT operacion_detalle
        .mockResolvedValueOnce({ rows: [{ id: 'od-1' }] })
        .mockResolvedValue({ rows: [] }),
    };
    vi.mocked(withTransaction).mockImplementation((cb) => cb(client as never));

    const repo = new PedidoReposicionRepository();
    const res = await repo.comprarYAsignarLote(TENANT_ID, alcanceCentral, {
      proveedor_id: 'prov-1',
      productos: [
        {
          producto_id: 'prod-1',
          cantidad_comprar: 15,
          asignaciones: [{ linea_id: 'linea-1', cantidad: 10 }],
        },
      ],
    });

    expect(res).toMatchObject({
      compra_operacion_id: 'op-compra-1',
      compra_numero: 'OP-CENTRAL-000001',
      unidades_compradas: 15,
      unidades_asignadas: 10,
      excedente_stock: 5,
    });
    expect(client.query).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO public.pedido_reposicion_compra_asignacion'),
      ['od-1', 'linea-1', 10]
    );
    expect(client.query).toHaveBeenCalledWith(
      expect.stringContaining('SET cantidad_en_compra   = $1'),
      [10, 'procesado_compra', true, 'linea-1']
    );
  });

  it('enviarRemito descuenta cantidad_reservada en Central y genera Traslado EN_TRANSITO + REM', async () => {
    const client = {
      query: vi
        .fn()
        // 1. pedido FOR UPDATE
        .mockResolvedValueOnce({ rows: [{ id: 'pr-1', sucursal_id: PDV_NORTE_ID, estado: 'asignado_sin_enviar' }] })
        // 2. usuario_sucursal Central
        .mockResolvedValueOnce({ rows: [{ id: 'us-central' }] })
        // 3. lineas FOR UPDATE
        .mockResolvedValueOnce({
          rows: [
            {
              id: 'linea-1',
              cantidad: 10,
              cantidad_asignada: 10,
              cantidad_enviada: 0,
              producto_id: 'prod-1',
              producto_nombre: 'Alambre',
            },
          ],
        })
        // 4. stocksCentral FOR UPDATE
        .mockResolvedValueOnce({ rows: [{ id: 'ps-central-1', producto_id: 'prod-1', cantidad_reservada: 10 }] })
        // 5. tipo_operacion Traslado
        .mockResolvedValueOnce({ rows: [{ id: 'tipo-traslado' }] })
        // 6. INSERT operacion
        .mockResolvedValueOnce({ rows: [{ id: 'op-traslado-1' }] })
        // 7. INSERT traslado
        .mockResolvedValueOnce({ rows: [] })
        // 8. siguiente_numero_operacion REM
        .mockResolvedValueOnce({ rows: [{ numero: '7' }] })
        // 9. INSERT pedido_reposicion_remito
        .mockResolvedValueOnce({ rows: [{ id: 'remito-1' }] })
        // 10. UPDATE producto_sucursal cantidad_reservada - enviar
        .mockResolvedValueOnce({ rows: [] })
        // 11. UPDATE pedido_reposicion_detalle cantidad_enviada + enviar
        .mockResolvedValueOnce({ rows: [] })
        // 12. INSERT operacion_detalle
        .mockResolvedValueOnce({ rows: [{ id: 'od-traslado-1' }] })
        .mockResolvedValue({ rows: [] }),
    };
    vi.mocked(withTransaction).mockImplementation((cb) => cb(client as never));

    const repo = new PedidoReposicionRepository();
    vi.spyOn(repo, 'findById').mockResolvedValue({ id: 'pr-1' } as never);

    await repo.enviarRemito(TENANT_ID, 'pr-1', [{ linea_id: 'linea-1', cantidad: 4 }], alcanceCentral);

    expect(client.query).toHaveBeenCalledWith(
      expect.stringContaining('SET cantidad_reservada = cantidad_reservada - $1'),
      [4, 'ps-central-1']
    );
    expect(client.query).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO public.pedido_reposicion_remito'),
      [TENANT_ID, 'pr-1', 'op-traslado-1', 'REM-000007', 'user-central']
    );
  });

  it('confirmarRecepcion parcial suma stock disponible en PDV y mantiene el remanente en tránsito', async () => {
    const client = {
      query: vi
        .fn()
        // 1. pedido FOR UPDATE
        .mockResolvedValueOnce({ rows: [{ id: 'pr-1', sucursal_id: PDV_NORTE_ID, estado: 'parcial' }] })
        // 2. lineas FOR UPDATE
        .mockResolvedValueOnce({
          rows: [
            {
              id: 'linea-1',
              producto_sucursal_id: 'ps-norte-1',
              cantidad: 10,
              cantidad_enviada: 4,
              cantidad_recibida: 0,
              producto_nombre: 'Alambre',
            },
          ],
        })
        // 3. stocksPdv FOR UPDATE
        .mockResolvedValueOnce({ rows: [{ id: 'ps-norte-1' }] })
        // 4. UPDATE ps_pdv cantidad_disponible + recibir
        .mockResolvedValueOnce({ rows: [] })
        // 5. UPDATE prd cantidad_recibida + recibir
        .mockResolvedValueOnce({ rows: [] })
        // 6. SELECT remitoDetalles
        .mockResolvedValueOnce({
          rows: [
            {
              id: 'rd-1',
              operacion_detalle_id: 'od-traslado-1',
              traslado_operacion_id: 'op-traslado-1',
              cantidad_enviada: 4,
              cantidad_recibida: 0,
            },
          ],
        })
        // 7. UPDATE remito_detalle
        .mockResolvedValueOnce({ rows: [] })
        // 8. UPDATE operacion_detalle
        .mockResolvedValueOnce({ rows: [] })
        // 9. siguiente_numero_operacion REM
        .mockResolvedValueOnce({ rows: [{ numero: '8' }] })
        // 10. INSERT operacion_documento INGRESO_TRASLADO
        .mockResolvedValueOnce({ rows: [] })
        // 11. SELECT completo = false (3 of 4 received)
        .mockResolvedValueOnce({ rows: [{ completo: false }] })
        .mockResolvedValue({ rows: [] }),
    };
    vi.mocked(withTransaction).mockImplementation((cb) => cb(client as never));

    const repo = new PedidoReposicionRepository();
    vi.spyOn(repo, 'findById').mockResolvedValue({ id: 'pr-1' } as never);

    await repo.confirmarRecepcion(
      TENANT_ID,
      'pr-1',
      [{ linea_id: 'linea-1', cantidad: 3 }],
      alcancePdv
    );

    expect(client.query).toHaveBeenCalledWith(
      expect.stringContaining('SET cantidad_disponible = cantidad_disponible + $1'),
      [3, 'ps-norte-1']
    );
    expect(
      client.query.mock.calls.some(([sql]) => String(sql).includes("SET etapa = 'RECIBIDO'"))
    ).toBe(false);
  });
});
