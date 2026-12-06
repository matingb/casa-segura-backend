import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ClienteService } from './cliente.service';
import { ClienteRepository } from '../repositories/cliente.repository';

vi.mock('../repositories/cliente.repository');

describe('Región obligatoria al crear cliente', () => {
  const service = new ClienteService();

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(ClienteRepository.prototype.sucursalesInvalidas).mockResolvedValue([]);
    vi.mocked(ClienteRepository.prototype.regionesInvalidas).mockResolvedValue([]);
  });

  it('exige una región por cada sucursal al crear', async () => {
    await expect(
      service.createCliente({ nombre: 'Cliente', sucursal_ids: ['s1'] }, 'tenant')
    ).rejects.toThrow('Seleccioná una región para cada sucursal del cliente.');
    expect(ClienteRepository.prototype.create).not.toHaveBeenCalled();
  });

  it('rechaza regiones que no pertenecen a la sucursal o están inactivas', async () => {
    vi.mocked(ClienteRepository.prototype.regionesInvalidas).mockResolvedValue([
      { sucursal_id: 's1', region_id: 'r-otra' },
    ]);

    await expect(
      service.createCliente(
        {
          nombre: 'Cliente',
          sucursal_ids: ['s1'],
          regiones_por_sucursal: [{ sucursal_id: 's1', region_id: 'r-otra' }],
        },
        'tenant'
      )
    ).rejects.toThrow('La región seleccionada no pertenece a la sucursal o no está activa.');
    expect(ClienteRepository.prototype.create).not.toHaveBeenCalled();
  });

  it('envía sucursal_ids y regiones_por_sucursal al repository cuando son válidas', async () => {
    vi.mocked(ClienteRepository.prototype.create).mockResolvedValue({ id: 'c1' } as never);

    await service.createCliente(
      {
        nombre: 'Cliente Mendoza',
        sucursal_ids: ['s-mza'],
        regiones_por_sucursal: [{ sucursal_id: 's-mza', region_id: 'r-cuyo' }],
      },
      'tenant'
    );

    expect(ClienteRepository.prototype.create).toHaveBeenCalledWith(
      expect.objectContaining({
        sucursal_ids: ['s-mza'],
        regiones_por_sucursal: [{ sucursal_id: 's-mza', region_id: 'r-cuyo' }],
      }),
      undefined,
      undefined
    );
  });
});
