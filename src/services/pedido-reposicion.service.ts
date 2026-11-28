import { PedidoReposicionRepository, PedidoReposicionCrearData, PedidoReposicionFiltros } from '../repositories/pedido-reposicion.repository';
import { SucursalAlcance, exigirSucursal, recursoNoDisponible } from './sucursal-alcance.service';

export class PedidoReposicionService {
  private repo = new PedidoReposicionRepository();

  async getAll(tenantId: string, sucursalId?: string, alcance?: SucursalAlcance) {
    return this.repo.findAll(tenantId, sucursalId, alcance?.sucursalIds);
  }

  async getPaginated(tenantId: string, limit: number, offset: number, sucursalId?: string, alcance?: SucursalAlcance) {
    return this.repo.findPaginated(tenantId, limit, offset, sucursalId, alcance?.sucursalIds);
  }

  async getPaginatedWithTotal(
    tenantId: string,
    limit: number,
    offset: number,
    sucursalId?: string,
    filtros?: PedidoReposicionFiltros,
    sortBy?: string,
    sortDir?: string,
    alcance?: SucursalAlcance
  ) {
    return this.repo.findPaginatedWithTotal(
      tenantId, limit, offset, sucursalId, filtros, sortBy, sortDir, alcance?.sucursalIds
    );
  }

  async getById(tenantId: string, id: string, alcance?: SucursalAlcance) {
    return this.repo.findById(tenantId, id, alcance);
  }

  async getValoresUnicos(tenantId: string, campo: string, alcance?: SucursalAlcance) {
    return this.repo.findValoresUnicos(tenantId, campo, alcance?.sucursalIds);
  }

  async crear(tenantId: string, usuarioId: string, data: PedidoReposicionCrearData, alcance?: SucursalAlcance) {
    const sucursalId = await this.repo.resolverSucursalDeItems(tenantId, data.items, data.sucursal_id);
    if (!sucursalId) throw recursoNoDisponible();
    if (alcance) {
      exigirSucursal(alcance, sucursalId, true);
    }
    return this.repo.insert(tenantId, usuarioId, sucursalId, data);
  }
}
