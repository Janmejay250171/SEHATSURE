import mongoose from 'mongoose';
import { connectDB } from '../config/db.js';
import { purgeOrganizationPilotData } from '../services/pilotPurgeService.js';

async function main() {
  const orgId = process.argv[2];
  const operatorArg = process.argv[3];
  if (!orgId) {
    console.error('Usage: tsx src/scripts/purgePilotOrg.ts <organizationId> [operator]');
    process.exit(1);
  }

  await connectDB();
  const certificate = await purgeOrganizationPilotData(orgId, operatorArg);
  console.log(JSON.stringify(certificate, null, 2));

  if (mongoose.connection.readyState === 1) {
    await mongoose.disconnect();
  }

  if (!certificate.verification.allZero) {
    console.error('Purge verification failed: non-zero records remain.');
    process.exit(2);
  }
}

main().catch((err) => {
  console.error('Purge failed:', err);
  process.exit(1);
});
