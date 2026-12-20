import type { UserProfileDocument } from '../models/user-profile.js';
import type { Role } from '../types/enums.js';

export interface PublicUser {
  id: string;
  authUserId: string;
  role: Role;
  phone: string | null;
  serviceAreaId: string | null;
  recyclingCenterId: string | null;
  profileImage: string | null;
  profileImagePublicId: string | null;
  isActive: boolean;
}

export function toPublicUser(user: UserProfileDocument): PublicUser {
  return {
    id: String(user._id),
    authUserId: user.authUserId,
    role: user.role,
    phone: user.phone ?? null,
    serviceAreaId: user.serviceAreaId ? String(user.serviceAreaId) : null,
    recyclingCenterId: user.recyclingCenterId ? String(user.recyclingCenterId) : null,
    profileImage: user.profileImage ?? null,
    profileImagePublicId: user.profileImagePublicId ?? null,
    isActive: user.isActive,
  };
}
