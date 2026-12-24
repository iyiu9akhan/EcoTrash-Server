import 'dotenv/config';
import { Types } from 'mongoose';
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
    acceptedExamples: 'PET bottles, food containers, plastic buckets, packaging film',
    image: '/images/categories/plastic.png',
    pricePerKg: 0.5,
    isActive: true,
  },
  {
    name: 'Paper & Cardboard',
    description: 'Newspapers, office paper and cardboard boxes',
    acceptedExamples: 'Newspapers, cartons, office paper, cardboard boxes',
    image: '/images/categories/paper-cardboard.png',
    pricePerKg: 0.2,
    isActive: true,
  },
  {
    name: 'Glass',
    description: 'Glass bottles and jars',
    acceptedExamples: 'Glass bottles, jam jars, glass containers',
    image: '/images/categories/glass.png',
    pricePerKg: 0.15,
    isActive: true,
  },
  {
    name: 'Metal',
    description: 'Aluminium cans, tins and scrap metal',
    acceptedExamples: 'Aluminium cans, tin cans, scrap metal pieces',
    image: '/images/categories/metal.png',
    pricePerKg: 1.2,
    isActive: true,
  },
  {
    name: 'E-Waste',
    description: 'Small electronics and electronic components',
    acceptedExamples: 'Old phones, cables, chargers, small circuit boards',
    image: '/images/categories/e-waste.png',
    pricePerKg: 2.5,
    isActive: true,
  },
  {
    name: 'Organic Waste',
    description: 'Food scraps and compostable material',
    acceptedExamples: 'Vegetable peels, leftover food, garden waste',
    image: '/images/categories/organic.png',
    pricePerKg: 0.05,
    isActive: true,
  },
] as const;

const SAMPLE_AREAS = [
  {
    _id: new Types.ObjectId('6b24481ec0767093a0028757'),
    name: 'Central Dhaka (Tejgaon & Motijheel)',
    code: 'DOWNTOWN',
    city: 'Dhaka',
    description: 'Commercial and residential hub in central Dhaka',
    isActive: true,
  },
  {
    _id: new Types.ObjectId('6b24481ec0767093a0028758'),
    name: 'North Dhaka (Uttara & Mirpur)',
    code: 'NORTH',
    city: 'Dhaka',
    description: 'Northern residential and pickup zone',
    isActive: true,
  },
  {
    _id: new Types.ObjectId('6b24481ec0767093a0028759'),
    name: 'South Dhaka (Dhanmondi & Mohammadpur)',
    code: 'SOUTH',
    city: 'Dhaka',
    description: 'Southern residential and mixed-use zone',
    isActive: true,
  },
] as const;

const SAMPLE_CENTERS = [
  {
    name: 'Central Recycling Hub',
    code: 'RC-CENTRAL',
    areaCode: 'DOWNTOWN',
    address: '27 Motijheel Commercial Area, Dhaka 1000',
    contactEmail: 'central@ecotrash.example',
    capacityKgPerDay: 5000,
    categoryNames: ['Plastic', 'Paper & Cardboard', 'Glass', 'Metal'],
    isActive: true,
  },
  {
    name: 'North Processing Center',
    code: 'RC-NORTH',
    areaCode: 'NORTH',
    address: '42 Tejgaon Industrial Area, Dhaka 1208',
    contactEmail: 'north@ecotrash.example',
    capacityKgPerDay: 3000,
    categoryNames: ['Plastic', 'Paper & Cardboard', 'Organic Waste'],
    isActive: true,
  },
  {
    name: 'South Recovery Facility',
    code: 'RC-SOUTH',
    areaCode: 'SOUTH',
    address: '18 Satmasjid Road, Mohammadpur, Dhaka 1207',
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
      // Keyed by code so an existing document keeps its _id (and every
      // reference to it); the canonical _id applies only when creating.
      const result = await ServiceAreaModel.updateOne(
        { code: area.code },
        {
          $set: { name: area.name, city: area.city, description: area.description },
          $setOnInsert: { _id: area._id, code: area.code, isActive: area.isActive },
        },
        { upsert: true },
      );
      logger.info(
        {
          area: area.code,
          inserted: result.upsertedCount === 1,
          updated: result.modifiedCount === 1,
        },
        'Seeded service area',
      );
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

      // Only localization fields are refreshed on an existing center: code,
      // links, capacities and acceptedCategoryIds stay exactly as they are.
      const result = await RecyclingCenterModel.updateOne(
        { code: center.code },
        {
          $set: { address: center.address, contactEmail: center.contactEmail },
          $setOnInsert: {
            name: center.name,
            code: center.code,
            serviceAreaId: area._id,
            capacityKgPerDay: center.capacityKgPerDay,
            acceptedCategoryIds: categories.map((category) => category._id),
            isActive: center.isActive,
          },
        },
        { upsert: true },
      );
      logger.info(
        {
          center: center.code,
          inserted: result.upsertedCount === 1,
          updated: result.modifiedCount === 1,
        },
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
