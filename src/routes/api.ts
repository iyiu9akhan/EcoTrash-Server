import { Router } from 'express';
import type { Auth } from '../auth/better-auth.js';
import { requireAuth, requireRole, type AuthDependencies } from '../middleware/auth.js';
import type { UploadIntegration } from '../services/cloudinary.js';
import type { GeminiIntegration } from '../services/gemini.js';
import type { SslcommerzIntegration } from '../services/sslcommerz.js';
import { createAdminCollectionRequestRouter } from './admin-collection-requests.js';
import { createAdminOverviewRouter } from './admin-overview.js';
import { createAnalyticsRouter } from './analytics.js';
import { createAssistantRouter } from './assistant.js';
import { createCategoryRouter } from './categories.js';
import { createCollectionRequestRouter } from './collection-requests.js';
import { createNotificationRouter } from './notifications.js';
import { createOperatorCollectionRequestRouter } from './operator-collection-requests.js';
import { createOperatorRouter } from './operators.js';
import { createPaymentRouter } from './payments.js';
import { createProfileRouter } from './profile.js';
import { createRecyclingCenterRouter } from './recycling-centers.js';
import { createServiceAreaRouter } from './service-areas.js';
import { createUploadRouter } from './uploads.js';

export { toPublicUser } from '../utils/users.js';
export type { PublicUser } from '../utils/users.js';

export interface ApiRouterOptions {
  auth: Auth;
  authDependencies: AuthDependencies;
  frontendOrigin?: string;
  uploadIntegration?: UploadIntegration;
  sslcommerzIntegration?: SslcommerzIntegration;
  geminiIntegration?: GeminiIntegration;
}

export function createApiRouter({
  auth,
  authDependencies,
  frontendOrigin,
  uploadIntegration,
  sslcommerzIntegration,
  geminiIntegration,
}: ApiRouterOptions): Router {
  const router = Router();

  const profileRouter = createProfileRouter({
    authDependencies,
    ...(uploadIntegration ? { uploadIntegration } : {}),
  });
  const operatorRouter = createOperatorRouter({ auth, authDependencies });
  const adminOverviewRouter = createAdminOverviewRouter({ authDependencies });
  const analyticsRouter = createAnalyticsRouter({ authDependencies });
  const adminCollectionRequestRouter = createAdminCollectionRequestRouter({
    authDependencies,
  });
  const categoryRouter = createCategoryRouter({
    authDependencies,
    ...(uploadIntegration ? { uploadIntegration } : {}),
  });
  const serviceAreaRouter = createServiceAreaRouter({ authDependencies });
  const recyclingCenterRouter = createRecyclingCenterRouter({ authDependencies });
  const collectionRequestRouter = createCollectionRequestRouter({
    authDependencies,
    ...(uploadIntegration ? { uploadIntegration } : {}),
  });
  const operatorCollectionRequestRouter = createOperatorCollectionRequestRouter({
    authDependencies,
    ...(uploadIntegration ? { uploadIntegration } : {}),
  });
  const paymentRouter = createPaymentRouter({
    authDependencies,
    ...(frontendOrigin !== undefined ? { frontendOrigin } : {}),
    ...(sslcommerzIntegration ? { sslcommerzIntegration } : {}),
  });
  const uploadRouter = createUploadRouter({
    authDependencies,
    ...(uploadIntegration ? { uploadIntegration } : {}),
  });
  const assistantRouter = createAssistantRouter({
    authDependencies,
    ...(geminiIntegration ? { geminiIntegration } : {}),
  });
  const notificationRouter = createNotificationRouter({ authDependencies });

  // Reads are public; every write below carries requireAuth + requireRole.
  // Aliases keep the resource names used by different clients consistent.
  // The /api/admin/* catalogue aliases require ADMIN even for reads.
  const authenticate = requireAuth(authDependencies);
  const adminAliasOnly = [authenticate, requireRole('ADMIN')] as const;

  router.use('/me', profileRouter);
  router.use('/profile', profileRouter);
  router.use('/operators', operatorRouter);
  router.use('/admin/operators', operatorRouter);
  router.use('/admin/collection-requests', adminCollectionRequestRouter);
  router.use('/admin', adminOverviewRouter);
  // One role-scoped analytics surface for every dashboard.
  router.use('/analytics', analyticsRouter);

  router.use('/categories', categoryRouter);
  router.use('/waste-categories', categoryRouter);
  router.use('/admin/categories', ...adminAliasOnly, categoryRouter);
  router.use('/admin/waste-categories', ...adminAliasOnly, categoryRouter);

  router.use('/service-areas', serviceAreaRouter);
  router.use('/areas', serviceAreaRouter);
  router.use('/admin/service-areas', ...adminAliasOnly, serviceAreaRouter);
  router.use('/admin/areas', ...adminAliasOnly, serviceAreaRouter);

  router.use('/recycling-centers', recyclingCenterRouter);
  router.use('/centers', recyclingCenterRouter);
  router.use('/admin/recycling-centers', ...adminAliasOnly, recyclingCenterRouter);
  router.use('/admin/centers', ...adminAliasOnly, recyclingCenterRouter);

  router.use('/collection-requests', collectionRequestRouter);
  router.use('/operator/collection-requests', operatorCollectionRequestRouter);
  router.use('/payments', paymentRouter);
  router.use('/notifications', notificationRouter);
  router.use('/v1/notifications', notificationRouter);
  // The Phase 14 contract names /api/v1/assistant/chat; the unversioned path
  // stays as a convenience alias for the rest of the API's style.
  router.use('/v1/assistant', assistantRouter);
  router.use('/assistant', assistantRouter);

  router.use('/uploads', uploadRouter);
  router.use('/admin/uploads', ...adminAliasOnly, uploadRouter);

  return router;
}
