import { INestApplication } from '@nestjs/common';

export function setupApp(app: INestApplication) {
  app.setGlobalPrefix('api/v1');
  app.enableCors({
    origin: process.env.WEB_ORIGIN ?? 'http://localhost:3000',
  });
}
