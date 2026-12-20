import type { DriveStemFile, StemName } from '../types';

export interface UploadInitParams {
  canonicalKey: string;
  stemName: StemName;
  fileName: string;
  mimeType: string;
  fileSize: number;
  replaceExisting: boolean;
}

export interface StorageAdapter {
  readonly providerName: 'google_drive_gas' | 'cloudflare_r2';
  uploadStem(
    params: UploadInitParams,
    blob: Blob,
    onProgress?: (percent: number) => void
  ): Promise<DriveStemFile>;
  downloadStem(fileId: string, hostToken: string): Promise<Blob>;
}
