-- Iteración 2: pedidos de reposición multi-ítem, sin proveedor obligatorio,
-- y tabla puente con múltiples operaciones de compra.

ALTER TABLE public.pedido_reposicion
  ADD COLUMN IF NOT EXISTS sucursal_id UUID REFERENCES public.sucursal(id);

UPDATE public.pedido_reposicion pr
SET sucursal_id = ps.sucursal_id
FROM public.producto_sucursal ps
WHERE ps.id = pr.producto_sucursal_id
  AND pr.sucursal_id IS NULL;

ALTER TABLE public.pedido_reposicion
  ALTER COLUMN sucursal_id SET NOT NULL,
  ALTER COLUMN proveedor_id DROP NOT NULL,
  ALTER COLUMN producto_sucursal_id DROP NOT NULL,
  ALTER COLUMN cantidad DROP NOT NULL;

CREATE INDEX IF NOT EXISTS idx_pedido_reposicion_sucursal_id
  ON public.pedido_reposicion (sucursal_id);

CREATE TABLE IF NOT EXISTS public.pedido_reposicion_detalle (
  id                   UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  pedido_reposicion_id UUID NOT NULL REFERENCES public.pedido_reposicion(id) ON DELETE CASCADE,
  producto_sucursal_id UUID NOT NULL REFERENCES public.producto_sucursal(id),
  cantidad             INTEGER NOT NULL CHECK (cantidad > 0),
  created_at           TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  UNIQUE (pedido_reposicion_id, producto_sucursal_id)
);

CREATE INDEX IF NOT EXISTS idx_pedido_rep_detalle_pedido
  ON public.pedido_reposicion_detalle (pedido_reposicion_id);

INSERT INTO public.pedido_reposicion_detalle (pedido_reposicion_id, producto_sucursal_id, cantidad)
SELECT id, producto_sucursal_id, cantidad
FROM public.pedido_reposicion
WHERE producto_sucursal_id IS NOT NULL
  AND cantidad IS NOT NULL
ON CONFLICT (pedido_reposicion_id, producto_sucursal_id) DO NOTHING;

CREATE TABLE IF NOT EXISTS public.pedido_reposicion_compra (
  id                   UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  pedido_reposicion_id UUID NOT NULL REFERENCES public.pedido_reposicion(id) ON DELETE CASCADE,
  compra_operacion_id  UUID NOT NULL REFERENCES public.compra(operacion_id) ON DELETE CASCADE,
  created_at           TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
  UNIQUE (pedido_reposicion_id, compra_operacion_id)
);

CREATE INDEX IF NOT EXISTS idx_pedido_rep_compra_pedido
  ON public.pedido_reposicion_compra (pedido_reposicion_id);

CREATE INDEX IF NOT EXISTS idx_pedido_rep_compra_operacion
  ON public.pedido_reposicion_compra (compra_operacion_id);

ALTER TABLE public.pedido_reposicion_detalle ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.pedido_reposicion_compra  ENABLE ROW LEVEL SECURITY;

GRANT SELECT, INSERT, UPDATE, DELETE ON public.pedido_reposicion_detalle TO authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.pedido_reposicion_compra  TO authenticated, service_role;

DROP POLICY IF EXISTS "isolation" ON public.pedido_reposicion_detalle;
CREATE POLICY "isolation" ON public.pedido_reposicion_detalle
  FOR ALL TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.pedido_reposicion pr
      WHERE pr.id = pedido_reposicion_detalle.pedido_reposicion_id
        AND pr.tenant_id = public.current_tenant_id()
    )
  );

DROP POLICY IF EXISTS "isolation" ON public.pedido_reposicion_compra;
CREATE POLICY "isolation" ON public.pedido_reposicion_compra
  FOR ALL TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.pedido_reposicion pr
      WHERE pr.id = pedido_reposicion_compra.pedido_reposicion_id
        AND pr.tenant_id = public.current_tenant_id()
    )
  );
