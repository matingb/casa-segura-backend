import { Router } from 'express';
import { RegionController } from '../controllers/region.controller';
import { authMiddleware } from '../middlewares/auth.middleware';
import { alcanceMiddleware } from '../middlewares/alcance.middleware';

const router = Router();
const controller = new RegionController();

router.use(authMiddleware, alcanceMiddleware);

router.get('/',                     controller.getRegiones);
router.get('/sucursal/:sucursalId', controller.getRegionesPorSucursal);
router.get('/:id',                  controller.getRegion);
router.post('/',                    controller.createRegion);
router.put('/:id',                  controller.updateRegion);
router.patch('/:id',                controller.updateRegion);
router.delete('/:id',               controller.deleteRegion);

export default router;
