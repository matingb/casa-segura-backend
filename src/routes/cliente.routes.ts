import { Router } from 'express';
import { ClienteController } from '../controllers/cliente.controller';
import { ClienteDescuentoController } from '../controllers/cliente-descuento.controller';
import { authMiddleware } from '../middlewares/auth.middleware';
import { alcanceMiddleware } from '../middlewares/alcance.middleware';

const router = Router();
const clienteController = new ClienteController();
const descuentoController = new ClienteDescuentoController();

router.use(authMiddleware, alcanceMiddleware);

router.get('/',               clienteController.getAllClientes);
router.get('/valores-unicos', clienteController.getValoresUnicos);
router.get('/:id',            clienteController.getCliente);
router.post('/',              clienteController.createCliente);
router.patch('/:id',          clienteController.updateCliente);
router.delete('/:id',         clienteController.deleteCliente);

// Descuentos del cliente
router.get('/:id/descuentos',                          descuentoController.getDescuentos);
router.post('/:id/descuentos/categoria',               descuentoController.asignarCategoria);
router.delete('/:id/descuentos/categoria/:descuentoId', descuentoController.quitarCategoria);
router.post('/:id/descuentos/producto',                descuentoController.asignarProducto);
router.delete('/:id/descuentos/producto/:descuentoId', descuentoController.quitarProducto);
router.put('/:id/region',                              descuentoController.asignarRegion);
router.delete('/:id/region/:sucursalId',               descuentoController.quitarRegion);

export default router;
