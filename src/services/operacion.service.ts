import {
  OperacionRepository,
  OperacionCrearData,
  OperacionFiltros,
  RegistrarImpactoStockData,
  RegistrarPagoData,
} from '../repositories/operacion.repository';
import { SucursalAlcance } from './sucursal-alcance.service';

const TIPO_NOMBRE: Record<string, OperacionCrearData['tipo']> = {
  compra: 'Compra',
  venta: 'Venta',
  traslado: 'Traslado',
  movimiento: 'Movimiento',
};

export class OperacionService {
  private repo = new OperacionRepository();

  async getAll(
    tenantId: string,
    sucursalId?: string,
    tipoId?: string,
    estado: OperacionFiltros['estado'] = 'activas',
    alcance?: SucursalAlcance
  ) {
    return this.repo.findAll(tenantId, sucursalId, tipoId, estado, alcance?.sucursalIds);
  }

  async getPaginated(
    tenantId: string,
    limit: number,
    offset: number,
    sucursalId?: string,
    tipoId?: string,
    estado: OperacionFiltros['estado'] = 'activas',
    alcance?: SucursalAlcance
  ) {
    return this.repo.findPaginated(tenantId, limit, offset, sucursalId, tipoId, estado, alcance?.sucursalIds);
  }

  async getPaginatedWithTotal(
    tenantId: string,
    limit: number,
    offset: number,
    sucursalId?: string,
    tipoId?: string,
    filtros?: OperacionFiltros,
    sortBy?: string,
    sortDir?: string,
    estado: OperacionFiltros['estado'] = 'activas',
    alcance?: SucursalAlcance
  ) {
    return this.repo.findPaginatedWithTotal(
      tenantId, limit, offset, sucursalId, tipoId, filtros, sortBy, sortDir, estado, alcance?.sucursalIds
    );
  }

  async getValoresUnicos(tenantId: string, campo: string, alcance?: SucursalAlcance) {
    return this.repo.findValoresUnicos(tenantId, campo, alcance?.sucursalIds);
  }

  async getById(tenantId: string, id: string, alcance?: SucursalAlcance) {
    return this.repo.findById(tenantId, id, alcance);
  }

  async crear(
    tenantId: string,
    authId: string,
    body: Omit<OperacionCrearData, 'tipo'> & { tipo: string },
    alcance: SucursalAlcance
  ) {
    const tipo = TIPO_NOMBRE[body.tipo];
    return this.repo.crear(tenantId, authId, { ...body, tipo }, alcance);
  }

  async cancelar(tenantId: string, authId: string, id: string, alcance?: SucursalAlcance) {
    return this.repo.cancelar(tenantId, authId, id, alcance);
  }

  async registrarImpactoStock(tenantId: string, id: string, data: RegistrarImpactoStockData, alcance?: SucursalAlcance) {
    return this.repo.registrarImpactoStock(tenantId, id, data, alcance);
  }

  async registrarPago(tenantId: string, id: string, data: RegistrarPagoData, alcance?: SucursalAlcance) {
    return this.repo.registrarPago(tenantId, id, data, alcance);
  }

  async eliminarPago(tenantId: string, id: string, pagoId: string, alcance?: SucursalAlcance) {
    return this.repo.eliminarPago(tenantId, id, pagoId, alcance);
  }
}

