'use strict';

const fs = require('node:fs/promises');

const SCAN_URL = 'https://api.cloudmersive.com/virus/scan/file';

/**
 * Hosted virus scanner (Cloudmersive). It needs only an API key, so uploads can be
 * scanned on a hosting plan that has no room for an own ClamAV server.
 * A file counts as clean only when the service says so: any other answer is a failed scan.
 */
class CloudmersiveScanner {
  constructor(options = {}) {
    this.name = 'CloudmersiveScanner';
    this.host = 'api.cloudmersive.com';
    this.port = 443;
    this.apiKey = options.apiKey || process.env.CLOUDMERSIVE_API_KEY || null;
    this.timeoutMs = Number(options.timeoutMs || process.env.MALWARE_SCANNER_TIMEOUT_MS) || 60000;
    this.lastFailure = null;
  }

  isProductionProvider() {
    return true;
  }

  validateConfiguration() {
    if (!this.apiKey) {
      const error = new Error('CLOUDMERSIVE_API_KEY is not set.');
      error.code = 'DOCUMENT_MALWARE_SCANNER_NOT_CONFIGURED';
      throw error;
    }
    return true;
  }

  async scanStream(stream, metadata = {}) {
    const chunks = [];
    try {
      for await (const chunk of stream) chunks.push(chunk);
    } catch (err) {
      return this._failed('SCAN_FAILED', `The file could not be read: ${err.message}`);
    }
    const result = await this.scanObject({ ...metadata, buffer: Buffer.concat(chunks) });
    return result.status === 'SCAN_ERROR' ? { ...result, status: 'SCAN_FAILED' } : result;
  }

  async scanObject({ buffer = null, filePath = null, stream = null, filename = '' } = {}) {
    if (!this.apiKey) return this._failed('UNAVAILABLE', 'The virus scanner is not connected.');
    if (stream && !buffer) return this.scanStream(stream, { filename });

    try {
      const bytes = buffer || (filePath ? await fs.readFile(filePath) : null);
      if (!bytes) return this._failed('SCAN_ERROR', 'There is no file to scan.');

      // The real file name can hold personal details, so only its type is sent.
      const extension = (String(filename).match(/\.[a-z0-9]{1,5}$/i) || [''])[0];
      const form = new FormData();
      form.append('inputFile', new Blob([bytes]), `upload${extension}`);

      const response = await fetch(SCAN_URL, {
        method: 'POST',
        headers: { Apikey: this.apiKey },
        body: form,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!response.ok) {
        return this._failed('UNAVAILABLE', `The virus scanner answered with HTTP ${response.status}.`);
      }

      const verdict = await response.json();
      if (verdict.CleanResult === true) {
        this.lastFailure = null;
        return this._result('CLEAN', 'The virus scanner found nothing harmful.');
      }
      if (verdict.CleanResult === false) {
        this.lastFailure = null;
        const threatName = verdict.FoundViruses?.[0]?.VirusName || 'Unnamed threat';
        return { ...this._result('INFECTED', `The virus scanner found: ${threatName}`), threatName };
      }
      return this._failed('SCAN_ERROR', 'The virus scanner gave no clear answer.');
    } catch (err) {
      return this._failed('UNAVAILABLE', `The virus scanner could not be reached: ${err.message}`);
    }
  }

  _result(status, details) {
    return { status, details, scannerProvider: this.name, scannedAt: new Date() };
  }

  _failed(status, details) {
    this.lastFailure = details;
    return this._result(status, details);
  }

  async ping() {
    return (await this.healthCheck()).healthy;
  }

  async getVersion() {
    return { engineVersion: 'hosted', signatureVersion: 'hosted', signatureDate: null, isStale: false, raw: 'Cloudmersive' };
  }

  async getSignatureVersion() {
    return this.getVersion();
  }

  /** Every scan counts towards the monthly allowance, so this reports the last result instead of scanning. */
  async healthCheck() {
    return {
      healthy: Boolean(this.apiKey) && !this.lastFailure,
      configured: Boolean(this.apiKey),
      provider: this.name,
      engineVersion: 'hosted',
      signatureVersion: 'hosted',
      details: !this.apiKey ? 'CLOUDMERSIVE_API_KEY is not set.' : this.lastFailure || 'Connected.',
      isProduction: true,
    };
  }
}

module.exports = { CloudmersiveScanner };
