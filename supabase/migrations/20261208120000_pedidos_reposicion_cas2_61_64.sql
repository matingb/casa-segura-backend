-- =============================================================================
-- CAS2-61 a CAS2-64: Circuito completo de Pedidos de Reposición, Compras
-- agregadas, reservas pre-envío en Depósito Central y remitos/recepciones parciales.
-- =============================================================================

-- 1. Cabecera public.pedido_reposicion
ALTER TABLE public.pedido_reposicion
  ADD COLUMN IF NOT EXISTS numero TEXT,
  ADD COLUMN IF NOT EXISTS urgencia TEXT NOT NULL DEFAULT 'media',
  ADD COLUMN IF NOT EXISTS notas TEXT,
  ADD COLUMN IF NOT EXISTS en_revision BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS en_revision_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS en_revision_por UUID REFERENCES public.usuario(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS asignado_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS enviado_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS recibido_at TIMESTAMPTZ;

ALTER TABLE public.pedido_reposicion
  DROP CONSTRAINT IF EXISTS pedido_reposicion_urgencia_check;

ALTER TABLE public.pedido_reposicion
  ADD CONSTRAINT pedido_reposicion_urgencia_check
  CHECK (urgencia IN ('critica', 'alta', 'media', 'baja'));

-- Numeración correlativa por tenant (PR-0001, PR-0002, ...) ordenada por fecha ascendente
WITH orden AS (
  SELECT pr.id,
         pr.tenant_id,
         row_number() OVER (PARTITION BY pr.tenant_id ORDER BY pr.fecha ASC, pr.id ASC) AS correlativo
  FROM public.pedido_reposicion pr
  WHERE pr.numero IS NULL OR btrim(pr.numero) = ''
), numerados AS (
  UPDATE public.pedido_reposicion pr
  SET numero = 'PR-' || lpad(orden.correlativo::text, greatest(4, length(orden.correlativo::text)), '0')
  FROM orden
  WHERE pr.id = orden.id
  RETURNING orden.tenant_id, orden.correlativo
)
INSERT INTO public.operacion_serie (tenant_id, serie, ultimo)
SELECT tenant_id, 'PR', max(correlativo)
FROM numerados
GROUP BY tenant_id
ON CONFLICT (tenant_id, serie) DO UPDATE
SET ultimo = GREATEST(public.operacion_serie.ultimo, EXCLUDED.ultimo);

CREATE OR REPLACE FUNCTION public.numerar_pedido_reposicion()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  consecutivo text;
BEGIN
  IF NEW.numero IS NULL OR btrim(NEW.numero) = '' THEN
    consecutivo := public.siguiente_numero_operacion(NEW.tenant_id, 'PR')::text;
    NEW.numero := 'PR-' || lpad(consecutivo, greatest(4, length(consecutivo)), '0');
  END IF;
  RETURN NEW;
END;
$$;

REVOKE EXECUTE ON FUNCTION public.numerar_pedido_reposicion() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.numerar_pedido_reposicion() TO service_role;

DROP TRIGGER IF EXISTS numerar_pedido_reposicion ON public.pedido_reposicion;
CREATE TRIGGER numerar_pedido_reposicion
BEFORE INSERT ON public.pedido_reposicion
FOR EACH ROW EXECUTE FUNCTION public.numerar_pedido_reposicion();

ALTER TABLE public.pedido_reposicion
  ALTER COLUMN numero SET NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS pedido_reposicion_numero_idx
  ON public.pedido_reposicion (tenant_id, numero);

CREATE INDEX IF NOT EXISTS idx_pedido_reposicion_tenant_fecha
  ON public.pedido_reposicion (tenant_id, fecha ASC, id ASC);

CREATE INDEX IF NOT EXISTS idx_pedido_reposicion_sucursal_fecha
  ON public.pedido_reposicion (tenant_id, sucursal_id, fecha ASC, id ASC);

-- 2. Líneas public.pedido_reposicion_detalle
ALTER TABLE public.pedido_reposicion_detalle
  ADD COLUMN IF NOT EXISTS cantidad_asignada INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS cantidad_en_compra INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS cantidad_enviada INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS cantidad_recibida INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS estado_compras TEXT NOT NULL DEFAULT 'pendiente',
  ADD COLUMN IF NOT EXISTS procesado_compras_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS nota_compras TEXT;

ALTER TABLE public.pedido_reposicion_detalle
  DROP CONSTRAINT IF EXISTS pedido_reposicion_detalle_estado_compras_check;

ALTER TABLE public.pedido_reposicion_detalle
  ADD CONSTRAINT pedido_reposicion_detalle_estado_compras_check
  CHECK (estado_compras IN ('pendiente', 'procesado_stock', 'procesado_compra', 'procesado_parcial'));

-- Backfill de líneas existentes a partir de recepciones de compra, traslados y estados previos
WITH historico AS (
  SELECT prd.id,
         prd.cantidad,
         pr.estado AS pedido_estado,
         pr.updated_at AS pedido_updated_at,
         COALESCE((
           SELECT SUM(cr.cantidad)::integer
           FROM public.compra_recepcion cr
           JOIN public.operacion_detalle od ON od.id = cr.operacion_detalle_id
           JOIN public.operacion o ON o.id = od.operacion_id
           WHERE cr.pedido_reposicion_id = prd.pedido_reposicion_id
             AND cr.producto_sucursal_id = prd.producto_sucursal_id
             AND o.cancelled_at IS NULL
         ), 0) AS compra_recibida,
         COALESCE((
           SELECT SUM(od.cantidad)::integer
           FROM public.traslado t
           JOIN public.operacion o ON o.id = t.operacion_id AND o.cancelled_at IS NULL
           JOIN public.operacion_detalle od ON od.operacion_id = t.operacion_id
           JOIN public.producto_sucursal origen ON origen.id = od.producto_sucursal_id
           WHERE t.pedido_reposicion_id = prd.pedido_reposicion_id
             AND t.etapa = 'RECIBIDO'
             AND origen.producto_id = ps_dest.producto_id
         ), 0) AS traslado_recibido,
         COALESCE((
           SELECT SUM(od.cantidad)::integer
           FROM public.traslado t
           JOIN public.operacion o ON o.id = t.operacion_id AND o.cancelled_at IS NULL
           JOIN public.operacion_detalle od ON od.operacion_id = t.operacion_id
           JOIN public.producto_sucursal origen ON origen.id = od.producto_sucursal_id
           WHERE t.pedido_reposicion_id = prd.pedido_reposicion_id
             AND t.etapa = 'EN_TRANSITO'
             AND origen.producto_id = ps_dest.producto_id
         ), 0) AS traslado_transito
  FROM public.pedido_reposicion_detalle prd
  JOIN public.pedido_reposicion pr ON pr.id = prd.pedido_reposicion_id
  JOIN public.producto_sucursal ps_dest ON ps_dest.id = prd.producto_sucursal_id
), normalizado AS (
  SELECT h.id,
         h.cantidad,
         h.pedido_updated_at,
         r.recibida,
         e.enviada,
         LEAST(
           h.cantidad,
           GREATEST(
             e.enviada,
             CASE WHEN h.pedido_estado = 'aprobado' THEN h.cantidad ELSE 0 END
           )
         ) AS asignada,
         h.compra_recibida
  FROM historico h
  CROSS JOIN LATERAL (
    SELECT LEAST(
      h.cantidad,
      CASE
        WHEN (h.compra_recibida + h.traslado_recibido) > 0 THEN (h.compra_recibida + h.traslado_recibido)
        WHEN h.pedido_estado IN ('completado', 'recibido') THEN h.cantidad
        ELSE 0
      END
    ) AS recibida
  ) r
  CROSS JOIN LATERAL (
    SELECT LEAST(
      h.cantidad,
      GREATEST(
        r.recibida,
        r.recibida + h.traslado_transito,
        CASE WHEN h.pedido_estado = 'en_camino' THEN h.cantidad ELSE 0 END
      )
    ) AS enviada
  ) e
)
UPDATE public.pedido_reposicion_detalle prd
SET cantidad_recibida    = n.recibida,
    cantidad_enviada     = n.enviada,
    cantidad_asignada    = n.asignada,
    estado_compras       = CASE
      WHEN n.asignada >= n.cantidad THEN
        CASE WHEN n.compra_recibida > 0 THEN 'procesado_compra' ELSE 'procesado_stock' END
      WHEN n.asignada > 0 THEN 'procesado_parcial'
      ELSE 'pendiente'
    END,
    procesado_compras_at = CASE WHEN n.asignada >= n.cantidad THEN COALESCE(n.pedido_updated_at, NOW()) ELSE NULL END
FROM normalizado n
WHERE prd.id = n.id;

ALTER TABLE public.pedido_reposicion_detalle
  DROP CONSTRAINT IF EXISTS pedido_reposicion_detalle_cantidades_check;

ALTER TABLE public.pedido_reposicion_detalle
  ADD CONSTRAINT pedido_reposicion_detalle_cantidades_check
  CHECK (
    cantidad > 0
    AND cantidad_recibida >= 0
    AND cantidad_enviada >= cantidad_recibida
    AND cantidad_asignada >= cantidad_enviada
    AND cantidad_en_compra >= 0
    AND (cantidad_asignada + cantidad_en_compra) <= cantidad
  );

CREATE INDEX IF NOT EXISTS idx_pedido_rep_detalle_compras_pendientes
  ON public.pedido_reposicion_detalle (producto_sucursal_id)
  WHERE (cantidad - cantidad_asignada - cantidad_en_compra) > 0
    AND estado_compras IN ('pendiente', 'procesado_parcial');

-- Reconciliar cabecera de pedidos históricos según sus contadores de línea
WITH resumen AS (
  SELECT pr.id,
         COALESCE(SUM(prd.cantidad), 0) AS total_solicitado,
         COALESCE(SUM(prd.cantidad_asignada), 0) AS total_asignado,
         COALESCE(SUM(prd.cantidad_en_compra), 0) AS total_en_compra,
         COALESCE(SUM(prd.cantidad_enviada), 0) AS total_enviada,
         COALESCE(SUM(prd.cantidad_recibida), 0) AS total_recibida
  FROM public.pedido_reposicion pr
  LEFT JOIN public.pedido_reposicion_detalle prd ON prd.pedido_reposicion_id = pr.id
  WHERE pr.estado <> 'cancelado'
  GROUP BY pr.id
)
UPDATE public.pedido_reposicion pr
SET en_revision    = pr.en_revision OR (r.total_asignado > 0 OR r.total_en_compra > 0 OR r.total_enviada > 0),
    en_revision_at = CASE
      WHEN (r.total_asignado > 0 OR r.total_en_compra > 0 OR r.total_enviada > 0) THEN COALESCE(pr.en_revision_at, pr.updated_at, pr.fecha)
      ELSE pr.en_revision_at
    END,
    asignado_at    = CASE WHEN r.total_asignado > 0 THEN COALESCE(pr.asignado_at, pr.updated_at, pr.fecha) ELSE pr.asignado_at END,
    enviado_at     = CASE WHEN r.total_enviada > 0 THEN COALESCE(pr.enviado_at, pr.updated_at, pr.fecha) ELSE pr.enviado_at END,
    recibido_at    = CASE WHEN r.total_solicitado > 0 AND r.total_recibida >= r.total_solicitado THEN COALESCE(pr.recibido_at, pr.updated_at, pr.fecha) ELSE pr.recibido_at END,
    estado         = CASE
      WHEN r.total_solicitado > 0 AND r.total_recibida >= r.total_solicitado THEN 'recibido'
      WHEN r.total_asignado = 0 AND r.total_enviada = 0 THEN 'sin_stock'
      WHEN r.total_enviada >= r.total_solicitado AND r.total_recibida = 0 THEN 'enviado'
      WHEN r.total_asignado >= r.total_solicitado AND r.total_enviada = 0 THEN 'asignado_sin_enviar'
      ELSE 'parcial'
    END
FROM resumen r
WHERE pr.id = r.id;

-- 3. Vínculo granular entre renglones de Compra y líneas de Pedido de Reposición ("En compra" -> "Reservado")
CREATE TABLE IF NOT EXISTS public.pedido_reposicion_compra_asignacion (
  id                           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  operacion_detalle_id         UUID NOT NULL REFERENCES public.operacion_detalle(id) ON DELETE CASCADE,
  pedido_reposicion_detalle_id UUID NOT NULL REFERENCES public.pedido_reposicion_detalle(id) ON DELETE CASCADE,
  cantidad_asignada            INTEGER NOT NULL CHECK (cantidad_asignada > 0),
  cantidad_ingresada           INTEGER NOT NULL DEFAULT 0 CHECK (cantidad_ingresada >= 0 AND cantidad_ingresada <= cantidad_asignada),
  created_at                   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (operacion_detalle_id, pedido_reposicion_detalle_id)
);

CREATE INDEX IF NOT EXISTS idx_pr_compra_asig_op_detalle
  ON public.pedido_reposicion_compra_asignacion (operacion_detalle_id)
  WHERE cantidad_ingresada < cantidad_asignada;

CREATE INDEX IF NOT EXISTS idx_pr_compra_asig_pr_detalle
  ON public.pedido_reposicion_compra_asignacion (pedido_reposicion_detalle_id);

ALTER TABLE public.pedido_reposicion_compra_asignacion ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.pedido_reposicion_compra_asignacion FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.pedido_reposicion_compra_asignacion TO service_role;

-- 4. Remitos parciales de envío y seguimiento de recepciones parciales
CREATE TABLE IF NOT EXISTS public.pedido_reposicion_remito (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  pedido_reposicion_id  UUID NOT NULL REFERENCES public.pedido_reposicion(id) ON DELETE CASCADE,
  traslado_operacion_id UUID NOT NULL REFERENCES public.traslado(operacion_id) ON DELETE CASCADE,
  numero_remito         TEXT NOT NULL,
  enviado_por           UUID REFERENCES public.usuario(id) ON DELETE SET NULL,
  fecha                 TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (tenant_id, numero_remito)
);

CREATE INDEX IF NOT EXISTS idx_pr_remito_pedido
  ON public.pedido_reposicion_remito (pedido_reposicion_id, fecha ASC);

CREATE INDEX IF NOT EXISTS idx_pr_remito_traslado
  ON public.pedido_reposicion_remito (traslado_operacion_id);

CREATE TABLE IF NOT EXISTS public.pedido_reposicion_remito_detalle (
  id                           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  remito_id                    UUID NOT NULL REFERENCES public.pedido_reposicion_remito(id) ON DELETE CASCADE,
  pedido_reposicion_detalle_id UUID NOT NULL REFERENCES public.pedido_reposicion_detalle(id) ON DELETE CASCADE,
  operacion_detalle_id         UUID NOT NULL REFERENCES public.operacion_detalle(id) ON DELETE CASCADE,
  cantidad_enviada             INTEGER NOT NULL CHECK (cantidad_enviada > 0),
  cantidad_recibida            INTEGER NOT NULL DEFAULT 0 CHECK (cantidad_recibida >= 0 AND cantidad_recibida <= cantidad_enviada),
  UNIQUE (remito_id, pedido_reposicion_detalle_id)
);

CREATE INDEX IF NOT EXISTS idx_pr_remito_det_pr_detalle
  ON public.pedido_reposicion_remito_detalle (pedido_reposicion_detalle_id)
  WHERE cantidad_recibida < cantidad_enviada;

CREATE INDEX IF NOT EXISTS idx_pr_remito_det_op_detalle
  ON public.pedido_reposicion_remito_detalle (operacion_detalle_id);

ALTER TABLE public.pedido_reposicion_remito ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pedido_reposicion_remito_detalle ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.pedido_reposicion_remito, public.pedido_reposicion_remito_detalle FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.pedido_reposicion_remito, public.pedido_reposicion_remito_detalle TO service_role;

-- 5. Alinear cantidad_reservada en producto_sucursal con las reservas activas reales (asignado - enviado en Central)
UPDATE public.producto_sucursal
SET cantidad_reservada = 0
WHERE cantidad_reservada <> 0;

WITH reservas_central AS (
  SELECT ps_central.id AS producto_sucursal_id,
         SUM(prd.cantidad_asignada - prd.cantidad_enviada)::integer AS reservado
  FROM public.pedido_reposicion pr
  JOIN public.pedido_reposicion_detalle prd ON prd.pedido_reposicion_id = pr.id
  JOIN public.producto_sucursal ps_pdv ON ps_pdv.id = prd.producto_sucursal_id
  JOIN public.sucursal s_central ON s_central.tenant_id = pr.tenant_id AND s_central.es_central = TRUE
  JOIN public.producto_sucursal ps_central
    ON ps_central.producto_id = ps_pdv.producto_id
   AND ps_central.sucursal_id = s_central.id
   AND ps_central.deleted_at IS NULL
  WHERE pr.estado <> 'cancelado'
    AND (prd.cantidad_asignada - prd.cantidad_enviada) > 0
  GROUP BY ps_central.id
)
UPDATE public.producto_sucursal ps
SET cantidad_reservada = rc.reservado,
    updated_at = NOW()
FROM reservas_central rc
WHERE ps.id = rc.producto_sucursal_id;
