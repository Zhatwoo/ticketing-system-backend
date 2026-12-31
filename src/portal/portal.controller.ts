import {
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import { z } from 'zod';
import { CurrentUser, Public } from '../auth/auth.guard';
import type { User } from '../auth/auth.guard';
import { Db } from '../db';
import { fail, notFound } from '../errors';
import { Access, InOrg } from '../orgs/access';
import type { Ctx, VisitorCtx } from '../orgs/access';
import { contactStatement } from '../orgs/contacts';
import type { ContactRef } from '../orgs/contacts';
import { line } from '../validation';

const search = z.object({ q: z.string().max(200).optional() });
const vote = z.object({ helpful: z.boolean() });
const profile = z.object({ name: line(100), phone: z.string().trim().max(40) });

type Article = { id: string; title: string; body: string };

@Access('visitor')
@Controller('orgs/:org')
export class PortalController {
  constructor(private readonly db: Db) {}

  @Public()
  @Get('public')
  organization(@InOrg() { org: { name, slug, logoUrl, color } }: VisitorCtx) {
    return { name, slug, logoUrl, color };
  }

  @Public()
  @Get('public/article-categories')
  articleCategories(@InOrg() { org }: VisitorCtx) {
    return this.db.all(
      'select id, name from article_categories where organization_id = ? order by rowid',
      org.id,
    );
  }

  /** Internal articles are for employees and staff, never for customers or visitors. */
  private readable({ org, role }: VisitorCtx, slug?: string) {
    return this.db.all<Article>(
      `select id, slug, title, body, category_id as categoryId, status, visibility, helpful,
        not_helpful as notHelpful, updated_at as updatedAt
      from articles where organization_id = ? and status = 'published'
        ${role && role !== 'customer' ? '' : `and visibility = 'public'`} ${slug ? 'and slug = ?' : ''} order by rowid`,
      org.id,
      ...(slug ? [slug] : []),
    );
  }
  private async oneArticle(ctx: VisitorCtx, slug: string) {
    const [found] = await this.readable(ctx, slug);
    return found ?? notFound('article');
  }

  // shortcut: reads every published article to search it, use an FTS5 table past a few hundred articles
  @Public()
  @Get('public/articles')
  async articles(
    @InOrg() ctx: VisitorCtx,
    @Query({ schema: search }) { q }: z.infer<typeof search>,
  ) {
    const list = await this.readable(ctx);
    if (!q) return list;
    const words = q
      .toLowerCase()
      .split(/\s+/)
      .filter((w) => w.length > 2);
    return list
      .map((article) => {
        const text = `${article.title} ${article.body}`.toLowerCase();
        return { article, score: words.filter((w) => text.includes(w)).length };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .map((x) => x.article);
  }

  @Public()
  @Get('public/articles/:slug')
  article(@InOrg() ctx: VisitorCtx, @Param('slug') slug: string) {
    return this.oneArticle(ctx, slug);
  }

  // shortcut: anyone can vote more than once, store votes per person if the counts start to matter
  @Public()
  @Post('public/articles/:slug/feedback')
  async feedback(
    @InOrg() ctx: VisitorCtx,
    @Param('slug') slug: string,
    @Body({ schema: vote }) { helpful }: z.infer<typeof vote>,
  ) {
    const { id } = await this.oneArticle(ctx, slug);
    const column = helpful ? 'helpful' : 'not_helpful';
    await this.db
      .sql(`update articles set ${column} = ${column} + 1 where id = ?`, id)
      .run();
  }

  /** Someone who signed up in the portal becomes a customer of this company. */
  @Post('public/join')
  async join(@InOrg() { org, role }: VisitorCtx, @CurrentUser() user: User) {
    if (role) return;
    const [added] = await this.db.batch([
      this.db.sql(
        `insert into memberships (organization_id, user_id, role) values (?, ?, 'customer')
        on conflict do nothing`,
        org.id,
        user.id,
      ),
      contactStatement(this.db, org.id, user.email, user.name),
    ]);
    if (!added.meta.changes)
      fail(
        403,
        'forbidden',
        'Your access to this company was turned off. Contact the company to get it back.',
      );
  }

  @Access('member')
  @Get('profile')
  async profile(@InOrg() { org, user }: Ctx) {
    const contact = await this.db.first(
      `select id, coalesce(nullif(name, ''), email) as name, email, phone, company_id as companyId,
        created_at as createdAt
      from contacts where organization_id = ? and user_id = ?`,
      org.id,
      user.id,
    );
    return (
      contact ?? {
        id: user.id,
        name: user.name,
        email: user.email,
        phone: '',
        companyId: null,
        createdAt: org.createdAt,
      }
    );
  }

  @Access('member')
  @Patch('profile')
  async saveProfile(
    @InOrg() { org, user }: Ctx,
    @Body({ schema: profile }) input: z.infer<typeof profile>,
  ) {
    const contact = await contactStatement(
      this.db,
      org.id,
      user.email,
      input.name,
    ).first<ContactRef>();
    await this.db.batch([
      this.db.sql(
        'update contacts set name = ?, phone = ? where id = ?',
        input.name,
        input.phone,
        contact!.id,
      ),
      // The same name shows in every company and on the account page.
      this.db.sql(
        'update "user" set name = ? where id = ?',
        input.name,
        user.id,
      ),
    ]);
  }
}
