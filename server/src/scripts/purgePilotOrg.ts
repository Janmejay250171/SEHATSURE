import mongoose from 'mongoose';
import { connectDB } from '../config/db.js';
import { purgeOrganizationPilotData } from '../services/pilotPurgeService.js';

async function main() {
  const orgId = process.argv[2];
  if (!orgId) {
    console.error('Usage: tsx src/scripts/purgePilotOrg.ts <organizationId>');
    process.exit(1);
  }

  await connectDB();
  const receipt = await purgeOrganizationPilotData(orgId);
  console.log(JSON.stringify(receipt, null, 2));

  if (mongoose.connection.readyState === 1) {
    await mongoose.disconnect();
  }

  if (!receipt.verification.allZero) {
    console.error('Purge verification failed: non-zero records remain.');
    process.exit(2);
  }
}

main().catch((err) => {
  console.error('Purge failed:', err);
  process.exit(1);
});
