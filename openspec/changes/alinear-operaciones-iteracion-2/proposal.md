# Operaciones de Casa Segura en Iteración 2

## Why

Las compras y ventas ya permiten diferir parte de sus impactos. Las entregas de venta, los traslados y el historial de movimientos todavía tienen comportamientos que difieren de la Iteración 2. Este borrador documenta el estado del checkout, las brechas y los escenarios para verificar el comportamiento objetivo.

## What Changes

- Hacer consultable y descargable cada movimiento de stock o dinero, con numeración incremental. Incorporar el identificador visible y la impresión de las operaciones.
- Incorporar presupuestos de compra y venta y habilitar la edición y baja de operaciones consolidadas antes de su primer impacto.
- **BREAKING** para el efecto del alta. Una venta puede quedar pendiente si falta stock, y toda entrega efectiva debe validarlo. Dar de alta un traslado pasa a registrar el plan de traslado, con despacho en origen y recepción en destino como acciones distintas.
- Actualizar el costo de reposición al registrar una compra consolidada. La compra sigue siendo general y las recepciones identifican las sucursales.
- Incorporar ajustes de stock o dinero con motivo libre. Aplicar la regla de saldo financiero no negativo y precisar el alcance del movimiento financiero independiente.
- Permitir originar un traslado desde un pedido de reposición y conservar la creación de compras desde el pedido.

## Capabilities

### New Capabilities

- `ciclo-operaciones` comprende la operación comercial, el presupuesto, los movimientos y sus documentos.
- `traslados-de-stock` comprende el despacho, la recepción y el vínculo con reposición.
- `ajustes-y-saldos` comprende ajustes de stock y dinero y la validación de débitos.

### Modified Capabilities

Los requisitos de [compras centralizadas](../compras-centralizadas-y-bloqueo-operaciones/specs/compras-centralizadas/spec.md) sirven de base. Ese change está presente en el checkout y su capacidad todavía vive bajo `openspec/changes`.

## Impact

API y persistencia de operaciones, stock, cuentas financieras y origen desde reposición. Dashboard, rediseño del circuito general de pedidos y administración de roles quedan fuera de esta propuesta.

Fuentes y comparación por flujo en el [diseño](design.md). Contraparte en [Frontend](../../../../casa-segura-frontend/openspec/changes/alinear-operaciones-iteracion-2/proposal.md).
