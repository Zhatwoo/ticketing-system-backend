import { Body, Controller, Delete, Get, Put } from '@nestjs/common';
import { z } from 'zod';
import { Db } from '../db';
import { Access, InOrg, Needs } from '../orgs/access';
import type { Ctx } from '../orgs/access';
import { DomainsService } from './domains.service';

// 64 is the longest name a certificate can carry.
const newDomain = z.object({
  domain: z
    .string()
    .trim()
    .toLowerCase()
    .max(64)
    .regex(/^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/, {
      message: 'Write only the domain, such as support.yourcompany.com.',
    }),
});

@Access('admin')
@Controller('orgs/:org/custom-domain')
export class DomainsController {
  constructor(
    private readonly db: Db,
    private readonly domains: DomainsService,
  ) {}

  @Get()
  get(@InOrg() { org }: Ctx) {
    return this.domains.get(org.id);
  }

  @Needs('custom_domain')
  @Put()
  async connect(
    @InOrg() { org, user }: Ctx,
    @Body({ schema: newDomain }) { domain }: z.infer<typeof newDomain>,
  ) {
    await this.domains.connect(org.id, domain);
    await this.db
      .audit(org.id, user.name, 'Added a custom domain', domain)
      .run();
  }

  /** Also after a downgrade, so the domain can be used elsewhere. */
  @Delete()
  async remove(@InOrg() { org, user }: Ctx) {
    await this.domains.release(org.id);
    await this.db
      .audit(org.id, user.name, 'Removed the custom domain', org.name)
      .run();
  }
}
