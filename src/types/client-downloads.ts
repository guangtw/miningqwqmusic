export interface ClientArtifact {
  variant: string;
  fileName: string;
  /** 字节 */
  size: number;
  sha256: string;
  contentType: string;
  /** 这个版本固定不变的文件地址 */
  url: string;
  downloadUrl: string;
}

export interface ClientPlatform {
  platform: string;
  name: string;
  version: string;
  architecture: string;
  releaseTag: string;
  /** UTC ISO 时间 */
  publishedAt: string;
  /** 稳定入口：永远指向最新版 */
  downloadUrl: string;
  artifacts: ClientArtifact[];
}

export interface ClientDownloads {
  schemaVersion: number;
  platforms: ClientPlatform[];
}
