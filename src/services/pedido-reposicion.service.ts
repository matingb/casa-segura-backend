import {
  CantidadPorLineaInput,
  LoteCompraInput,
  LoteTrasladoInput,
  OpcionesContextoReposicion,
  PedidoReposicionActualizarData,
  PedidoReposicionCrearData,
  PedidoReposicionFiltros,
  PedidoReposicionRepository,
} from '../repositories/pedido-reposicion.repository';
import { NivelUrgencia, OrdenReposicion } from '../utils/reposicion-estados';
import { SucursalAlcance, exigirSucursal, recursoNoDisponible } from './sucursal-alcance.service';

export class PedidoReposicionService {
  private repo = new PedidoReposicionRepository();

  async obtenerContexto(tenantId: string, alcance: SucursalAlcance) {
    return this.repo.obtenerContextoUsuario(tenantId, alcance);
  }

  async getAll(
    tenantId: string,
    sucursalId?: string,
    alcance?: SucursalAlcance,
    opciones?: OpcionesContextoReposicion,
    filtros?: PedidoReposicionFiltros
  ) {
    const contexto = await this.repo.resolverContexto(tenantId, alcance, opciones);
    return this.repo.findAll(
      tenantId,
      sucursalId,
      contexto.sucursalIdsVisibles,
      contexto.esCentral,
      filtros
    );
  }

  async getPaginated(
    tenantId: string,
    limit: number,
    offset: number,
    sucursalId?: string,
    alcance?: SucursalAlcance,
    opciones?: OpcionesContextoReposicion
  ) {
    const contexto = await this.repo.resolverContexto(tenantId, alcance, opciones);
    return this.repo.findPaginated(
      tenantId,
      limit,
      offset,
      sucursalId,
      contexto.sucursalIdsVisibles,
      contexto.esCentral
    );
  }

  async getPaginatedWithTotal(
    tenantId: string,
    limit: number,
    offset: number,
    sucursalId?: string,
    filtros?: PedidoReposicionFiltros,
    sortBy?: string,
    sortDir?: string,
    alcance?: SucursalAlcance,
    opciones?: OpcionesContextoReposicion
  ) {
    const contexto = await this.repo.resolverContexto(tenantId, alcance, opciones);
    return this.repo.findPaginatedWithTotal(
      tenantId,
      limit,
      offset,
      sucursalId,
      filtros,
      sortBy,
      sortDir,
      contexto.sucursalIdsVisibles,
      contexto.esCentral
    );
  }

  async getById(
    tenantId: string,
    id: string,
    alcance?: SucursalAlcance,
    opciones?: OpcionesContextoReposicion
  ) {
    return this.repo.findById(tenantId, id, alcance, opciones);
  }

  async getValoresUnicos(
    tenantId: string,
    campo: string,
    alcance?: SucursalAlcance,
    opciones?: OpcionesContextoReposicion
  ) {
    const contexto = await this.repo.resolverContexto(tenantId, alcance, opciones);
    if (!contexto.esCentral && campo === 'proveedor') {
      return [];
    }
    return this.repo.findValoresUnicos(tenantId, campo, contexto.sucursalIdsVisibles);
  }

  async crear(
    tenantId: string,
    usuarioId: string,
    data: PedidoReposicionCrearData,
    alcance?: SucursalAlcance,
    opciones?: OpcionesContextoReposicion
  ) {
    const sucursalId = await this.repo.resolverSucursalDeItems(tenantId, data.items, data.sucursal_id);
    if (!sucursalId) throw recursoNoDisponible();
    if (alcance) {
      const contexto = await this.repo.resolverContexto(tenantId, alcance, opciones);
      if (!contexto.esCentral) {
        exigirSucursal(alcance, sucursalId, true);
      }
    }
    return this.repo.insert(tenantId, usuarioId, sucursalId, data, alcance, opciones);
  }

  async actualizar(
    tenantId: string,
    id: string,
    data: PedidoReposicionActualizarData,
    alcance: SucursalAlcance,
    opciones?: OpcionesContextoReposicion
  ) {
    return this.repo.actualizar(tenantId, id, data, alcance, opciones);
  }

  async marcarEnRevision(tenantId: string, id: string, alcance: SucursalAlcance) {
    return this.repo.marcarEnRevision(tenantId, id, alcance);
  }

  async obtenerComprasAgregadas(
    tenantId: string,
    alcance: SucursalAlcance,
    filtros?: {
      search?: string;
      sucursalId?: string;
      urgencia?: NivelUrgencia;
      orden?: OrdenReposicion;
    }
  ) {
    return this.repo.obtenerComprasAgregadas(tenantId, alcance, filtros);
  }

  async asignarTrasladoLote(tenantId: string, alcance: SucursalAlcance, data: LoteTrasladoInput) {
    return this.repo.asignarTrasladoLote(tenantId, alcance, data);
  }

  async comprarYAsignarLote(tenantId: string, alcance: SucursalAlcance, data: LoteCompraInput) {
    return this.repo.comprarYAsignarLote(tenantId, alcance, data);
  }

  async liberarReservas(
    tenantId: string,
    id: string,
    items: CantidadPorLineaInput[],
    alcance: SucursalAlcance
  ) {
    return this.repo.liberarReservas(tenantId, id, items, alcance);
  }

  async enviarRemito(
    tenantId: string,
    id: string,
    items: CantidadPorLineaInput[],
    alcance: SucursalAlcance
  ) {
    return this.repo.enviarRemito(tenantId, id, items, alcance);
  }

  async confirmarRecepcion(
    tenantId: string,
    id: string,
    items: CantidadPorLineaInput[],
    alcance: SucursalAlcance,
    opciones?: OpcionesContextoReposicion
  ) {
    return this.repo.confirmarRecepcion(tenantId, id, items, alcance, opciones);
  }
}
