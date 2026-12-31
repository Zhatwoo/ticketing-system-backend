import type { NestExpressApplication } from '@nestjs/platform-express';
import { validationPipe } from './validation';

export function setupApp(app: NestExpressApplication) {
  app.setGlobalPrefix('api/v1');
  app.enableCors({
    origin: process.env.WEB_ORIGIN ?? 'http://localhost:3000',
  });
  // The default is 100 KB, and a help article can be longer.
  app.useBodyParser('json', { limit: '1mb' });
  app.useGlobalPipes(validationPipe());
}
