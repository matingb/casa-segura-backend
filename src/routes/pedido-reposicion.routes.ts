import { Router } from 'express';
import { PedidoReposicionController } from '../controllers/pedido-reposicion.controller';
import { authMiddleware } from '../middlewares/auth.middleware';
import { alcanceMiddleware } from '../middlewares/alcance.middleware';

const router = Router();
const controller = new PedidoReposicionController();

router.use(authMiddleware, alcanceMiddleware);

router.get('/contexto',       controller.getContexto);
router.get('/compras',        controller.getComprasAgregadas);
router.post('/lote/trasladar', controller.asignarTrasladoLote);
router.post('/lote/comprar',  controller.comprarYAsignarLote);

router.get('/',               controller.getAll);
router.get('/valores-unicos', controller.getValoresUnicos);
router.get('/:id',            controller.getById);
router.post('/',              controller.create);
router.put('/:id',            controller.update);
router.post('/:id/en-revision', controller.marcarEnRevision);
router.post('/:id/liberar',   controller.liberarReservas);
router.post('/:id/enviar',    controller.enviarRemito);
router.post('/:id/recibir',   controller.confirmarRecepcion);

export default router;
