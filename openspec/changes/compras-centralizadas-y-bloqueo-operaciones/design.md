## Decisions

La compra conserva el autor y los productos del tenant. Un usuario activo del tenant puede operar sobre la compra centralizada. La recepción exige una asignación activa a la sucursal elegida y un producto habilitado en su stock.

`POST /api/operaciones` recibe los renglones de compra con `producto_id`. `POST /api/operaciones/:id/impactos-stock` recibe el destino y puede vincular un pedido de esa sucursal. Las recepciones usan un identificador de solicitud para evitar duplicados ante un reintento.

El primer impacto se guarda de forma persistente. La cancelación queda disponible hasta entonces. Los pagos registrados se conservan en el historial.

Las recepciones históricas se migran con las cantidades acumuladas conocidas sin volver a impactar el stock. Los pedidos vinculados reflejan las unidades recibidas en su sucursal.

El formulario de compra ofrece un panel Stock con el diseño del panel Pago. El usuario puede recibir en una única sucursal, elegir cantidades y destinos por producto o recibir más adelante. El alta envía las recepciones opcionales agrupadas por sucursal. El backend resuelve los índices de los renglones a identificadores de detalle y registra stock y pago en la misma transacción que la compra.
