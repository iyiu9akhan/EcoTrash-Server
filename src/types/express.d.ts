import 'express';
import type { AuthContext } from './auth.js';
import type { UserProfileDocument } from '../models/user-profile.js';

declare global {
  namespace Express {
    interface Request {
      /**
       * Verified JWT context. Role/active state are NOT read from here;
       * they come from `user`, loaded from MongoDB on every request.
       */
      auth?: AuthContext;
      user?: UserProfileDocument;
    }
  }
}

export {};
