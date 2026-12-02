import {
  createMinioClient,
  MINIO_URI_PREFIX,
  isMinioUri,
  toMinioUri,
  fromMinioUri,
  isNotFoundError,
} from './minioClient.js';
import { createEgressStorage } from './egressStorage.js';
import { createUploadStorage } from './uploadStorage.js';

export {
  MINIO_URI_PREFIX,
  isMinioUri,
  toMinioUri,
  fromMinioUri,
  isNotFoundError,
};

export function createStorage(config, options = {}) {
  const minio = createMinioClient(config, options);
  const egress = createEgressStorage(config, { minio });
  const uploads = createUploadStorage(config, { minio });

  return {
    enabled: minio.enabled,
    provider: minio.provider,
    bucket: minio.bucket,
    minio,
    egress,
    uploads,
    healthCheck: () => minio.healthCheck(),
  };
}