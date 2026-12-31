import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import type { PipeTransform } from '@nestjs/common';
import type { z } from 'zod';
import { TakesApiKeys } from '../auth/auth.guard';
import { notFound } from '../errors';
import { Access, InOrg } from '../orgs/access';
import type { Ctx } from '../orgs/access';
import {
  bulk,
  changes,
  filters,
  linkInput,
  mergeInput,
  newMessage,
  newTicket,
  ratingInput,
} from './tickets.schemas';
import type {
  Changes,
  Filters,
  NewMessage,
  NewTicket,
} from './tickets.schemas';
import { TicketsService } from './tickets.service';

const ticketNumber: PipeTransform<string, number> = {
  transform: (value) =>
    /^\d{1,9}$/.test(value) ? Number(value) : notFound('ticket'),
};

@TakesApiKeys()
@Controller('orgs/:org/tickets')
export class TicketsController {
  constructor(private readonly tickets: TicketsService) {}

  @Get()
  list(@InOrg() ctx: Ctx, @Query({ schema: filters }) query: Filters) {
    return this.tickets.list(ctx, query);
  }

  @Post()
  create(@InOrg() ctx: Ctx, @Body({ schema: newTicket }) input: NewTicket) {
    return this.tickets.create(ctx, input);
  }

  @Access('staff')
  @Post('bulk')
  bulk(@InOrg() ctx: Ctx, @Body({ schema: bulk }) input: z.infer<typeof bulk>) {
    return this.tickets.change(ctx, input.numbers, input.changes, true);
  }

  @Get(':number')
  get(@InOrg() ctx: Ctx, @Param('number', ticketNumber) number: number) {
    return this.tickets.get(ctx, number);
  }

  @Access('staff')
  @Patch(':number')
  async update(
    @InOrg() ctx: Ctx,
    @Param('number', ticketNumber) number: number,
    @Body({ schema: changes }) input: Changes,
  ) {
    await this.tickets.change(ctx, [number], input);
  }

  @Post(':number/messages')
  reply(
    @InOrg() ctx: Ctx,
    @Param('number', ticketNumber) number: number,
    @Body({ schema: newMessage }) input: NewMessage,
  ) {
    return this.tickets.reply(ctx, number, input);
  }

  @Access('staff')
  @Post(':number/links')
  link(
    @InOrg() ctx: Ctx,
    @Param('number', ticketNumber) number: number,
    @Body({ schema: linkInput }) input: z.infer<typeof linkInput>,
  ) {
    return this.tickets.link(ctx, number, input.number);
  }

  @Access('staff')
  @Delete(':number/links/:other')
  unlink(
    @InOrg() ctx: Ctx,
    @Param('number', ticketNumber) number: number,
    @Param('other', ticketNumber) other: number,
  ) {
    return this.tickets.unlink(ctx, number, other);
  }

  @Access('staff')
  @Post(':number/merge')
  merge(
    @InOrg() ctx: Ctx,
    @Param('number', ticketNumber) number: number,
    @Body({ schema: mergeInput }) input: z.infer<typeof mergeInput>,
  ) {
    return this.tickets.merge(ctx, number, input.into);
  }

  @Post(':number/close')
  close(@InOrg() ctx: Ctx, @Param('number', ticketNumber) number: number) {
    return this.tickets.close(ctx, number);
  }

  @Post(':number/reopen')
  reopen(@InOrg() ctx: Ctx, @Param('number', ticketNumber) number: number) {
    return this.tickets.reopen(ctx, number);
  }

  @Post(':number/rating')
  rate(
    @InOrg() ctx: Ctx,
    @Param('number', ticketNumber) number: number,
    @Body({ schema: ratingInput }) input: z.infer<typeof ratingInput>,
  ) {
    return this.tickets.rate(ctx, number, input);
  }
}
