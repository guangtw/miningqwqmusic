import { MobilePlayback } from '../player/MobilePlayback';
import { PlaybackLog } from '../player/PlaybackLog';
import { preferences } from '@kit.ArkData';
import { deviceInfo } from '@kit.BasicServicesKit';
import { backgroundTaskManager } from '@kit.BackgroundTasksKit';
import { SystemSession } from '../player/SystemSession';
import { UIAbility } from '@kit.AbilityKit';
import { window } from '@kit.ArkUI';
import { webview } from '@kit.ArkWeb';

export default class EntryAbility extends UIAbility {
  private main?: window.Window;
  private updateInsets = (): void => {
    if (!this.main) return;
    try {
      const bars = this.main.getWindowAvoidArea(window.AvoidAreaType.TYPE_SYSTEM);
      const gesture = this.main.getWindowAvoidArea(window.AvoidAreaType.TYPE_NAVIGATION_INDICATOR);
      const cutout = this.main.getWindowAvoidArea(window.AvoidAreaType.TYPE_CUTOUT);
      const pixels = [Math.max(bars.topRect.height, cutout.topRect.height),
        Math.max(bars.rightRect.width, cutout.rightRect.width, gesture.rightRect.width),
        Math.max(bars.bottomRect.height, cutout.bottomRect.height, gesture.bottomRect.height),
        Math.max(bars.leftRect.width, cutout.leftRect.width, gesture.leftRect.width)];
      AppStorage.setOrCreate('musicWindowInsets', JSON.stringify(pixels));
    } catch { console.warn('无法更新窗口安全区'); }
  };

  private taskCancelled = (info: backgroundTaskManager.ContinuousTaskCancelInfo): void => {
    PlaybackLog.event('os-task-cancel reason=' + info.reason);
  };
  private taskSuspended = (info: backgroundTaskManager.ContinuousTaskSuspendInfo): void => {
    PlaybackLog.event('os-task-suspend state=' + info.suspendState + ' reason=' + info.suspendReason);
  };

  onCreate(): void {
    try {
      if (deviceInfo.sdkApiVersion >= 15) backgroundTaskManager.on('continuousTaskCancel', this.taskCancelled);
      if (deviceInfo.sdkApiVersion >= 20) backgroundTaskManager.on('continuousTaskSuspend', this.taskSuspended);
    } catch { PlaybackLog.event('os-task-observer-unavailable'); }
  }

  onDestroy(): void {
    PlaybackLog.event('ability-destroy');
    try {
      if (deviceInfo.sdkApiVersion >= 15) backgroundTaskManager.off('continuousTaskCancel', this.taskCancelled);
      if (deviceInfo.sdkApiVersion >= 20) backgroundTaskManager.off('continuousTaskSuspend', this.taskSuspended);
    } catch { /* The system also releases observers with the ability. */ }
    SystemSession.releaseAbility(this.context);
  }

  onForeground(): void { MobilePlayback.background(false); PlaybackLog.visibility(false); this.updateInsets(); }

  onBackground(): void {
    MobilePlayback.background(true);
    PlaybackLog.visibility(true);
    webview.WebCookieManager.saveCookieAsync().catch(() => console.warn('后台保存网页会话失败'));
  }

  onWindowStageDestroy(): void {
    this.main?.off('avoidAreaChange', this.updateInsets);
    this.main = undefined;
  }

  async onWindowStageCreate(stage: window.WindowStage): Promise<void> {
    try { PlaybackLog.attach(preferences.getPreferencesSync(this.context, { name: 'playback-diagnostics' })); }
    catch { /* Keep the in-memory report if local preferences are unavailable. */ }
    try {
      const main = stage.getMainWindowSync();
      this.main = main;
      main.on('avoidAreaChange', this.updateInsets);
      await main.setWindowLayoutFullScreen(true);
      await main.setWindowSystemBarProperties({
        statusBarColor: '#00000000', navigationBarColor: '#00000000',
        statusBarContentColor: '#202020', navigationBarContentColor: '#202020'
      });
    } catch { console.warn('系统栏外观设置不可用'); }
    this.updateInsets();
    await stage.loadContent('pages/Index').catch(() => console.error('无法加载唱片行首页'));
  }
}
