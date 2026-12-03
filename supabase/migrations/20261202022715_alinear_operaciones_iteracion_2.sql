ALTER TABLE public.sucursal ADD COLUMN codigo_operaciones bigint GENERATED ALWAYS AS IDENTITY;
ALTER TABLE public.sucursal ADD CONSTRAINT sucursal_codigo_operaciones_unique UNIQUE (codigo_operaciones);

ALTER TABLE public.cuenta_financiera ADD COLUMN activa boolean NOT NULL DEFAULT true;

ALTER TABLE public.operacion
  ADD COLUMN numero text,
  ADD COLUMN es_presupuesto boolean NOT NULL DEFAULT false,
  ADD COLUMN operacion_convertida_id uuid REFERENCES public.operacion(id),
  ADD COLUMN operacion_relacionada_id uuid REFERENCES public.operacion(id),
  ADD COLUMN revision integer NOT NULL DEFAULT 1,
  ADD CHECK (es_presupuesto OR operacion_convertida_id IS NULL);

ALTER TABLE public.traslado
  ADD COLUMN etapa text NOT NULL DEFAULT 'RECIBIDO'
    CHECK (etapa IN ('PENDIENTE_DESPACHO', 'EN_TRANSITO', 'RECIBIDO')),
  ADD COLUMN flete_pendiente jsonb,
  ADD COLUMN pedido_reposicion_id uuid REFERENCES public.pedido_reposicion(id);
CREATE INDEX traslado_pedido_idx ON public.traslado(pedido_reposicion_id)
  WHERE pedido_reposicion_id IS NOT NULL;

INSERT INTO public.tipo_operacion(nombre) VALUES ('Ajuste') ON CONFLICT (nombre) DO NOTHING;

CREATE TABLE public.operacion_serie (
  tenant_id uuid NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE,
  serie text NOT NULL,
  ultimo bigint NOT NULL CHECK (ultimo > 0),
  PRIMARY KEY (tenant_id, serie)
);

CREATE FUNCTION public.siguiente_numero_operacion(negocio uuid, serie_actual text)
RETURNS bigint LANGUAGE sql SET search_path = '' AS $$
  INSERT INTO public.operacion_serie(tenant_id, serie, ultimo)
  VALUES (negocio, serie_actual, 1)
  ON CONFLICT (tenant_id, serie) DO UPDATE SET ultimo = operacion_serie.ultimo + 1
  RETURNING ultimo;
$$;

ALTER TABLE public.operacion_serie ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.operacion_serie FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE ON public.operacion_serie TO service_role;
REVOKE EXECUTE ON FUNCTION public.siguiente_numero_operacion(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.siguiente_numero_operacion(uuid, text) TO service_role;

-- Number historical operations without replaying inventory or payments.
ALTER TABLE public.operacion DISABLE TRIGGER proteger_operacion_con_movimientos;
WITH orden AS (
  SELECT o.id, o.tenant_id, COALESCE('PDV-' || s.codigo_operaciones, 'CENTRAL') AS sede,
         row_number() OVER (PARTITION BY o.tenant_id, us.sucursal_id ORDER BY o.fecha, o.id) AS correlativo
  FROM public.operacion o
  LEFT JOIN public.usuario_sucursal us ON us.id = o.usuario_sucursal_id
  LEFT JOIN public.sucursal s ON s.id = us.sucursal_id
), numeradas AS (
  UPDATE public.operacion o
  SET numero = 'OP-' || orden.sede || '-' || lpad(orden.correlativo::text, greatest(6, length(orden.correlativo::text)), '0')
  FROM orden WHERE o.id = orden.id
  RETURNING orden.tenant_id, orden.sede, orden.correlativo
)
INSERT INTO public.operacion_serie(tenant_id, serie, ultimo)
SELECT tenant_id, 'OP-' || sede, max(correlativo) FROM numeradas GROUP BY tenant_id, sede;
ALTER TABLE public.operacion ENABLE TRIGGER proteger_operacion_con_movimientos;
CREATE UNIQUE INDEX operacion_numero_idx ON public.operacion(tenant_id, numero);
CREATE UNIQUE INDEX operacion_presupuesto_convertido_idx ON public.operacion(operacion_convertida_id)
  WHERE operacion_convertida_id IS NOT NULL;
CREATE INDEX operacion_relacionada_idx ON public.operacion(operacion_relacionada_id)
  WHERE operacion_relacionada_id IS NOT NULL;

-- Legacy writers and the local seed still insert operations directly.
CREATE FUNCTION public.numerar_operacion() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  sede text;
  serie_actual text;
  consecutivo text;
BEGIN
  SELECT 'PDV-' || s.codigo_operaciones INTO sede
  FROM public.usuario_sucursal us
  JOIN public.sucursal s ON s.id = us.sucursal_id AND s.tenant_id = NEW.tenant_id
  WHERE us.id = NEW.usuario_sucursal_id;
  serie_actual := (CASE WHEN NEW.es_presupuesto THEN 'PRE-' ELSE 'OP-' END) || COALESCE(sede, 'CENTRAL');
  consecutivo := public.siguiente_numero_operacion(NEW.tenant_id, serie_actual)::text;
  NEW.numero := serie_actual || '-' || lpad(consecutivo, greatest(6, length(consecutivo)), '0');
  RETURN NEW;
END;
$$;
CREATE TRIGGER numerar_operacion BEFORE INSERT ON public.operacion
FOR EACH ROW EXECUTE FUNCTION public.numerar_operacion();
ALTER TABLE public.operacion ALTER COLUMN numero SET NOT NULL;

CREATE TABLE public.operacion_documento (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  operacion_id uuid NOT NULL REFERENCES public.operacion(id) ON DELETE CASCADE,
  usuario_id uuid REFERENCES public.usuario(id),
  sucursal_id uuid REFERENCES public.sucursal(id),
  numero text NOT NULL,
  clase text NOT NULL CHECK (clase IN ('RECEPCION', 'ENTREGA', 'DESPACHO', 'INGRESO_TRASLADO', 'PAGO', 'COBRO', 'AJUSTE_STOCK')),
  fecha timestamptz NOT NULL DEFAULT now(),
  lineas jsonb NOT NULL CHECK (jsonb_typeof(lineas) = 'array'),
  UNIQUE (operacion_id, numero)
);
ALTER TABLE public.operacion_documento ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.operacion_documento FROM anon, authenticated;
GRANT SELECT, INSERT ON public.operacion_documento TO service_role;

-- Import only historical rows with a recorded quantity or amount. Receipts
-- are grouped by their recorded request. Older summary rows retain their label
-- and stay in the reception history without a fabricated individual document.
WITH eventos AS (
  SELECT o.tenant_id, o.id AS operacion_id, cr.usuario_id, ps.sucursal_id,
         'REM' AS serie, 'RECEPCION' AS clase, min(cr.fecha) AS fecha,
         cr.solicitud_id AS referencia,
         jsonb_agg(jsonb_build_object('nombre', p.nombre, 'cantidad', cr.cantidad) ORDER BY cr.id) AS lineas
  FROM public.compra_recepcion cr
  JOIN public.operacion_detalle od ON od.id = cr.operacion_detalle_id
  JOIN public.operacion o ON o.id = od.operacion_id
  JOIN public.producto_sucursal ps ON ps.id = cr.producto_sucursal_id
  JOIN public.producto p ON p.id = ps.producto_id
  WHERE NOT cr.historica AND cr.solicitud_id IS NOT NULL
  GROUP BY o.tenant_id, o.id, cr.usuario_id, ps.sucursal_id, cr.solicitud_id
  UNION ALL
  SELECT o.tenant_id, o.id, NULL, us.sucursal_id, 'CP',
         CASE WHEN to2.nombre = 'Venta' OR (to2.nombre = 'Movimiento' AND m.tipo = 'ingreso')
              THEN 'COBRO' ELSE 'PAGO' END,
         COALESCE(oc.fecha_efectiva, o.fecha), oc.id,
         jsonb_build_array(jsonb_build_object('nombre', cf.nombre, 'monto', oc.monto_ars, 'motivo', oc.observacion))
  FROM public.operacion_cuenta oc
  JOIN public.operacion o ON o.id = oc.operacion_id
  JOIN public.cuenta_financiera cf ON cf.id = oc.cuenta_financiera_id
  JOIN public.tipo_operacion to2 ON to2.id = o.tipo_id
  LEFT JOIN public.usuario_sucursal us ON us.id = o.usuario_sucursal_id
  LEFT JOIN public.movimiento m ON m.operacion_id = o.id
  WHERE oc.monto_ars > 0
), numerados AS (
  SELECT *, row_number() OVER (PARTITION BY tenant_id, serie ORDER BY fecha, referencia) AS correlativo
  FROM eventos
), documentos AS (
  INSERT INTO public.operacion_documento (operacion_id, usuario_id, sucursal_id, numero, clase, fecha, lineas)
  SELECT operacion_id, usuario_id, sucursal_id,
         serie || '-' || lpad(correlativo::text, greatest(6, length(correlativo::text)), '0'),
         clase, fecha, lineas
  FROM numerados
)
INSERT INTO public.operacion_serie(tenant_id, serie, ultimo)
SELECT tenant_id, serie, max(correlativo) FROM numerados GROUP BY tenant_id, serie;

-- The commercial information remains frozen after dispatch. Only the receipt
-- can subsequently advance the transfer stage.
CREATE FUNCTION public.proteger_traslado_confirmado() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF OLD.etapa = 'PENDIENTE_DESPACHO' AND NEW.etapa = 'EN_TRANSITO'
     AND (to_jsonb(NEW) - 'etapa' - 'flete_pendiente') = (to_jsonb(OLD) - 'etapa' - 'flete_pendiente') THEN
    RETURN NEW;
  END IF;
  IF OLD.etapa = 'EN_TRANSITO' AND NEW.etapa = 'RECIBIDO'
     AND (to_jsonb(NEW) - 'etapa') = (to_jsonb(OLD) - 'etapa') THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'La transición de traslado no es válida.' USING ERRCODE = '23514';
END;
$$;
DROP TRIGGER proteger_traslado ON public.traslado;
CREATE TRIGGER proteger_transicion_traslado BEFORE UPDATE ON public.traslado
FOR EACH ROW EXECUTE FUNCTION public.proteger_traslado_confirmado();
CREATE TRIGGER proteger_traslado BEFORE INSERT OR DELETE ON public.traslado
FOR EACH ROW EXECUTE FUNCTION public.proteger_datos_operacion_con_movimientos();
