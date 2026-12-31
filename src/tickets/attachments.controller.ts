import {
  Controller,
  Get,
  Header,
  Inject,
  Param,
  Post,
  StreamableFile,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Public, TakesApiKeys } from '../auth/auth.guard';
import { Db } from '../db';
import { ENV } from '../env';
import type { Env } from '../env';
import { fail, notFound } from '../errors';
import { Access, InOrg } from '../orgs/access';
import type { Ctx, VisitorCtx } from '../orgs/access';
import { isStaff } from '../orgs/defaults';
import { MAX_FILE_SIZE, acceptedType, saveFile } from './files';
import { attachmentUrl } from './tickets.service';

/** Shown in the page. Everything else downloads, because an SVG or HTML file could run scripts on this site. */
const INLINE = /^image\/(png|jpeg|gif|webp|avif)$/;

type Upload = {
  originalname: string;
  mimetype: string;
  size: number;
  buffer: Buffer;
};

@TakesApiKeys()
@Controller('orgs/:org/attachments')
export class AttachmentsController {
  constructor(
    @Inject(ENV) private readonly env: Env,
    private readonly db: Db,
  ) {}

  // shortcut: a file nobody sends stays in R2, clean them up in the cron when storage costs start to matter
  @Post()
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: MAX_FILE_SIZE, files: 1 },
      defParamCharset: 'utf8',
    }),
  )
  async upload(@InOrg() { org, user }: Ctx, @UploadedFile() file?: Upload) {
    if (!file) return fail(400, 'invalid_input', 'Choose a file to attach.');
    const contentType = acceptedType(file.originalname, file.mimetype);
    if (!contentType)
      return fail(
        415,
        'file_type',
        'This file type is not accepted. Attach an image, PDF, Word, Excel, CSV, text or ZIP file.',
      );
    const saved = await saveFile(
      this.env,
      this.db,
      org.id,
      user.isKey ? null : user.id,
      file.originalname,
      contentType,
      new Uint8Array(file.buffer),
    );
    return { ...saved, url: attachmentUrl(org.slug, saved.id) };
  }

  /** Readable by whoever may read its message, the person who uploaded it, and everyone when it is the logo. */
  @Public()
  @Access('visitor')
  @Header('X-Content-Type-Options', 'nosniff')
  @Header('Content-Security-Policy', "default-src 'none'; sandbox")
  @Header('Cache-Control', 'private, max-age=3600')
  @Get(':id')
  async download(
    @InOrg() { org, role, user }: VisitorCtx,
    @Param('id') id: string,
  ) {
    const found = await this.db.first<{
      name: string;
      contentType: string;
      uploadedBy: string | null;
      isInternal: number | null;
      requester: string | null;
    }>(
      `select f.file_name as name, f.content_type as contentType, f.uploaded_by as uploadedBy,
        m.is_internal as isInternal, c.user_id as requester
      from attachments f
      left join ticket_messages m on m.id = f.message_id
      left join tickets t on t.id = m.ticket_id
      left join contacts c on c.organization_id = t.organization_id and c.id = t.requester_id
      where f.organization_id = ? and f.id = ?`,
      org.id,
      id,
    );
    const mayRead =
      found &&
      (org.logoUrl === attachmentUrl(org.slug, id) ||
        isStaff(role) ||
        (role &&
          user &&
          (found.uploadedBy === user.id ||
            (found.requester === user.id && found.isInternal === 0))));
    const file = mayRead && (await this.env.FILES.get(`${org.id}/${id}`));
    if (!file) return notFound('file');
    const name = encodeURIComponent(found.name).replace(
      /['()*]/g,
      (c) => `%${c.charCodeAt(0).toString(16)}`,
    );
    return new StreamableFile(new Uint8Array(await file.arrayBuffer()), {
      type: found.contentType,
      disposition: `${INLINE.test(found.contentType) ? 'inline' : 'attachment'}; filename*=UTF-8''${name}`,
    });
  }
}
