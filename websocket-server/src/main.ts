import { NestFactory } from '@nestjs/core';
import { AppModule } from './app.module.js';
import { IoAdapter } from '@nestjs/platform-socket.io';
import { ValidationPipe } from '@nestjs/common';

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  app.useWebSocketAdapter(new IoAdapter(app));
  app.useGlobalPipes(new ValidationPipe());

  // Route SIGINT (Ctrl-C) and SIGTERM (deploy, Docker stop, K8s scale) through
  // app.close() so `onModuleDestroy` runs: mediasoup worker closed, Redis
  // connection quitted, sockets torn down — clean resources, no leaked handles.
  app.enableShutdownHooks();

  await app.listen(process.env.PORT ?? 3002);

  // Hard exit if the shutdown hooks do not finish within 10s (a stuck worker
  // or a Redis call in a retry loop should not keep the container alive).
  process.on('SIGTERM', () => {
    const timer = setTimeout(() => {
      console.error('force-exiting: SIGTERM shutdown did not complete in 10s');
      process.exit(1);
    }, 10_000);
    // Unref so the timer itself does not keep the process alive if Nest's
    // graceful shutdown did complete.
    timer.unref?.();
  });
}
await bootstrap();