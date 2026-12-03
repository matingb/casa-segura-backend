import { Router } from 'express';
import { OperacionController } from '../controllers/operacion.controller';
import { authMiddleware } from '../middlewares/auth.middleware';
import { alcanceMiddleware } from '../middlewares/alcance.middleware';

const router = Router();
const controller = new OperacionController();

router.use(authMiddleware, alcanceMiddleware);

router.get('/',                       controller.getAll);
router.get('/valores-unicos',         controller.getValoresUnicos);
router.get('/destinos-traslado',     controller.destinosTraslado);
router.get('/:id',                    controller.getById);
router.post('/',                      controller.create);
router.patch('/:id',                  controller.create);
router.post('/:id/convertir',          controller.create);
router.post('/:id/traslado/:accion',   controller.confirmarTraslado);
router.post('/:id/impactos-stock',    controller.registrarImpactoStock);
router.post('/:id/pagos',             controller.registrarPago);
router.delete('/:id/pagos/:pagoId',   controller.eliminarPago);
router.post('/:id/cancelar',          controller.cancelar);

export default router;

