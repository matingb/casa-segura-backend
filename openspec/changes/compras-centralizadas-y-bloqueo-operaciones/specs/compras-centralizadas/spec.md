## ADDED Requirements

### Requirement: Compra centralizada

El sistema SHALL registrar compras con productos del tenant y asignar sucursal al recibir mercadería.

#### Scenario: Recepción parcial en varias sucursales

- **WHEN** se recibe una parte de una compra en una sucursal autorizada y el resto en otra
- **THEN** el sistema registra ambas recepciones sobre la misma compra y actualiza sus respectivos stocks

#### Scenario: Recepción desde el alta de compra

- **WHEN** el usuario elige destinos y cantidades en el panel Stock
- **THEN** el alta registra la compra y los ingresos válidos en sus respectivas sucursales en una única transacción
- **AND** las unidades sin recibir quedan pendientes

#### Scenario: Reintento de recepción

- **WHEN** se reenvían los datos de una recepción ya registrada con el mismo identificador de solicitud
- **THEN** el sistema conserva el único impacto de stock y devuelve el detalle de la compra

### Requirement: Operación bloqueada tras el primer impacto

El sistema SHALL impedir la edición o baja de operaciones con movimientos de stock o financieros registrados.

#### Scenario: Operación con impacto parcial

- **WHEN** se registra el primer movimiento
- **THEN** la operación queda bloqueada para cambios y sigue admitiendo movimientos adicionales válidos
