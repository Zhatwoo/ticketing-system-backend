import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import type { Request } from 'express';
import { tap } from 'rxjs';
import { Outbox } from '../notifications/outbox';
import type { VisitorCtx } from '../orgs/access';

/** After a change in a company, its open pages load again. */
@Injectable()
export class RefreshInterceptor implements NestInterceptor {
  constructor(private readonly outbox: Outbox) {}

  intercept(context: ExecutionContext, next: CallHandler) {
    const { method, path, ctx } = context
      .switchToHttp()
      .getRequest<Request & { ctx?: VisitorCtx }>();
    // Reading notifications concerns nobody else.
    if (!ctx || method === 'GET' || path.endsWith('/notifications/read'))
      return next.handle();
    return next
      .handle()
      .pipe(tap({ complete: () => this.outbox.refresh(ctx.org.id) }));
  }
}
