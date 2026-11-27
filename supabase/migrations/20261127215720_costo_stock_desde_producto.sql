CREATE OR REPLACE VIEW public.producto_sucursal_catalogo WITH (security_invoker = true) AS
SELECT ps.*,
  CASE WHEN e.moneda = 'USD' THEN round(e.usd * c.tasa, 2)
       ELSE e.ars END AS precio_venta_ars_resuelto,
  CASE WHEN e.moneda = 'USD' THEN e.usd
       WHEN c.tasa > 0 THEN round(e.ars / c.tasa, 4)
       ELSE NULL END AS precio_venta_usd_resuelto,
  public.catalogo_resolver_precio(e.moneda, e.ars, e.usd, c.tasa, e.confirmado) AS precio_resuelto,
  jsonb_build_object(
    'cotizacion_usd_ars', c.tasa::text,
    'cotizacion_version', c.version,
    'actualizada_at', c.actualizada_at,
    'actualizada_por', c.actualizada_por,
    'actualizada_por_nombre', usuario.nombre,
    'origen', c.origen,
    'sucursal_id', s.id,
    'sucursal_nombre', s.nombre
  ) AS contexto_monetario,
  CASE WHEN costo.moneda = 'USD' THEN round(costo.usd * c.tasa, 2)
       ELSE costo.ars END AS costo_reposicion_ars_resuelto,
  public.catalogo_resolver_precio(costo.moneda, costo.ars, costo.usd, c.tasa) AS costo_reposicion_resuelto,
  e.desde_producto AS precio_desde_producto,
  e.moneda AS moneda_precio_efectiva,
  e.ars AS precio_efectivo_ars,
  e.usd AS precio_efectivo_usd,
  e.confirmado AS precio_efectivo_confirmado,
  costo.desde_producto AS costo_desde_producto,
  costo.moneda AS moneda_costo_efectiva,
  costo.ars AS costo_efectivo_ars,
  costo.usd AS costo_efectivo_usd
FROM public.producto_sucursal ps
JOIN public.producto p ON p.id = ps.producto_id
JOIN public.tenant t ON t.id = p.tenant_id
JOIN public.sucursal s ON s.id = ps.sucursal_id AND s.tenant_id = p.tenant_id
CROSS JOIN LATERAL (
  SELECT COALESCE(s.valor_dolar, t.cotizacion_usd_ars) AS tasa,
    encode(convert_to(
      t.id::text || '|' || s.id::text || '|' ||
      CASE WHEN s.valor_dolar IS NULL THEN 'TENANT' ELSE 'SUCURSAL' END || '|' ||
      s.valor_dolar_version::text || '|' ||
      CASE WHEN s.valor_dolar IS NULL THEN t.cotizacion_version::text ELSE '' END,
      'UTF8'), 'hex') AS version,
    CASE WHEN s.valor_dolar IS NULL THEN t.cotizacion_actualizada_at ELSE s.valor_dolar_actualizada_at END AS actualizada_at,
    CASE WHEN s.valor_dolar IS NULL THEN t.cotizacion_actualizada_por ELSE s.valor_dolar_actualizada_por END AS actualizada_por,
    CASE WHEN s.valor_dolar IS NULL THEN 'TENANT' ELSE 'SUCURSAL' END AS origen
) c
LEFT JOIN public.usuario usuario ON usuario.id = c.actualizada_por
CROSS JOIN LATERAL (
  SELECT d.desde_producto,
         CASE WHEN d.desde_producto THEN p.moneda_precio_base ELSE ps.moneda_precio_venta END AS moneda,
         CASE WHEN d.desde_producto THEN p.precio_base ELSE ps.precio_venta_ars END AS ars,
         CASE WHEN d.desde_producto THEN p.precio_base_usd ELSE ps.precio_venta_usd END AS usd,
         CASE WHEN d.desde_producto THEN TRUE ELSE ps.precio_referencia_confirmada END AS confirmado
  FROM (SELECT ps.precio_venta_ars IS NULL AND ps.precio_venta_usd IS NULL AS desde_producto) d
) e
CROSS JOIN LATERAL (
  SELECT d.desde_producto,
         CASE WHEN d.desde_producto THEN p.moneda_costo_reposicion_base ELSE ps.moneda_costo_reposicion END AS moneda,
         CASE WHEN d.desde_producto THEN p.costo_reposicion_base ELSE ps.costo_reposicion END AS ars,
         CASE WHEN d.desde_producto THEN p.costo_reposicion_base_usd ELSE ps.costo_reposicion_usd END AS usd
  FROM (SELECT ps.costo_reposicion IS NULL AND ps.costo_reposicion_usd IS NULL AS desde_producto) d
) costo;

COMMENT ON VIEW public.producto_sucursal_catalogo IS
  'Stock con precio y costo de reposición propios o heredados del producto, resueltos con la cotización efectiva del PDV.';
