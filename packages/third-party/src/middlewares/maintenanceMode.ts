import env from '../env.js';
import ServiceError from '../utils/ServiceError.js';

export const maintenanceMode = async () => {
  if (env.THIRD_PARTY_MAINTENANCE_MODE) {
    throw ServiceError.unavailable(
      'Third-party swaps are currently unavailable due to maintenance',
    );
  }
};
