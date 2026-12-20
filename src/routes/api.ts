import { Router } from 'express';
import type { Auth } from '../auth/better-auth.js';
import type { AuthDependencies } from '../middleware/auth.js';
import type { UploadIntegration } from '../services/cloudinary.js';
import { createCategoryRouter } from './categories.js';
import { createCollectionRequestRouter } from './collection-requests.js';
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
  uploadIntegration?: UploadIntegration;
}

export function createApiRouter({
  auth,
  authDependencies,
  uploadIntegration,
}: ApiRouterOptions): Router {
  const router = Router();

  const profileRouter = createProfileRouter({
    authDependencies,
    ...(uploadIntegration ? { uploadIntegration } : {}),
  });
  const operatorRouter = createOperatorRouter({ auth, authDependencies });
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
  const paymentRouter = createPaymentRouter({ authDependencies });
  const uploadRouter = createUploadRouter({
    authDependencies,
    ...(uploadIntegration ? { uploadIntegration } : {}),
  });

  // Reads are public; every write below carries requireAuth + requireRole.
  // Aliases keep the resource names used by different clients consistent.
  router.use('/me', profileRouter);
  router.use('/profile', profileRouter);
  router.use('/operators', operatorRouter);
  router.use('/admin/operators', operatorRouter);

  router.use('/categories', categoryRouter);
  router.use('/waste-categories', categoryRouter);
  router.use('/admin/categories', categoryRouter);
  router.use('/admin/waste-categories', categoryRouter);

  router.use('/service-areas', serviceAreaRouter);
  router.use('/areas', serviceAreaRouter);
  router.use('/admin/service-areas', serviceAreaRouter);
  router.use('/admin/areas', serviceAreaRouter);

  router.use('/recycling-centers', recyclingCenterRouter);
  router.use('/centers', recyclingCenterRouter);
  router.use('/admin/recycling-centers', recyclingCenterRouter);
  router.use('/admin/centers', recyclingCenterRouter);

  router.use('/collection-requests', collectionRequestRouter);
  router.use('/payments', paymentRouter);

  router.use('/uploads', uploadRouter);
  router.use('/admin/uploads', uploadRouter);

  return router;
}
