import { User } from '@supabase/supabase-js';
import { SucursalAlcance } from '../services/sucursal-alcance.service';

declare global {
  namespace Express {
    interface Request {
      user?: User;
      alcance?: SucursalAlcance;
    }
  }
}
