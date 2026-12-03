# Tasks

## 1. Cerrar contratos funcionales

- [x] 1.1 Resolver las definiciones de [diseño](design.md) que afectan costos, baja, descuentos, numeración, comprobantes, flete, traslados originados en reposición y movimiento frente a ajuste.
- [x] 1.2 Acordar con frontend el contrato de estados, elegibilidad, alcance, errores y datos de impresión y descarga.

## 2. Operaciones y movimientos

- [x] 2.1 Implementar alta, edición, baja y conversión de presupuestos. Habilitar edición y baja de operaciones sin impacto con protección frente a concurrencia.
- [x] 2.2 Reutilizar la validación de inventario en entregas iniciales y posteriores. Aplicar las reglas de precios y descuentos de venta y de costo al consolidar una compra.
- [x] 2.3 Persistir eventos, agrupar líneas de un mismo movimiento y exponer numeración, datos de consulta y documentos. Conservar trazabilidad de las recepciones y pagos existentes.
- [x] 2.4 Separar alta, despacho y recepción de traslado. Autorizar cada paso por PDV e incorporar su relación con el pedido de reposición.
- [x] 2.5 Implementar ajuste de stock o dinero, validación atómica de débitos y desactivación de cuentas con historial.

## 3. Verificación

- [x] 3.1 Probar estados, conversión, validación de precios y ramas de autorización en pruebas unitarias.
- [x] 3.2 Verificar en PostgreSQL transacciones y concurrencia, incluido el primer impacto frente a una edición, ventas y débitos sin disponibilidad, reintento de traslado y numeración. Validar migración histórica sin reaplicar stocks ni saldos.
- [ ] 3.3 Ejecutar con frontend los escenarios de compras distribuidas, presupuestos, venta sin entrega, traslado con dos usuarios, comprobantes, reposición, ajustes y cuentas desactivadas.


Se verificó con el cliente HTTP del frontend el alta, búsqueda, edición,
conversión y cancelación de un presupuesto. La prueba de PostgreSQL cubrió
movimientos parciales, concurrencia y aislamiento por PDV sobre una base
descartable. La pasada completa desde navegador queda pendiente porque el
servicio de navegador no estuvo disponible.
