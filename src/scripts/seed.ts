import 'dotenv/config';
import { loadDatabaseEnv } from '../config/env.js';
import { connectToDatabase, disconnectFromDatabase } from '../db/mongoose.js';
import { RecyclingCenterModel } from '../models/recycling-center.js';
import { ServiceAreaModel } from '../models/service-area.js';
import { WasteCategoryModel } from '../models/waste-category.js';
import { createLogger } from '../utils/logger.js';

const SAMPLE_CATEGORIES = [
  {
    name: 'Plastic',
    description: 'Bottles, containers and plastic packaging',
    image: '/images/categories/plastic.png',
    pricePerKg: 0.5,
    isActive: true,
  },
  {
    name: 'Paper & Cardboard',
    description: 'Newspapers, office paper and cardboard boxes',
    image: '/images/categories/paper-cardboard.png',
    pricePerKg: 0.2,
    isActive: true,
  },
  {
    name: 'Glass',
    description: 'Glass bottles and jars',
    image: '/images/categories/glass.png',
    pricePerKg: 0.15,
    isActive: true,
  },
  {
    name: 'Metal',
    description: 'Aluminium cans, tins and scrap metal',
    image: '/images/categories/metal.png',
    pricePerKg: 1.2,
    isActive: true,
  },
  {
    name: 'E-Waste',
    description: 'Small electronics and electronic components',
    image: '/images/categories/e-waste.png',
    pricePerKg: 2.5,
    isActive: true,
  },
  {
    name: 'Organic Waste',
    description: 'Food scraps and compostable material',
    image: '/images/categories/organic.png',
    pricePerKg: 0.05,
    isActive: true,
  },
] as const;

const SAMPLE_AREAS = [
  {
    name: 'Downtown',
    code: 'DOWNTOWN',
    description: 'Central business and residential district',
    isActive: true,
  },
  {
    name: 'North District',
    code: 'NORTH',
    description: 'Northern residential district',
    isActive: true,
  },
  {
    name: 'South District',
    code: 'SOUTH',
    description: 'Southern residential and industrial district',
    isActive: true,
  },
] as const;

const SAMPLE_CENTERS = [
  {
    name: 'Central Recycling Hub',
    code: 'RC-CENTRAL',
    areaCode: 'DOWNTOWN',
    address: '100 Green Way, Downtown',
    contactEmail: 'central@ecotrash.example',
    capacityKgPerDay: 5000,
    categoryNames: ['Plastic', 'Paper & Cardboard', 'Glass', 'Metal'],
    isActive: true,
  },
  {
    name: 'North Processing Center',
    code: 'RC-NORTH',
    areaCode: 'NORTH',
    address: '25 Circular Avenue, North District',
    contactEmail: 'north@ecotrash.example',
    capacityKgPerDay: 3000,
    categoryNames: ['Plastic', 'Paper & Cardboard', 'Organic Waste'],
    isActive: true,
  },
  {
    name: 'South Recovery Facility',
    code: 'RC-SOUTH',
    areaCode: 'SOUTH',
    address: '8 Reuse Road, South District',
    contactEmail: 'south@ecotrash.example',
    capacityKgPerDay: 4000,
    categoryNames: ['Glass', 'Metal', 'E-Waste'],
    isActive: true,
  },
] as const;

async function seed(): Promise<void> {
  const env = loadDatabaseEnv();
  const logger = createLogger(env.LOG_LEVEL);

  if (env.NODE_ENV === 'production' && !process.argv.includes('--force')) {
    logger.error('Refusing to seed sample data in production. Re-run with --force if intentional.');
    process.exitCode = 1;
    return;
  }

  await connectToDatabase(env.MONGODB_URI, logger);

  try {
    for (const category of SAMPLE_CATEGORIES) {
      const result = await WasteCategoryModel.updateOne(
        { name: category.name },
        { $setOnInsert: category },
        { upsert: true },
      );
      logger.info(
        { category: category.name, inserted: result.upsertedCount === 1 },
        'Seeded waste category',
      );
    }

    for (const area of SAMPLE_AREAS) {
      const result = await ServiceAreaModel.updateOne(
        { code: area.code },
        { $setOnInsert: area },
        { upsert: true },
      );
      logger.info({ area: area.code, inserted: result.upsertedCount === 1 }, 'Seeded service area');
    }

    for (const center of SAMPLE_CENTERS) {
      const area = await ServiceAreaModel.findOne({ code: center.areaCode }).select('_id').lean();
      if (!area) {
        throw new Error(`Service area "${center.areaCode}" is missing; cannot seed ${center.code}`);
      }

      const categories = await WasteCategoryModel.find({
        name: { $in: center.categoryNames },
      })
        .select('_id')
        .lean();

      const result = await RecyclingCenterModel.updateOne(
        { code: center.code },
        {
          $setOnInsert: {
            name: center.name,
            code: center.code,
            serviceAreaId: area._id,
            address: center.address,
            contactEmail: center.contactEmail,
            capacityKgPerDay: center.capacityKgPerDay,
            acceptedCategoryIds: categories.map((category) => category._id),
            isActive: center.isActive,
          },
        },
        { upsert: true },
      );
      logger.info(
        { center: center.code, inserted: result.upsertedCount === 1 },
        'Seeded recycling center',
      );
    }
  } finally {
    await disconnectFromDatabase(logger);
  }

  logger.info('Development seed complete (no admin user was created)');
}

seed().catch((error: unknown) => {
  console.error('Seed failed:', error);
  process.exit(1);
});
