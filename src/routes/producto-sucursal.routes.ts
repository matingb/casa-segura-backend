import { Router } from 'express';
import { ProductoSucursalController } from '../controllers/producto-sucursal.controller';
import { authMiddleware } from '../middlewares/auth.middleware';
import { alcanceMiddleware } from '../middlewares/alcance.middleware';

const router = Router();
const controller = new ProductoSucursalController();

router.use(authMiddleware, alcanceMiddleware);

router.get('/',               controller.getAll);
router.get('/valores-unicos', controller.getValoresUnicos);
router.get('/:id',            controller.getById);
router.post('/',              controller.create);
router.patch('/:id',          controller.update);
router.delete('/:id',         controller.delete);

export default router;
