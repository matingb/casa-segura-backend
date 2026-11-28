-- Iteración 2: asociar opcionalmente un cliente a cada venta (NULL = Consumidor Final).
ALTER TABLE public.venta
  ADD COLUMN IF NOT EXISTS cliente_id UUID REFERENCES public.cliente(id);

CREATE INDEX IF NOT EXISTS idx_venta_cliente_id
  ON public.venta (cliente_id)
  WHERE cliente_id IS NOT NULL;
