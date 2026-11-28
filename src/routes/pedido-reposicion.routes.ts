import { Router } from 'express';
import { PedidoReposicionController } from '../controllers/pedido-reposicion.controller';
import { authMiddleware } from '../middlewares/auth.middleware';
import { alcanceMiddleware } from '../middlewares/alcance.middleware';

const router = Router();
const controller = new PedidoReposicionController();

router.use(authMiddleware, alcanceMiddleware);

router.get('/',               controller.getAll);
router.get('/valores-unicos', controller.getValoresUnicos);
router.post('/',              controller.create);

export default router;
