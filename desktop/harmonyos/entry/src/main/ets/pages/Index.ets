import { common } from '@kit.AbilityKit';
import { url } from '@kit.ArkTS';
import { window } from '@kit.ArkUI';
import { preferences } from '@kit.ArkData';
import { webview } from '@kit.ArkWeb';
import { NativeAudio } from '../player/NativeAudio';
import { LocalLibrary } from '../player/LocalLibrary';
import { SystemSession } from '../player/SystemSession';
import { INSTALL_CONTROLS } from '../player/SiteControls';
import { INSTALL_LAYOUT, SETTINGS_PATH } from './WebLayout';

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
      if (stored) this.site = siteOrigin(stored);
    } catch { this.message = '无法读取已保存的地址'; }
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
      this.site = origin;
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
        ForEach([this.site], (site: string) => {
          MusicSurface({ site: site, configure: (address: string) => { this.save(address); },
            openSettings: () => this.openSettings(), registerBack: (callback: () => boolean) => { this.goBack = callback; } })
        }, (site: string) => site)
      }.width('100%').height('100%')
      if (!this.site && !this.editing && this.message) {
        Button(this.message + ' · 关闭').onClick(() => { this.message = ''; })
      }
      if (this.editing) {
        Column({ space: 16 }) {
          Text('连接设置').fontSize(25).fontWeight(FontWeight.Bold)
          Text('留空使用本地曲库。填写唱片行网站地址后启用在线功能。').fontSize(15)
          TextInput({ text: this.draft, placeholder: '输入域名或粘贴网址' }).type(InputType.URL).onChange(value => { this.draft = value; })
          if (this.message) { Text(this.message).fontColor('#9A4029') }
          Button('保存').enabled(!this.saving).onClick(() => { this.save(this.draft); })
          if (this.site) { Button('清除地址并使用本地曲库').enabled(!this.saving).onClick(() => { this.save(''); }) }
          Button('取消').enabled(!this.saving).onClick(() => { this.editing = false; })
        }.width('100%').height('100%').padding(24).justifyContent(FlexAlign.Center).backgroundColor($r('app.color.settings_background'))
      }
    }
  }
}

@Component
struct MusicSurface {
  site: string = '';
  configure: (address: string) => void = () => {};
  openSettings: () => void = () => {};
  private bars: SystemBars = new SystemBars(getContext(this) as common.UIAbilityContext);
  registerBack: (callback: () => boolean) => void = () => {};
  private controller: webview.WebviewController = new webview.WebviewController();
  private session?: SystemSession;
  private library?: LocalLibrary;
  private current?: NativeAudio;
  private attached: boolean = false;
  private checkingBack: boolean = false;
  @StorageProp('musicWindowInsets') @Watch('windowInsetsChanged') private windowInsets: string = '[]';
  @State private unavailable: boolean = false;

  aboutToAppear(): void {
    const context = getContext(this) as common.UIAbilityContext;
    this.session = new SystemSession(context, this.controller);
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
    this.current?.release();
    this.library?.close();
    this.session?.close();
  }

  private registerPlayer(): void {
    this.controller.onCreateNativeMediaPlayer((handler: webview.NativeMediaPlayerHandler, info: webview.MediaInfo) => {
      const source = info.mediaSrcList.find(item => item.type === webview.SourceType.URL && item.source.startsWith('https://'));
      if (info.mediaType !== webview.MediaType.AUDIO || !source) return null;
      this.current?.release();
      if (this.session) this.session.nativePlayback = true;
      const player = new NativeAudio(handler, source.source, info.muted, (playing, position, duration) => {
        this.session?.update(playing, position, duration);
      }, () => {
        this.current = undefined;
        if (this.session) this.session.nativePlayback = false;
        this.session?.update(false, 0, 0);
      }, info.headers);
      this.current = player;
      return player;
    });
  }

  build() {
    Stack() {
      if (!this.site && this.library) {
        Web({ src: $rawfile('local.html'), controller: this.controller })
          .darkMode(WebDarkMode.Auto)
          .expandSafeArea([SafeAreaType.SYSTEM], [SafeAreaEdge.TOP, SafeAreaEdge.BOTTOM])
          .blockNetwork(true).domStorageAccess(true).fileAccess(false).javaScriptAccess(true)
          .javaScriptProxy({ object: this.library, name: 'library',
            methodList: ['refresh', 'importFiles', 'select', 'play', 'pause', 'seek', 'setVolume', 'configure'], controller: this.controller })
          .onControllerAttached(() => {
            this.attached = true;
            this.controller.registerJavaScriptProxy(this.bars, 'recordStoreBars', ['setDarkTheme', 'getInsets']);
          })
          .onLoadIntercept(event => {
            if (!event || !event.data.isMainFrame()) return false;
            return !event.data.getRequestUrl().split('#')[0].endsWith('/local.html');
          })
          .onPageEnd(() => { this.installLayout(); })
          .onPageVisible(() => { this.installLayout(); })
      } else {
        Web({ src: this.site + '/', controller: this.controller })
          .darkMode(WebDarkMode.Auto)
          .expandSafeArea([SafeAreaType.SYSTEM], [SafeAreaEdge.TOP, SafeAreaEdge.BOTTOM])
          .javaScriptAccess(true).domStorageAccess(true).fileAccess(false).mediaPlayGestureAccess(false)
          .javaScriptProxy({ object: this.bars, name: 'recordStoreBars', methodList: ['setDarkTheme', 'getInsets', 'persistSession'], controller: this.controller })
          .enableNativeMediaPlayer({ enable: true, shouldOverlay: false })
          .javaScriptOnDocumentStart([{ script: INSTALL_CONTROLS, scriptRules: [this.site] },
            { script: INSTALL_LAYOUT, scriptRules: [this.site] }])
          .onLoadIntercept(event => {
            if (!event || !event.data.isMainFrame()) return false;
            const target = event.data.getRequestUrl();
            if (target === this.site + SETTINGS_PATH) { this.openSettings(); return true; }
            return target !== this.site && !target.startsWith(this.site + '/');
          })
          .onControllerAttached(() => {
            this.attached = true;
            if (this.session) this.controller.registerJavaScriptProxy(this.session, 'recordStoreMedia', ['metadataChanged', 'webPlayback']);
            this.registerPlayer();
          })
          .onPageBegin(() => { this.unavailable = false; })
          .onPageEnd(() => { this.installLayout(); })
          .onPageVisible(() => { this.installLayout(); })
          .onErrorReceive(event => { if (event?.request.isMainFrame()) this.unavailable = true; })
      }
      if (this.unavailable) {
        Column({ space: 16 }) {
          Text('暂时无法连接唱片行')
          Button('重新加载').onClick(() => { this.unavailable = false; this.controller.loadUrl(this.site + '/'); })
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
