'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { documentStorageAdapter } = require('./documentStorageAdapter');

/**
 * Enterprise Pluggable Object Storage Abstraction
 * 
 * Supports:
 * - The durable document store (GridFS or S3, see documentStorageAdapter)
 * - Local File System Adapter (Dev / Single-instance test only)
 * - Zero shared-disk dependency when running multi-instance clusters
 * - Strict Cluster Governance: Local disk is forbidden in production clustered mode
 */

class StorageAdapterService {
  constructor(options = {}) {
    this.driver = options.driver || process.env.PRIVATE_STORAGE_DRIVER || 'local';
    this.s3Config = options.s3Config || null;
    this.cloudinaryConfig = options.cloudinaryConfig || null;
    this.localStorageRoot = options.localStorageRoot || path.resolve(__dirname, '../../uploads');
    this.metrics = {
      totalUploads: 0,
      totalBytesStored: 0,
      totalDownloads: 0,
    };
  }

  /**
   * Validates storage configuration for clustered production environments.
   * Local disk is strictly forbidden when running multi-instance clusters.
   */
  validateClusterConfiguration(env = process.env) {
    const isProduction = env.NODE_ENV === 'production';
    const isClusterMode = env.CLUSTER_MODE === 'true' || env.MULTI_INSTANCE === 'true';

    if ((isProduction || isClusterMode) && this.driver === 'local') {
      throw new Error(
        '[StorageAdapter] CLUSTER_STORAGE_INVALID: Local disk storage cannot be used as the shared authoritative file store in a clustered production deployment. Configure S3, MinIO, or Cloudinary.'
      );
    }
    return true;
  }

  /**
   * Uploads an object buffer to the designated storage provider.
   */
  async uploadObject({
    organisationId = 'ZAMORIN',
    fileType = 'DOCUMENT',
    fileName,
    mimeType = 'application/octet-stream',
    buffer,
  }) {
    this.metrics.totalUploads++;
    const byteSize = buffer ? buffer.length : 0;
    this.metrics.totalBytesStored += byteSize;

    const fileKey = `${organisationId.toLowerCase()}/${fileType.toLowerCase()}/${Date.now()}_${crypto.randomBytes(6).toString('hex')}_${fileName}`;

    if (this.usesDurableStore()) return this._uploadDurable(fileKey, buffer, mimeType, organisationId);

    return this._uploadLocal(fileKey, buffer);
  }

  async _uploadLocal(fileKey, buffer) {
    const fullPath = path.join(this.localStorageRoot, fileKey);
    const dir = path.dirname(fullPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(fullPath, buffer);

    return {
      storageDriver: 'local',
      fileKey,
      url: `/api/v1/files/${fileKey}`,
      isExternalShared: false,
      sizeBytes: buffer.length,
    };
  }

  /**
   * Files must outlive a restart, so anything but a development machine writes to the
   * same database file store as the other company documents.
   */
  usesDurableStore() {
    return this.driver !== 'local' || process.env.NODE_ENV === 'production';
  }

  async _uploadDurable(fileKey, buffer, mimeType, organisationId) {
    const stored = await documentStorageAdapter.put({
      buffer,
      storageKey: fileKey,
      mimeType,
      sizeBytes: buffer.length,
      organisationId,
    });
    return {
      storageDriver: stored.storageDriver,
      fileKey: stored.storageKey,
      url: `/api/v1/files/${stored.storageKey}`,
      isExternalShared: true,
      sizeBytes: buffer.length,
    };
  }

  /** The file's bytes, or null when it is not in storage. */
  async readObjectBuffer({ fileKey }) {
    if (!fileKey) return null;
    if (this.usesDurableStore()) {
      if (!(await documentStorageAdapter.exists({ storageKey: fileKey }))) return null;
      const chunks = [];
      for await (const chunk of await documentStorageAdapter.getStream({ storageKey: fileKey })) chunks.push(chunk);
      this.metrics.totalDownloads++;
      return Buffer.concat(chunks);
    }
    const fullPath = path.join(this.localStorageRoot, fileKey);
    if (!fs.existsSync(fullPath)) return null;
    this.metrics.totalDownloads++;
    return fs.readFileSync(fullPath);
  }

  async deleteObject({ fileKey }) {
    if (!fileKey) return;
    if (this.usesDurableStore()) await documentStorageAdapter.delete({ storageKey: fileKey });
    else fs.rmSync(path.join(this.localStorageRoot, fileKey), { force: true });
  }

  getStorageArchitecture() {
    return {
      driver: this.driver,
      isClusteredShared: this.driver !== 'local',
      localDevOnly: this.driver === 'local',
      metrics: this.metrics,
    };
  }
}

const defaultStorageService = new StorageAdapterService();

module.exports = {
  StorageAdapterService,
  defaultStorageService,
};
