import { newId } from '../db';
import type { Db } from '../db';
import type { Env } from '../env';

// The same limit and types as lib/rules.ts in the web app.
export const MAX_FILE_SIZE = 10 * 1024 * 1024;
const ACCEPTED = /\.(pdf|docx?|xlsx?|csv|txt|zip)$/i;

/** The type to save the file with, or null when this kind of file is not accepted. */
export function acceptedType(name: string, given: string) {
  const type = /^[\w.+-]+\/[\w.+-]+$/.test(given)
    ? given.toLowerCase()
    : 'application/octet-stream';
  return type.startsWith('image/') || ACCEPTED.test(name) ? type : null;
}

/** `uploadedBy` is null for API keys and emails. */
export async function saveFile(
  env: Env,
  db: Db,
  organizationId: string,
  uploadedBy: string | null,
  name: string,
  contentType: string,
  bytes: Uint8Array,
) {
  const id = newId();
  const fileName = name.slice(-200);
  await env.FILES.put(`${organizationId}/${id}`, bytes);
  await db
    .sql(
      'insert into attachments (id, organization_id, uploaded_by, file_name, size, content_type) values (?, ?, ?, ?, ?, ?)',
      id,
      organizationId,
      uploadedBy,
      fileName,
      bytes.byteLength,
      contentType,
    )
    .run();
  return { id, fileName, size: bytes.byteLength, contentType };
}
