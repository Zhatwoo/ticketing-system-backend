import { existsSync } from 'node:fs';
import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module';
import { setupApp } from './setup';

async function bootstrap() {
  if (existsSync('.env')) process.loadEnvFile();
  const app = await NestFactory.create(AppModule);
  setupApp(app);
  // 3001 because the Next.js frontend uses 3000
  await app.listen(process.env.PORT ?? 3001);
}
void bootstrap();
