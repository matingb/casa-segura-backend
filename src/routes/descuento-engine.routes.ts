import { Router } from 'express';
import { DescuentoEngineController } from '../controllers/descuento-engine.controller';
import { authMiddleware } from '../middlewares/auth.middleware';
import { alcanceMiddleware } from '../middlewares/alcance.middleware';

const router = Router();
const controller = new DescuentoEngineController();

router.use(authMiddleware, alcanceMiddleware);

router.get('/lista-cliente', controller.listaCliente);
router.get('/lista-sucursal', controller.listaSucursal);

// Evaluación centralizada de descuentos y análisis de margen
router.post('/evaluar', controller.evaluar);
router.post('/calcular', controller.evaluar);

export default router;
