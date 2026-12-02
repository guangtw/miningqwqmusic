import { webview } from '@kit.ArkWeb';

export type Notify = (event: string, value: string | number | boolean, selection?: number) => void;

// AVPlayer reports to the packaged library UI through the same event contract as ArkWeb.
export class LocalEvents implements webview.NativeMediaPlayerHandler {
  private notify: Notify;
  constructor(notify: Notify) { this.notify = notify; }
  handleStatusChanged(status: webview.PlaybackStatus): void { this.notify('playing', status === webview.PlaybackStatus.PLAYING); }
  handleDurationChanged(seconds: number): void { this.notify('duration', seconds); }
  handleTimeUpdate(seconds: number): void { this.notify('position', seconds); }
  handleEnded(): void { this.notify('ended', true); }
  handleError(code: webview.MediaError, message: string): void { this.notify('error', message); }
  handleReadyStateChanged(state: webview.ReadyState): void {}
  handleNetworkStateChanged(state: webview.NetworkState): void {}
  handleVolumeChanged(volume: number): void {}
  handleMutedChanged(muted: boolean): void {}
  handlePlaybackRateChanged(rate: number): void {}
  handleBufferedEndTimeChanged(time: number): void {}
  handleFullscreenChanged(fullscreen: boolean): void {}
  handleSeeking(): void {}
  handleSeekFinished(): void {}
  handleVideoSizeChanged(width: number, height: number): void {}
}
