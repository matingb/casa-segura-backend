ALTER TABLE public.operacion
  ALTER COLUMN usuario_sucursal_id DROP NOT NULL,
  ADD COLUMN usuario_id uuid REFERENCES public.usuario(id),
  ADD COLUMN cancelled_by_usuario_id uuid REFERENCES public.usuario(id),
  ADD COLUMN movimientos_registrados boolean NOT NULL DEFAULT false;

ALTER TABLE public.operacion_detalle
  ALTER COLUMN producto_sucursal_id DROP NOT NULL,
  ADD COLUMN producto_id uuid REFERENCES public.producto(id),
  ADD CONSTRAINT operacion_detalle_referencia_producto
    CHECK (num_nonnulls(producto_id, producto_sucursal_id) = 1) NOT VALID;

CREATE TABLE public.compra_recepcion (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  operacion_detalle_id uuid NOT NULL REFERENCES public.operacion_detalle(id),
  producto_sucursal_id uuid NOT NULL REFERENCES public.producto_sucursal(id),
  usuario_id uuid REFERENCES public.usuario(id),
  pedido_reposicion_id uuid REFERENCES public.pedido_reposicion(id),
  cantidad integer NOT NULL CHECK (cantidad > 0),
  fecha timestamptz NOT NULL DEFAULT now(),
  historica boolean NOT NULL DEFAULT false,
  solicitud_id uuid,
  solicitud_firma text,
  CHECK (num_nonnulls(solicitud_id, solicitud_firma) IN (0, 2)),
  CHECK (historica OR usuario_id IS NOT NULL)
);

CREATE UNIQUE INDEX compra_recepcion_solicitud_idx
  ON public.compra_recepcion(solicitud_id, operacion_detalle_id) WHERE solicitud_id IS NOT NULL;
CREATE INDEX compra_recepcion_detalle_idx ON public.compra_recepcion(operacion_detalle_id);
CREATE INDEX compra_recepcion_pedido_idx ON public.compra_recepcion(pedido_reposicion_id, producto_sucursal_id)
  WHERE pedido_reposicion_id IS NOT NULL;

ALTER TABLE public.compra_recepcion ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.compra_recepcion FROM anon, authenticated, service_role;
GRANT SELECT, INSERT ON public.compra_recepcion TO service_role;

-- The former model saved only a cumulative quantity and the last stock date.
INSERT INTO public.compra_recepcion
  (operacion_detalle_id, producto_sucursal_id, pedido_reposicion_id, cantidad, fecha, historica)
SELECT od.id, od.producto_sucursal_id, vinculacion.pedido_id, od.cantidad_impactada_stock,
       COALESCE(od.ultima_modificacion_stock_at, o.fecha), true
FROM public.operacion_detalle od
JOIN public.compra c ON c.operacion_id = od.operacion_id
JOIN public.operacion o ON o.id = c.operacion_id
JOIN public.producto_sucursal ps ON ps.id = od.producto_sucursal_id
LEFT JOIN LATERAL (
  SELECT (array_agg(DISTINCT pr.id))[1] AS pedido_id
  FROM public.pedido_reposicion_compra prc
  JOIN public.pedido_reposicion pr ON pr.id = prc.pedido_reposicion_id
  JOIN public.pedido_reposicion_detalle prd ON prd.pedido_reposicion_id = pr.id
  WHERE prc.compra_operacion_id = c.operacion_id AND pr.tenant_id = o.tenant_id
    AND pr.sucursal_id = ps.sucursal_id AND prd.producto_sucursal_id = ps.id
  HAVING COUNT(DISTINCT pr.id) = 1
) vinculacion ON true
WHERE od.cantidad_impactada_stock > 0;

UPDATE public.operacion_detalle od
SET producto_id = ps.producto_id, producto_sucursal_id = NULL
FROM public.producto_sucursal ps, public.compra c
WHERE od.operacion_id = c.operacion_id AND od.producto_sucursal_id = ps.id;

UPDATE public.operacion o
SET usuario_id = us.usuario_id, usuario_sucursal_id = NULL,
    cancelled_by_usuario_id = (
      SELECT usuario_id FROM public.usuario_sucursal WHERE id = o.cancelled_by_usuario_sucursal_id
    ),
    cancelled_by_usuario_sucursal_id = NULL
FROM public.usuario_sucursal us, public.compra c
WHERE c.operacion_id = o.id AND us.id = o.usuario_sucursal_id;

ALTER TABLE public.operacion ADD CONSTRAINT operacion_tiene_autor
  CHECK (num_nonnulls(usuario_id, usuario_sucursal_id) = 1);
ALTER TABLE public.operacion_detalle VALIDATE CONSTRAINT operacion_detalle_referencia_producto;

UPDATE public.operacion o
SET movimientos_registrados = true
WHERE EXISTS (SELECT 1 FROM public.operacion_cuenta oc WHERE oc.operacion_id = o.id)
   OR EXISTS (SELECT 1 FROM public.operacion_detalle od
              WHERE od.operacion_id = o.id AND od.cantidad_impactada_stock > 0)
   OR EXISTS (SELECT 1 FROM public.traslado t WHERE t.operacion_id = o.id);

-- Reconcile linked requests using goods actually received at their point of sale.
WITH cantidades AS (
  SELECT pr.id, SUM(cr.cantidad) AS recibido, prd.cantidad
  FROM public.pedido_reposicion pr
  JOIN public.pedido_reposicion_detalle prd ON prd.pedido_reposicion_id = pr.id
  LEFT JOIN public.compra_recepcion cr ON cr.pedido_reposicion_id = pr.id
    AND cr.producto_sucursal_id = prd.producto_sucursal_id
    AND EXISTS (
      SELECT 1 FROM public.operacion_detalle od JOIN public.operacion o ON o.id = od.operacion_id
      WHERE od.id = cr.operacion_detalle_id AND o.cancelled_at IS NULL
    )
  WHERE pr.estado <> 'cancelado'
    AND EXISTS (SELECT 1 FROM public.pedido_reposicion_compra WHERE pedido_reposicion_id = pr.id)
  GROUP BY pr.id, prd.id, prd.cantidad
), estados AS (
  SELECT id, CASE WHEN bool_and(COALESCE(recibido, 0) >= cantidad) THEN 'completado'
                  WHEN bool_or(recibido > 0) THEN 'parcial' ELSE 'pendiente' END AS estado
  FROM cantidades GROUP BY id
)
UPDATE public.pedido_reposicion pr SET estado = e.estado, updated_at = now()
FROM estados e WHERE pr.id = e.id AND pr.estado <> e.estado;

CREATE FUNCTION public.proteger_operacion_con_movimientos() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.movimientos_registrados THEN
      RAISE EXCEPTION 'La operación ya tiene movimientos registrados.' USING ERRCODE = '23514';
    END IF;
    RETURN OLD;
  END IF;
  IF OLD.movimientos_registrados AND (
    NOT NEW.movimientos_registrados OR
    (to_jsonb(NEW) - ARRAY['estado_financiero', 'updated_at']) IS DISTINCT FROM
    (to_jsonb(OLD) - ARRAY['estado_financiero', 'updated_at'])
  ) THEN
    RAISE EXCEPTION 'La operación ya tiene movimientos registrados.' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER proteger_operacion_con_movimientos
BEFORE UPDATE OR DELETE ON public.operacion FOR EACH ROW
EXECUTE FUNCTION public.proteger_operacion_con_movimientos();


CREATE FUNCTION public.proteger_datos_operacion_con_movimientos() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
DECLARE
  operacion_objetivo uuid;
  bloqueada boolean;
BEGIN
  IF TG_OP = 'INSERT' THEN
    operacion_objetivo := NEW.operacion_id;
  ELSE
    operacion_objetivo := OLD.operacion_id;
  END IF;

  SELECT o.movimientos_registrados INTO bloqueada
  FROM public.operacion o WHERE o.id = operacion_objetivo FOR UPDATE;

  IF TG_OP = 'UPDATE' AND NEW.operacion_id <> OLD.operacion_id THEN
    RAISE EXCEPTION 'El registro pertenece a su operación original.' USING ERRCODE = '23514';
  END IF;

  IF bloqueada THEN
    IF TG_TABLE_NAME = 'operacion_detalle' AND TG_OP = 'UPDATE' THEN
      IF NEW.cantidad_impactada_stock > OLD.cantidad_impactada_stock
        AND (to_jsonb(NEW) - ARRAY['cantidad_impactada_stock', 'ultima_modificacion_stock_at', 'updated_at']) =
            (to_jsonb(OLD) - ARRAY['cantidad_impactada_stock', 'ultima_modificacion_stock_at', 'updated_at'])
      THEN
        RETURN NEW;
      END IF;
    END IF;
    RAISE EXCEPTION 'La operación ya tiene movimientos registrados.' USING ERRCODE = '23514';
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER proteger_detalle_operacion
BEFORE INSERT OR UPDATE OR DELETE ON public.operacion_detalle FOR EACH ROW
EXECUTE FUNCTION public.proteger_datos_operacion_con_movimientos();

CREATE TRIGGER proteger_compra
BEFORE INSERT OR UPDATE OR DELETE ON public.compra FOR EACH ROW
EXECUTE FUNCTION public.proteger_datos_operacion_con_movimientos();

CREATE TRIGGER proteger_venta
BEFORE INSERT OR UPDATE OR DELETE ON public.venta FOR EACH ROW
EXECUTE FUNCTION public.proteger_datos_operacion_con_movimientos();

CREATE TRIGGER proteger_traslado
BEFORE INSERT OR UPDATE OR DELETE ON public.traslado FOR EACH ROW
EXECUTE FUNCTION public.proteger_datos_operacion_con_movimientos();

CREATE TRIGGER proteger_movimiento
BEFORE INSERT OR UPDATE OR DELETE ON public.movimiento FOR EACH ROW
EXECUTE FUNCTION public.proteger_datos_operacion_con_movimientos();

CREATE TRIGGER proteger_pago_registrado
BEFORE UPDATE OR DELETE ON public.operacion_cuenta FOR EACH ROW
EXECUTE FUNCTION public.proteger_datos_operacion_con_movimientos();
