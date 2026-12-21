import { Router } from 'express';
import { requireAuth, requireRole, type AuthDependencies } from '../middleware/auth.js';
import { CollectionRequestModel } from '../models/collection-request.js';
import { RecyclingCenterModel } from '../models/recycling-center.js';
import { ServiceAreaModel } from '../models/service-area.js';
import { UserProfileModel } from '../models/user-profile.js';
import { WasteCategoryModel } from '../models/waste-category.js';
import { REQUEST_STATUSES } from '../types/enums.js';

export interface AdminOverviewRouterOptions {
  authDependencies: AuthDependencies;
}

interface StatusCount {
  _id: string;
  count: number;
}

export function createAdminOverviewRouter({
  authDependencies,
}: AdminOverviewRouterOptions): Router {
  const router = Router();
  const authenticate = requireAuth(authDependencies);
  const adminOnly = [authenticate, requireRole('ADMIN')] as const;

  router.get('/overview', ...adminOnly, async (_req, res) => {
    const [
      statusCounts,
      totalRequests,
      activeOperators,
      totalOperators,
      activeCategories,
      totalCategories,
      activeAreas,
      totalAreas,
      activeCenters,
      totalCenters,
    ] = await Promise.all([
      CollectionRequestModel.aggregate<StatusCount>([
        { $group: { _id: '$status', count: { $sum: 1 } } },
      ]),
      CollectionRequestModel.countDocuments({}),
      UserProfileModel.countDocuments({ role: 'OPERATOR', isActive: true }),
      UserProfileModel.countDocuments({ role: 'OPERATOR' }),
      WasteCategoryModel.countDocuments({ isActive: true }),
      WasteCategoryModel.countDocuments({}),
      ServiceAreaModel.countDocuments({ isActive: true }),
      ServiceAreaModel.countDocuments({}),
      RecyclingCenterModel.countDocuments({ isActive: true }),
      RecyclingCenterModel.countDocuments({}),
    ]);

    const byStatus: Record<string, number> = {};
    for (const status of REQUEST_STATUSES) {
      byStatus[status] = 0;
    }
    for (const entry of statusCounts) {
      byStatus[entry._id] = entry.count;
    }

    res.status(200).json({
      summary: {
        requests: {
          total: totalRequests,
          byStatus,
          pendingReview: byStatus['REQUESTED'] ?? 0,
        },
        operators: { active: activeOperators, total: totalOperators },
        categories: { active: activeCategories, total: totalCategories },
        serviceAreas: { active: activeAreas, total: totalAreas },
        recyclingCenters: { active: activeCenters, total: totalCenters },
      },
    });
  });

  return router;
}
