# Traslados de stock

## Purpose

Registrar la mercadería que sale de una sucursal y controlar su ingreso a otra en el momento de cada confirmación.

## ADDED Requirements

### Requirement: Despacho y recepción por sucursal

El sistema SHALL permitir crear un traslado desde una sucursal asignada hacia un destino válido del tenant. El despacho SHALL descontar stock en origen y requerir autorización en origen. La recepción SHALL ocurrir luego del despacho, sumar stock en destino y requerir autorización en destino. Los costos de reposición SHALL conservar sus valores.

#### Scenario: Tres etapas con stocks independientes

- **WHEN** se crea un traslado de seis unidades, se despacha desde origen y finalmente se recibe en destino
- **THEN** la creación conserva ambos stocks, el despacho resta seis en origen y la recepción suma seis en destino
- **AND** las dos confirmaciones conservan los costos de reposición de ambos PDV

#### Scenario: Confirmación fuera de etapa o sucursal

- **WHEN** se intenta recibir antes del despacho, despachar sin acceso al origen o recibir sin acceso al destino
- **THEN** se rechaza la acción y los stocks y el historial se conservan

#### Scenario: Despacho repetido o sin existencias

- **WHEN** se reintenta un despacho ya confirmado o se intenta uno nuevo sin stock suficiente
- **THEN** un mismo despacho solo descuenta una vez y el despacho con stock insuficiente conserva el estado previo

### Requirement: Conservar el historial del traslado

El traslado SHALL poder darse de baja antes del despacho y mientras carezca de impactos. Una diferencia entre lo despachado y lo recibido SHALL resolverse mediante un ajuste identificado.

#### Scenario: Diferencia después del despacho

- **WHEN** se despachan diez unidades y se detecta que llegaron ocho
- **THEN** se conserva el despacho de diez y la diferencia se regulariza con un ajuste trazable

### Requirement: Crear traslados desde reposición

El sistema SHALL permitir originar un traslado desde un pedido de reposición accesible y conservar su vínculo. El pedido SHALL aportar sus productos, cantidades y sucursal solicitante al circuito de traslado.

#### Scenario: Traslado para un pedido existente

- **WHEN** un usuario autorizado registra un traslado desde un pedido de la sucursal destino
- **THEN** se conserva el vínculo con el pedido y el stock solo cambia al ejecutar los pasos del traslado
