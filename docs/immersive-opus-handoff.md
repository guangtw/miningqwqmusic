# 唱片行沉浸页｜给 Opus 的交接

这份交接只整理用户给过的参考和项目现状。沉浸页由 Opus 自己做，下面的图不是要求照抄的设计稿，也没有指定技术路线。

## 原始参考

- 源仓库：[XxHuberrr/Mineradio-paused](https://github.com/XxHuberrr/Mineradio-paused)；[v2.2.0 源码快照](https://github.com/XxHuberrr/Mineradio-paused/tree/v2.2.0)。
- 源仓库里的 [内嵌歌词舞台源码目录](https://github.com/XxHuberrr/Mineradio-paused/tree/v2.2.0/public/js/modules/02-visual)。用户指的是播放器内的沉浸舞台，不是独立桌面歌词窗口。源代码和图只作参考，不作为唱片行的实现或素材。

| 用户给的图 | 图里可看的东西 |
| --- | --- |
| [示例 1](./immersive-opus-refs/01-lyrics.jpeg) | 歌词浮在有纵深的风景场景里。 |
| [示例 2](./immersive-opus-refs/02-particle-cover.jpeg) | 红色封面的点阵形态。 |
| [示例 3](./immersive-opus-refs/03-particles-and-lyrics.png) | 同一红色场景里，歌词和点阵的前后关系。 |

图 1 来自截图所示的 @Colin_Jia；图 2、3 来自 @薄荷 的影片。三张图只用于说明视觉参考，不是产品素材。

## 用户明确提过的事

- 沉浸页是单独的特殊页面，普通唱机页完整保留。
- 参考的是浮在空间里的 **3D 歌词**、可交互的 **3D 场景**，以及会跟着歌曲律动的**粒子封面**。不拿平面歌词贴上去交差，也不因为性能问题把效果改成 2D 或擅自减视觉效果。
- 控件可以适时藏起来，但功能不删。沿用唱片行现有字体和 Claude 定下的整体基调。

## 项目现状

之前两轮 Astra 沉浸页候选已经弃用，未合入主分支或上线，不需要继承。单独的 [旧页清理记录](https://github.com/guangtw/miningqwqmusic/tree/review/immersive-cleanup) 仍可查，和弃用候选不是一回事。已有 Opus 工作以它自己的分支为准；这份交接不覆盖任何现有实现。
