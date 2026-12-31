import { DynamicModule, Module } from '@nestjs/common';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { AppController } from './app.controller';
import { AppService } from './app.service';
import { AUTH } from './auth/auth';
import type { Auth } from './auth/auth';
import { AuthGuard } from './auth/auth.guard';
import { BillingController } from './billing/billing.controller';
import { Db } from './db';
import { BACKGROUND, ENV } from './env';
import type { Background, Env } from './env';
import { JobsService } from './jobs.service';
import { MeController } from './me/me.controller';
import { NotificationsController } from './notifications/notifications.controller';
import { Outbox } from './notifications/outbox';
import { AccessGuard } from './orgs/access';
import { OrgsController } from './orgs/orgs.controller';
import { OrgsService } from './orgs/orgs.service';
import { PlatformController } from './platform/platform.controller';
import { PortalController } from './portal/portal.controller';
import { RefreshInterceptor } from './realtime/refresh.interceptor';
import { ReportsController } from './reports/reports.controller';
import { DataController } from './settings/data.controller';
import { DomainsController } from './settings/domains.controller';
import { DomainsService } from './settings/domains.service';
import { ListsController } from './settings/lists.controller';
import { SettingsController } from './settings/settings.controller';
import { InboundService } from './tickets/inbound.service';
import { AttachmentsController } from './tickets/attachments.controller';
import { TicketsController } from './tickets/tickets.controller';
import { TicketsService } from './tickets/tickets.service';

@Module({})
export class AppModule {
  static register(env: Env, auth: Auth, background: Background): DynamicModule {
    return {
      module: AppModule,
      controllers: [
        AppController,
        MeController,
        OrgsController,
        TicketsController,
        AttachmentsController,
        NotificationsController,
        ReportsController,
        BillingController,
        SettingsController,
        DomainsController,
        DataController,
        PortalController,
        PlatformController,
        // Last: /orgs/:org/:list would also match the routes above.
        ListsController,
      ],
      providers: [
        AppService,
        Db,
        OrgsService,
        Outbox,
        TicketsService,
        InboundService,
        DomainsService,
        JobsService,
        { provide: ENV, useValue: env },
        { provide: AUTH, useValue: auth },
        { provide: BACKGROUND, useValue: background },
        // In this order: who is asking, then what they may do.
        { provide: APP_GUARD, useClass: AuthGuard },
        { provide: APP_GUARD, useClass: AccessGuard },
        { provide: APP_INTERCEPTOR, useClass: RefreshInterceptor },
      ],
    };
  }
}
