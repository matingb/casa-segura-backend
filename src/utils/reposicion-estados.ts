import type { PoolClient } from 'pg';

export type NivelUrgencia = 'critica' | 'alta' | 'media' | 'baja';

export type EstadoComprasLinea =
  | 'pendiente'
  | 'procesado_stock'
  | 'procesado_compra'
  | 'procesado_parcial';

export type BucketEtapaPedido =
  | 'sin_stock'
  | 'asignado_sin_enviar'
  | 'enviado'
  | 'recibido';

export type EstadoLogisticoPedido =
  | BucketEtapaPedido
  | 'en_revision'
  | 'parcial'
  | 'cancelado';

export type OrdenReposicion = 'fecha' | 'prioridad';
export type ModoContextoReposicion = 'central' | 'pdv';

export const NIVELES_URGENCIA: readonly NivelUrgencia[] = ['critica', 'alta', 'media', 'baja'];

export const PESO_URGENCIA: Record<NivelUrgencia, number> = {
  critica: 4,
  alta: 3,
  media: 2,
  baja: 1,
};

export interface ContadoresLineaPedido {
  cantidad: number;
  cantidad_asignada: number;
  cantidad_en_compra?: number;
  cantidad_enviada: number;
  cantidad_recibida: number;
}

export interface DesgloseBucketsPedido {
  sin_stock: number;
  asignado_sin_enviar: number;
  enviado: number;
  recibido: number;
}

export function esUrgenciaValida(valor: unknown): valor is NivelUrgencia {
  return typeof valor === 'string' && (NIVELES_URGENCIA as readonly string[]).includes(valor);
}

export function calcularDesgloseLinea(linea: ContadoresLineaPedido): DesgloseBucketsPedido {
  const solicitado = Math.max(0, Number(linea.cantidad) || 0);
  const recibido = Math.min(solicitado, Math.max(0, Number(linea.cantidad_recibida) || 0));
  const enviado = Math.min(solicitado, Math.max(recibido, Number(linea.cantidad_enviada) || 0));
  const asignado = Math.min(solicitado, Math.max(enviado, Number(linea.cantidad_asignada) || 0));

  return {
    sin_stock: Math.max(0, solicitado - asignado),
    asignado_sin_enviar: Math.max(0, asignado - enviado),
    enviado: Math.max(0, enviado - recibido),
    recibido,
  };
}

export function calcularDesglosePedido(lineas: ContadoresLineaPedido[]): DesgloseBucketsPedido {
  const total: DesgloseBucketsPedido = {
    sin_stock: 0,
    asignado_sin_enviar: 0,
    enviado: 0,
    recibido: 0,
  };
  for (const linea of lineas) {
    const b = calcularDesgloseLinea(linea);
    total.sin_stock += b.sin_stock;
    total.asignado_sin_enviar += b.asignado_sin_enviar;
    total.enviado += b.enviado;
    total.recibido += b.recibido;
  }
  return total;
}

export function calcularEstadoComprasLinea(
  cantidad: number,
  cantidadAsignada: number,
  cantidadEnCompra: number,
  origenUltimoCambio: 'stock' | 'compra' | 'liberacion' = 'stock',
  estadoPrevio: EstadoComprasLinea = 'pendiente'
): EstadoComprasLinea {
  const cubierto = cantidadAsignada + cantidadEnCompra;
  if (cubierto <= 0) return 'pendiente';
  if (cubierto < cantidad) return 'procesado_parcial';
  if (origenUltimoCambio === 'compra' || cantidadEnCompra > 0) return 'procesado_compra';
  if (origenUltimoCambio === 'liberacion' && estadoPrevio === 'procesado_compra') return 'procesado_compra';
  return 'procesado_stock';
}

export function calcularEstadoLogisticoPedido(
  lineas: ContadoresLineaPedido[],
  enRevision = false,
  estadoActual?: string
): EstadoLogisticoPedido {
  if (estadoActual === 'cancelado') return 'cancelado';

  const totalSolicitado = lineas.reduce((acc, l) => acc + Math.max(0, Number(l.cantidad) || 0), 0);
  const b = calcularDesglosePedido(lineas);

  if (totalSolicitado > 0 && b.recibido >= totalSolicitado) {
    return 'recibido';
  }
  if (b.sin_stock >= totalSolicitado) {
    return enRevision ? 'en_revision' : 'sin_stock';
  }
  if (b.enviado >= totalSolicitado) {
    return 'enviado';
  }
  if (b.asignado_sin_enviar >= totalSolicitado) {
    return 'asignado_sin_enviar';
  }
  return 'parcial';
}

export function calcularEstadosCoincidentesPedido(
  lineas: ContadoresLineaPedido[],
  enRevision = false,
  estadoActual?: string
): EstadoLogisticoPedido[] {
  if (estadoActual === 'cancelado') return ['cancelado'];

  const b = calcularDesglosePedido(lineas);
  const bucketsActivos: BucketEtapaPedido[] = [];
  if (b.sin_stock > 0) bucketsActivos.push('sin_stock');
  if (b.asignado_sin_enviar > 0) bucketsActivos.push('asignado_sin_enviar');
  if (b.enviado > 0) bucketsActivos.push('enviado');
  if (b.recibido > 0) bucketsActivos.push('recibido');

  const estados = new Set<EstadoLogisticoPedido>(bucketsActivos);
  if (bucketsActivos.length === 0) {
    estados.add(enRevision ? 'en_revision' : 'sin_stock');
  }
  if (enRevision && b.sin_stock > 0) {
    estados.add('en_revision');
  }
  if (bucketsActivos.length > 1) {
    estados.add('parcial');
  }
  return [...estados];
}

/**
 * Recalcula y persiste el estado de cabecera y marcas de tiempo de un pedido
 * dentro de una transacción activa a partir de sus líneas en `pedido_reposicion_detalle`.
 */
export async function recalcularCabeceraPedidoEnTx(
  client: PoolClient,
  pedidoId: string
): Promise<void> {
  await client.query(
    `WITH resumen AS (
       SELECT COALESCE(SUM(prd.cantidad), 0)::integer            AS total_solicitado,
              COALESCE(SUM(prd.cantidad_asignada), 0)::integer   AS total_asignado,
              COALESCE(SUM(prd.cantidad_en_compra), 0)::integer  AS total_en_compra,
              COALESCE(SUM(prd.cantidad_enviada), 0)::integer    AS total_enviada,
              COALESCE(SUM(prd.cantidad_recibida), 0)::integer   AS total_recibida
       FROM public.pedido_reposicion_detalle prd
       WHERE prd.pedido_reposicion_id = $1
     )
     UPDATE public.pedido_reposicion pr
     SET estado = CASE
           WHEN r.total_solicitado > 0 AND r.total_recibida >= r.total_solicitado THEN 'recibido'
           WHEN r.total_asignado = 0 AND r.total_enviada = 0 THEN
             CASE WHEN pr.en_revision OR r.total_en_compra > 0 THEN 'en_revision' ELSE 'sin_stock' END
           WHEN r.total_enviada >= r.total_solicitado AND r.total_recibida = 0 THEN 'enviado'
           WHEN r.total_asignado >= r.total_solicitado AND r.total_enviada = 0 THEN 'asignado_sin_enviar'
           ELSE 'parcial'
         END,
         en_revision = pr.en_revision OR r.total_asignado > 0 OR r.total_en_compra > 0 OR r.total_enviada > 0,
         en_revision_at = CASE
           WHEN pr.en_revision OR r.total_asignado > 0 OR r.total_en_compra > 0 OR r.total_enviada > 0
             THEN COALESCE(pr.en_revision_at, NOW())
           ELSE pr.en_revision_at
         END,
         asignado_at = CASE WHEN r.total_asignado > 0 THEN COALESCE(pr.asignado_at, NOW()) ELSE pr.asignado_at END,
         enviado_at  = CASE WHEN r.total_enviada > 0 THEN COALESCE(pr.enviado_at, NOW()) ELSE pr.enviado_at END,
         recibido_at = CASE
           WHEN r.total_solicitado > 0 AND r.total_recibida >= r.total_solicitado
             THEN COALESCE(pr.recibido_at, NOW())
           ELSE NULL
         END,
         updated_at = NOW()
     FROM resumen r
     WHERE pr.id = $1 AND pr.estado <> 'cancelado'`,
    [pedidoId]
  );
}
