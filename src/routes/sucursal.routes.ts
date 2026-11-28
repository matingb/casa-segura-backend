import { Router } from 'express';
import { SucursalController } from '../controllers/sucursal.controller';
import { authMiddleware } from '../middlewares/auth.middleware';
import { alcanceMiddleware } from '../middlewares/alcance.middleware';

const router = Router();
const controller = new SucursalController();

router.use(authMiddleware, alcanceMiddleware);

// Las sucursales a las que el usuario tiene acceso (lo usa el SucursalContext).
router.get('/', controller.getAllByUser);

// La configuración administrativa devuelve fichas completas solo de PDV propios.
router.get('/admin',                controller.getAll);
router.get('/opciones-asignacion',  controller.getOpcionesAsignacion);
// Referencia mínima del tenant para excepciones globales (categorías y casa central).
router.get('/referencias-globales', controller.getReferenciasGlobales);
router.get('/:id/uso',              controller.getResumenUso);
router.get('/:id/usuarios',         controller.getUsuarios);
router.post('/',                    controller.create);
router.patch('/:id',                controller.update);
router.delete('/:id',               controller.delete);

export default router;
