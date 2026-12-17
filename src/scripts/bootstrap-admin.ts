import 'dotenv/config';
import { loadDatabaseEnv } from '../config/env.js';
import { connectToDatabase, disconnectFromDatabase } from '../db/mongoose.js';
import { UserProfileModel } from '../models/user-profile.js';
import { createLogger } from '../utils/logger.js';

/**
 * One-time ADMIN bootstrap.
 *
 * Better Auth owns user creation, so this script never creates credentials or
 * auth records. The person must first exist in Better Auth, then their
 * Better Auth user id is linked to an application UserProfile with role ADMIN.
 *
 * Guarded by:
 *   1. `--confirm` flag AND a 32+ character `ADMIN_BOOTSTRAP_SECRET`
 *   2. an explicit Better Auth user id (`--auth-user-id=<id>` or ADMIN_AUTH_USER_ID)
 *   3. refusal when any ADMIN profile already exists (one-time by design)
 */
const MIN_SECRET_LENGTH = 32;

interface BootstrapOptions {
  authUserId?: string;
  confirm: boolean;
}

function parseArgs(argv: readonly string[]): BootstrapOptions {
  const authUserIdArg = argv.find((arg) => arg.startsWith('--auth-user-id='));
  const authUserId =
    authUserIdArg?.slice('--auth-user-id='.length) ?? process.env['ADMIN_AUTH_USER_ID'];

  return {
    confirm: argv.includes('--confirm'),
    ...(authUserId ? { authUserId } : {}),
  };
}

async function bootstrapAdmin(): Promise<void> {
  const env = loadDatabaseEnv();
  const logger = createLogger(env.LOG_LEVEL);
  const options = parseArgs(process.argv.slice(2));

  const secret = process.env['ADMIN_BOOTSTRAP_SECRET'];
  const confirmed =
    options.confirm && secret !== undefined && secret.length >= MIN_SECRET_LENGTH;

  if (!confirmed) {
    throw new Error(
      `Refusing to bootstrap an admin. Pass --confirm and set a ${MIN_SECRET_LENGTH}+ character ADMIN_BOOTSTRAP_SECRET.`,
    );
  }

  if (!options.authUserId) {
    throw new Error(
      'Provide the Better Auth user id with --auth-user-id=<id> or ADMIN_AUTH_USER_ID.',
    );
  }

  await connectToDatabase(env.MONGODB_URI, logger);

  try {
    const existingAdmin = await UserProfileModel.exists({ role: 'ADMIN' });
    if (existingAdmin) {
      throw new Error(
        'An ADMIN profile already exists. This bootstrap is one-time; use normal role management instead.',
      );
    }

    const profile = await UserProfileModel.findOneAndUpdate(
      { authUserId: options.authUserId },
      { $set: { role: 'ADMIN', isActive: true } },
      { upsert: true, returnDocument: 'after', runValidators: true, setDefaultsOnInsert: true },
    );

    logger.info({ userProfileId: profile?._id.toString() }, 'One-time admin bootstrap complete');
  } finally {
    await disconnectFromDatabase(logger);
  }
}

bootstrapAdmin().catch((error: unknown) => {
  console.error('Admin bootstrap failed:', error);
  process.exit(1);
});
