/**
 * Ingests a building manual or bylaws text/markdown file into `tenant_manual_chunks`
 * for zero-cost PostgreSQL Spanish Full-Text Search RAG.
 *
 * Usage:
 *   npx tsx --env-file=../../.env src/scripts/ingest-manual.ts <tenantCode> <documentName> <filePath>
 */
import { readFile } from 'node:fs/promises';
import { PrismaService } from '../common/prisma/prisma.service.js';
import { ManualSearchService } from '../modules/messaging/manual-search.service.js';

async function main() {
  const [, , tenantCode, documentName, filePath] = process.argv;
  if (!tenantCode || !documentName || !filePath) {
    console.error('Uso: ingest-manual.ts <tenantCode> <documentName> <filePath>');
    process.exit(1);
  }

  const raw = await readFile(filePath, 'utf8');
  const prisma = new PrismaService();
  await prisma.$connect();
  try {
    const tenant = await prisma.tenant.findUnique({ where: { code: tenantCode }, select: { id: true, name: true } });
    if (!tenant) {
      console.error(`No existe el edificio con código "${tenantCode}".`);
      process.exit(1);
    }
    const manual = new ManualSearchService(prisma);
    const count = await manual.replaceDocument(tenant.id, documentName, raw);
    console.log(`Listo: ${count} fragmentos cargados para "${tenant.name}" (${documentName}).`);
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
