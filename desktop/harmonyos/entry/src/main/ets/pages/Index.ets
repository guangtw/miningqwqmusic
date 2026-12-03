import { deviceInfo, pasteboard } from '@kit.BasicServicesKit';
import { PlaybackLog } from '../player/PlaybackLog';
import { MemberRender } from '../player/MemberRender';
import { common } from '@kit.AbilityKit';
import { url } from '@kit.ArkTS';
import { window } from '@kit.ArkUI';
import { preferences } from '@kit.ArkData';
import { webview } from '@kit.ArkWeb';
import { OfflineChannel, SAVED_ORIGIN, SAVED_PAGE } from '../offline/OfflineChannel';
import { savedResponse } from '../offline/OfflineDocument';
import { OfflineMedia } from '../offline/OfflineMedia';
import { OfflineService } from '../offline/OfflineService';
import { OfflineStore } from '../offline/OfflineStore';
import { OFFLINE_ORIGIN, networkAllowed } from '../offline/OfflineTransfer';
import { NativeAudio } from '../player/NativeAudio';
import { LocalLibrary } from '../player/LocalLibrary';
import { SystemSession } from '../player/SystemSession';
import { INSTALL_CONTROLS } from '../player/SiteControls';
import { INSTALL_LAYOUT, SETTINGS_PATH } from './WebLayout';

// SystemSession owns the Ability's single media session. An automatic ArkWeb
// video session can claim it before the application registers its audio card.
class AppMediaSession implements AttributeModifier<WebAttribute> {
  applyNormalAttribute(web: WebAttribute): void {
    if (deviceInfo.sdkApiVersion >= 18) web.enableWebAVSession(false);
  }
}

function siteOrigin(value: string): string {
  const address = value.trim().replace(/^(?:https?:)?\/\//i, '');
  const authority = address.split(/[/?#]/)[0];
  if (!authority || /[\s\\]/.test(address) || authority.includes('@') ||
    !/^(?:\[[\da-f:.]+\]|[^:\[\]]+)(?::\d+)?$/i.test(authority)) {
    throw new Error('invalid site');
  }
  const parsed = new url.URL('https://' + authority);
  if (!parsed.hostname) throw new Error('invalid site');
  return parsed.origin;
}

class SystemBars {
  private context: common.UIAbilityContext;
  constructor(context: common.UIAbilityContext) { this.context = context; }
  getInsets(): string { return AppStorage.get<string>('musicWindowInsets') ?? '[]'; }
  persistSession(): Promise<void> { return webview.WebCookieManager.saveCookieAsync(); }
  setDarkTheme(dark: boolean): void {
    const color = dark ? '#FFFFFF' : '#202020';
    window.getLastWindow(this.context).then(main => main.setWindowSystemBarProperties({
      statusBarContentColor: color, navigationBarContentColor: color
    })).catch(() => console.warn('无法更新系统栏图标'));
  }
}

@Entry
@Component
struct Index {
  private store?: preferences.Preferences;
  private offline?: OfflineService;
  private files?: OfflineStore;
  private netTimer: number = -1;
  @State private saved: boolean = false;
  private goBack: () => boolean = () => false;
  @State private site: string = '';
  @State private editing: boolean = false;
  @State private draft: string = '';
  @State private message: string = '';
  @State private saving: boolean = false;

  aboutToAppear(): void {
    try {
      this.store = preferences.getPreferencesSync(getContext(this), { name: 'connection' });
      const stored = this.store.getSync('site', '') as string;
      if (stored) this.selectSite(siteOrigin(stored));
    } catch { this.message = '无法读取已保存的地址'; }
  }

  private stopNetworkWatch(): void {
    if (this.netTimer >= 0) clearInterval(this.netTimer);
    this.netTimer = -1;
  }

  private showSaved(): void {
    if (!this.offline || this.site !== OFFLINE_ORIGIN) return;
    this.stopNetworkWatch();
    this.saved = true;
    let wasOffline = !networkAllowed(false);
    this.netTimer = setInterval(() => {
      if (!networkAllowed(false)) wasOffline = true;
      else if (wasOffline) this.returnToSite();
    }, 2000);
  }

  private returnToSite(): void {
    this.stopNetworkWatch();
    this.saved = false;
  }

  private selectSite(origin: string): void {
    this.stopNetworkWatch();
    this.saved = false;
    if (origin !== OFFLINE_ORIGIN) {
      this.offline?.close();
      this.offline = undefined;
      this.files = undefined;
    } else if (!this.offline && canIUse('SystemCapability.Collaboration.RemoteCommunication')) {
      try {
        this.files = new OfflineStore((getContext(this) as common.UIAbilityContext).filesDir);
        this.offline = new OfflineService(this.files, origin);
      } catch { console.warn('设备离线曲库暂不可用'); }
    }
    this.site = origin;
    if (this.offline && !networkAllowed(false)) this.showSaved();
  }

  aboutToDisappear(): void {
    this.stopNetworkWatch();
    this.offline?.close();
    this.offline = undefined;
    this.files = undefined;
  }

  private async save(value: string): Promise<void> {
    if (this.saving) return;
    let origin = '';
    if (value.trim()) {
      try { origin = siteOrigin(value); }
      catch { this.message = '请输入有效的域名或网址'; return; }
    }
    this.saving = true;
    try {
      if (!this.store) throw new Error('missing preferences');
      await this.store.put('site', origin);
      await this.store.flush();
      this.selectSite(origin);
      this.editing = false;
      this.message = '';
    } catch { this.message = '地址保存失败，请重试'; }
    finally { this.saving = false; }
  }

  onBackPress(): boolean {
    if (this.editing) { this.editing = false; return true; }
    return this.goBack();
  }

  private openSettings(): void {
    this.draft = this.site;
    this.message = '';
    this.editing = true;
  }

  build() {
    Stack() {
      Column() {
        ForEach([this.site + (this.saved ? '#saved' : '#site')], (key: string) => {
          MusicSurface({ site: this.site, cold: this.saved, service: this.offline, files: this.files,
            showSaved: () => this.showSaved(), reconnect: () => this.returnToSite(), configure: (address: string) => { this.save(address); },
            openSettings: () => this.openSettings(), registerBack: (callback: () => boolean) => { this.goBack = callback; } })
        }, (key: string) => key)
      }.width('100%').height('100%')
      if (!this.site && !this.editing && this.message) {
        Button(this.message + ' · 关闭').onClick(() => { this.message = ''; })
      }
      if (this.editing) {
        Column({ space: 16 }) {
          Text('连接设置').fontSize(25).fontWeight(FontWeight.Bold)
          Text('留空使用本地曲库。填写唱片行网站地址后启用在线功能。').fontSize(15)
          TextInput({ text: this.draft, placeholder: '输入域名或粘贴网址' }).type(InputType.URL).onChange((value: string) => { this.draft = value; })
          if (this.message) { Text(this.message).fontColor('#9A4029') }
          Button('保存').enabled(!this.saving).onClick(() => { this.save(this.draft); })
          if (this.site) { Button('清除地址并使用本地曲库').enabled(!this.saving).onClick(() => { this.save(''); }) }
          Button('复制播放诊断').onClick(() => {
            const data = pasteboard.createData(pasteboard.MIMETYPE_TEXT_PLAIN, PlaybackLog.report());
            pasteboard.getSystemPasteboard().setData(data)
              .then(() => { this.message = '播放诊断已复制'; })
              .catch(() => { this.message = '复制失败，请重试'; });
          })
          Button('取消').enabled(!this.saving).onClick(() => { this.editing = false; })
        }.width('100%').height('100%').padding(24).justifyContent(FlexAlign.Center).backgroundColor($r('app.color.settings_background'))
      }
    }
  }
}

@Component
struct MusicSurface {
  site: string = '';
  cold: boolean = false;
  service?: OfflineService;
  files?: OfflineStore;
  showSaved: () => void = () => {};
  reconnect: () => void = () => {};
  private media?: OfflineMedia;
  private channel?: OfflineChannel;
  configure: (address: string) => void = () => {};
  openSettings: () => void = () => {};
  private bars: SystemBars = new SystemBars(getContext(this) as common.UIAbilityContext);
  registerBack: (callback: () => boolean) => void = () => {};
  private controller: webview.WebviewController = new webview.WebviewController();
  private session?: SystemSession;
  private library?: LocalLibrary;
  private current?: NativeAudio;
  private playerRevision: number = 0;
  private mediaSessionPolicy: AppMediaSession = new AppMediaSession();
  private attached: boolean = false;
  private checkingBack: boolean = false;
  @StorageProp('musicWindowInsets') @Watch('windowInsetsChanged') private windowInsets: string = '[]';
  @State private unavailable: boolean = false;

  aboutToAppear(): void {
    const context = getContext(this) as common.UIAbilityContext;
    this.session = SystemSession.forSurface(context, this.controller, this.site === OFFLINE_ORIGIN, this.cold);
    if (this.site === OFFLINE_ORIGIN && this.files && this.service) {
      if (!this.cold) this.session.member.renderer = new MemberRender(context, this.files);
      this.media = new OfflineMedia(this.site, this.files);
      this.channel = new OfflineChannel(this.controller, this.service, this.media, this.cold, this.reconnect, this.session.member);
    }
    if (!this.site) this.library = new LocalLibrary(context, this.controller, this.session, this.configure);
    this.registerBack(() => {
      if (!this.attached) return false;
      if (this.checkingBack) return true;
      if (!this.controller.accessBackward()) return false;
      this.checkingBack = true;
      this.controller.runJavaScript('window.recordStorePlayerBack?.() === true')
        .catch(() => 'false')
        .then((handled: string) => {
          if (this.attached && handled !== 'true' && this.controller.accessBackward()) this.controller.backward();
        })
        .catch(() => console.warn('页面已切换，忽略先前的返回操作'))
        .finally(() => { this.checkingBack = false; });
      return true;
    });
  }

  aboutToDisappear(): void {
    this.attached = false;
    this.channel?.reset();
    this.current?.release();
    this.library?.close();
    this.session?.detach(this.controller);
    this.session = undefined;
  }

  private registerPlayer(): void {
    // ArkWeb uses null to keep its own decoder. The SDK callback type omits that sentinel.
    this.controller.onCreateNativeMediaPlayer((handler: webview.NativeMediaPlayerHandler, info: webview.MediaInfo) =>
      this.createPlayer(handler, info)!);
  }

  private createPlayer(handler: webview.NativeMediaPlayerHandler, info: webview.MediaInfo): NativeAudio | null {
    // ArkWeb must own the dedicated Web Audio element so its decoded PCM reaches the graph.
    // The ordinary element continues through the existing AVPlayer and AVSession.
    if (info.attributes['data-mining-pcm'] === '1') return null;
    const source = info.mediaSrcList.find(item => item.type === webview.SourceType.URL && item.source.startsWith('https://'));
    if (info.mediaType !== webview.MediaType.AUDIO || !source) return null;
    const reserved = this.media?.isReserved(source.source) ?? false;
    const local = reserved ? this.media?.open(source.source) : undefined;
    if ((reserved || this.cold) && !local) return null;
    const revision = ++this.playerRevision;
    this.current?.release();
    if (this.session) this.session.nativePlayback = true;
    const player = new NativeAudio(handler, source.source, info.muted, (playing, position, duration, buffering) => {
      if (revision === this.playerRevision && !this.session?.member.active()) this.session?.update(playing, position, duration, buffering);
    }, () => {
      if (revision !== this.playerRevision) return;
      this.current = undefined;
      if (this.session) {
        this.session.activePlayer = undefined;
        this.session.nativePlayback = false;
      }
      if (!this.session?.member.active()) this.session?.update(false, 0, 0);
    }, local ? {} : info.headers, local?.file);
    this.current = player;
    if (this.session) this.session.activePlayer = player;
    return player;
  }

  build() {
    Stack() {
      if (!this.site && this.library) {
        Web({ src: $rawfile('local.html'), controller: this.controller })
          .attributeModifier(this.mediaSessionPolicy)
          .darkMode(WebDarkMode.Auto)
          .expandSafeArea([SafeAreaType.SYSTEM], [SafeAreaEdge.TOP, SafeAreaEdge.BOTTOM])
          .blockNetwork(true).domStorageAccess(true).fileAccess(false).javaScriptAccess(true)
          .javaScriptProxy({ object: this.library, name: 'library',
            methodList: ['refresh', 'importFiles', 'select', 'play', 'pause', 'seek', 'setVolume', 'configure'], controller: this.controller })
          .onControllerAttached(() => {
            this.attached = true;
            this.controller.registerJavaScriptProxy(this.bars, 'recordStoreBars', ['setDarkTheme', 'getInsets']);
          })
          .onLoadIntercept((event: OnLoadInterceptEvent) => {
            if (!event || !event.data.isMainFrame()) return false;
            return !event.data.getRequestUrl().split('#')[0].endsWith('/local.html');
          })
          .onPageEnd(() => { this.installLayout(); })
          .onPageVisible(() => { this.installLayout(); })
      } else {
        Web({ src: this.cold ? SAVED_PAGE : this.site + '/', controller: this.controller })
          .attributeModifier(this.mediaSessionPolicy)
          .darkMode(WebDarkMode.Auto)
          .expandSafeArea([SafeAreaType.SYSTEM], [SafeAreaEdge.TOP, SafeAreaEdge.BOTTOM])
          .javaScriptAccess(true).domStorageAccess(true).fileAccess(false).mediaPlayGestureAccess(false)
          .javaScriptProxy({ object: this.bars, name: 'recordStoreBars', methodList: ['setDarkTheme', 'getInsets', 'persistSession'], controller: this.controller })
          .enableNativeMediaPlayer({ enable: true, shouldOverlay: false })
          .javaScriptOnDocumentStart([{ script: INSTALL_CONTROLS, scriptRules: [this.site] },
            { script: INSTALL_LAYOUT, scriptRules: [this.site] }])
          .onLoadIntercept((event: OnLoadInterceptEvent) => {
            if (!event) return this.cold;
            const target = event.data.getRequestUrl();
            if (!event.data.isMainFrame()) return false;
            const origin = this.cold ? SAVED_ORIGIN : this.site;
            if (target === origin + SETTINGS_PATH) { this.openSettings(); return true; }
            if (this.cold) return target.split('#')[0] !== SAVED_PAGE;
            return target !== this.site && !target.startsWith(this.site + '/');
          })
          .onInterceptRequest((event: OnInterceptRequestEvent) => {
            const request = event.request;
            const result = this.media?.intercept(request) ?? (this.cold ? savedResponse(request, $rawfile('saved.html')) : null);
            // Documented ArkWeb passthrough is null even though its callback declaration omits null.
            return result!;
          })
          .onControllerAttached(() => {
            this.attached = true;
            if (this.session) this.controller.registerJavaScriptProxy(this.session, 'recordStoreMedia',
              ['metadataChanged', 'webPlayback', 'ownsNativeAudio', 'beginPreparation', 'finishPreparation']);
            this.registerPlayer();
          })
          .onPageBegin(() => { this.unavailable = false; this.channel?.reset(); })
          .onPageEnd(() => {
            this.installLayout();
            if (!this.cold && this.service && !networkAllowed(false)) { this.showSaved(); return; }
            this.channel?.connect().catch(() => console.warn('离线曲库握手未完成'));
          })
          .onPageVisible(() => { this.installLayout(); })
          .onErrorReceive((event: OnErrorReceiveEvent) => {
            if (!event?.request.isMainFrame()) return;
            if (!this.cold && this.service && event.request.getRequestUrl().startsWith(OFFLINE_ORIGIN + '/')) {
              this.showSaved();
            } else this.unavailable = true;
          })
      }
      if (this.unavailable) {
        Column({ space: 16 }) {
          Text('暂时无法连接唱片行')
          Button('重新加载').onClick(() => { this.unavailable = false; if (this.cold) this.reconnect(); else this.controller.loadUrl(this.site + '/'); })
          Button('更改网站地址').onClick(() => this.openSettings())
        }.width('100%').height('100%').justifyContent(FlexAlign.Center).backgroundColor($r('app.color.launch_background'))
      }
    }.width('100%').layoutWeight(1)
  }

  private installLayout(): void {
    if (!this.attached) return;
    this.controller.runJavaScript(INSTALL_LAYOUT).catch(() => console.warn('页面外观初始化失败'));
  }

  private windowInsetsChanged(): void {
    if (!this.attached) return;
    this.controller.runJavaScript('window.recordStoreSyncLayout?.()').catch(() => {});
  }
}
