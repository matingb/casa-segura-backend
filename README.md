# CasaSegura Backend

API REST del sistema CasaSegura, construida con Express y TypeScript. Expone los servicios de gestión comercial y de inventario para el frontend.

## Componentes

- **API:** rutas, controladores, servicios, repositorios, middleware de autenticación y utilidades en `src/`.
- **Dominios:** productos y stock por sucursal, clientes, proveedores, operaciones y pagos, reposición, descuentos, usuarios, roles, regiones y cotizaciones.
- **Persistencia:** PostgreSQL mediante `pg`. El esquema se versiona en `supabase/migrations/` y los datos iniciales de desarrollo están en `supabase/seed.sql`.
- **Supabase:** Auth para iniciar y validar sesiones, y Storage para las imágenes de productos.

## Requisitos

- Node.js 20 o posterior y npm.
- Docker Desktop (o un runtime compatible con Docker).
- Supabase CLI. En Windows se puede instalar con Scoop; consulta también la [guía oficial de instalación](https://supabase.com/docs/guides/local-development/cli/getting-started).

En Windows, con Scoop instalado:

```powershell
scoop bucket add supabase https://github.com/supabase/scoop-bucket.git
scoop install supabase
```

## Puesta en marcha local

Ejecuta los comandos desde la carpeta `casa-segura-backend`.

1. Instala las dependencias del backend:

   ```bash
   npm install
   ```

2. Inicia Supabase local. La primera vez descarga y levanta los servicios configurados en `supabase/config.toml`; aplica las migraciones y el seed del proyecto.

   ```bash
   supabase start
   supabase status
   ```

   `supabase status` muestra las URLs y claves locales. Supabase Studio queda disponible en <http://127.0.0.1:54323>.

3. Si todavía no tienes `.env`, créalo a partir de `.env.example` y completa los valores locales. En PowerShell, Bash o Zsh puedes copiarlo con:

   ```bash
   cp .env.example .env
   ```

   La CLI usa por defecto la URL de API `http://127.0.0.1:54321` y la base `postgresql://postgres:postgres@127.0.0.1:54322/postgres`.

   ```dotenv
   PORT=8080
   SUPABASE_URL=http://127.0.0.1:54321
   SUPABASE_KEY=<clave-anon-local>
   SUPABASE_SERVICE_ROLE_KEY=<clave-service-role-local>
   DB_URL=postgresql://postgres:postgres@127.0.0.1:54322/postgres
   ```

   Copia las claves de `supabase status`: usa la clave `anon` en `SUPABASE_KEY` y la `service_role` en `SUPABASE_SERVICE_ROLE_KEY`. Esta última es secreta y debe permanecer en el backend. `.env` está excluido de Git. `FRONTEND_URL` es opcional; por defecto el CORS permite `http://localhost:3000`.

4. Arranca el servidor en modo desarrollo:

   ```bash
   npm run dev
   ```

   La API escucha en <http://localhost:8080> por defecto. Las rutas están agrupadas bajo `/api`; autenticación en `/api/auth` y recursos como productos, clientes, sucursales y operaciones en sus respectivos endpoints.

Para volver a crear desde cero **la base local** y cargar de nuevo migraciones y datos de ejemplo, ejecuta `supabase db reset`. Esto borra los datos locales actuales. Al terminar el trabajo, detén los servicios con `supabase stop`.

## Comandos útiles

- `npm run dev`: servidor de desarrollo con recarga.
- `npm run build`: compila TypeScript en `dist/`.
- `npm run build` y luego `npm start`: compila y ejecuta la API.
- `npm test`: ejecuta las pruebas con Vitest.
