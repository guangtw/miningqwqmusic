# 数据来源与分组

版本库包含取样清单、来源和许可信息、离线实验代码以及一组 C++ 浮点权重。音频、SOFA、下载缓存、训练矩阵、听音文件和本地结果留在本机。试听示例会在页面和同目录的 `credits.txt` 里逐曲署名，转载时请保留原作链接、许可和修改说明。各录音的权利归各自权利人所有。数据作者没有为本项目背书。

## 用于训练

- [FMA](https://github.com/mdeff/fma) 由 Defferrard、Benzi、Vandergheynst、Bresson 整理。[论文](https://doi.org/10.48550/arXiv.1612.01840)。`training.jsonl` 中的 162 个背景片段来自 `fma_large.zip`，共 95 个艺人 ID。按随曲元数据，153 个 CC BY，9 个 CC0。艺人、曲名、授权版本、地区条款和原作链接逐条见 [清单](data/training.jsonl)，不能将 FMA 整个资料库视作采用同一种授权。背景中可能有残存的人声。这里预测的是额外加入的主唱所占的能量，不能把所有背景标签解释为绝对无人声。
- [VocalSet 1.2](https://doi.org/10.5281/zenodo.1442513)，Julia Wilkins、Prem Seetharaman、Alison Wahl、Bryan Pardo，CC BY 4.0。训练选 `data_by_singer` 下 7 位歌手的 105 个独唱片段。歌手编号和原始文件名见 [清单](data/training.jsonl)。没有用按演唱技巧和按元音排列的副本增加数量。
- [Google FLEURS](https://huggingface.co/datasets/google/fleurs/tree/70bb2e84b976b7e960aa89f1c648e09c59f894dd)，Conneau 等，CC BY 4.0。[清单](data/speech.jsonl) 包含普通话、粤语、西班牙语和英语各 32 条 train 语音。普通话是扩展增强中的 32 条复用语音。语音用于增加录音条件和发音变化，不能等同于中文歌曲。

[CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) 和 [CC0](https://creativecommons.org/publicdomain/zero/1.0/) 的条款见各自链接，其他版本请查随曲的 `license_url`。训练中的改动包括截取、重采样、混音、均衡、模拟反射、改变宽度和强度、特征提取。模型输出单个能量占比，不保存音频片段、歌词或歌手嵌入。

## 模型选择与保留测试

[manifest.jsonl](data/manifest.jsonl) 的背景来自 `fma_small.zip`。开发集和保留集各取 96 个片段，八类曲风各 12 个。开发集有 71 个艺人 ID，保留集有 70 个。两组另含 VocalSet 22 段和 17 段独唱。`catalog.check` 拒绝重复文件、重复音频哈希、相同 FMA 曲目 ID 和跨组的艺人 ID 或名字。不同艺名、相同母带的不同编码依然可能逃过检查。

开发集中 11 位歌手有 7 位也参与了训练，曲目不同。`fit.validation` 和 `evaluate_mask.py` 只用另外 4 位的 8 个片段选择轮次。保留集 9 位歌手与训练和开发均无交集。第一轮锁定后才测保留集。发现弱反射录音的问题后另做了扩展训练，复测同一保留集时必须标为复测。

## 只用于验证或试听

| 资料 | 选法与用途 |
| --- | --- |
| [LDQT STEMS](https://archive.org/details/LDQT-STEMS)，Van Klimen，CC BY 4.0 | [89 个分轨](data/stems.jsonl)，按歌曲留出 ARCANGEL、ACANTILADOS，其余三首用于开发。去除和声、重复轨等细节在 `stems.py`。自混试听使用 LOS DIAS。 |
| [Nullsample](https://huggingface.co/datasets/Maqsudjonpolatov/nullsample-multitrack/tree/3b22000b2f3dffc69b9d7654ca62e53f1b153754)，Maqsudjonpolatov，CC BY 4.0 | [20 个合成混音及鼓点标注](data/drums.jsonl)。按每首歌、每类乐器汇总。 |
| [FLEURS test](data/speech-test.jsonl) | 普通话、粤语各 32 条测试语音。固定相对响度叠加到保留伴奏上，计算 STOI / ESTOI。 |
| [vocadito](https://doi.org/10.5281/zenodo.5578807)，Bittner 等，CC BY 4.0 | 全部 40 条独唱，测试微弱侧声与强反射。 |
| [JaCRC](https://doi.org/10.5281/zenodo.6536490)，Rong Gong、Rafael Caro、Yile Yang、Xavier Serra | 仅 [26 条京剧清唱](data/jing.jsonl)，每位表演者取两个短录音，限 NACTA、USTB、Renmin、UPF、London 的 CC BY 4.0 来源。排除商业录音及 SVAD。 |
| [Jamendo Corpus](https://doi.org/10.5281/zenodo.2585988)，Mathieu Ramona | 用官方测试集 16 首和原标注算人声活动排名。资料页标注 CC BY 4.0，单曲仍受各自许可约束。原发布文件名为 `jamando.zip`。 |
| [AlbumDB](https://doi.org/10.5281/zenodo.19683001)，Thomas McKenzie、Eloi Moliner Juanpere、Alec Wright，CC BY 4.0 | 同一艺人的十首双声道母带及带效果分轨。独立于训练。只使用 `masters_stereo.zip` 和 `stems_mixed.zip`。 |
| [MIT KEMAR](https://sofacoustics.org/data/database/mit/) 与 [CIPIC](https://sofacoustics.org/data/database/cipic/) | 仅用于生成移动测试信号。[测量清单](data/heads.jsonl)。W. G. Gardner & K. D. Martin, JASA 97, 3907–3908 (1995)。V. R. Algazi、R. O. Duda、D. M. Thompson、C. Avendano, WASPAA 2001, 99–102。CIPIC © The Regents of the University of California。SOFA 转换由 Piotr Majdak 和 Michael Mihocic 完成，许可原文见各文件 `License` 属性。 |

`archives.py` 固定 Zenodo 版本号、长度和 SHA-256。`fetch.py` 按清单的 ZIP 本地头偏移、压缩方法、长度和文件名检查成员，在单独的路径下原子写入校验后的录音。FLEURS 只顺序浏览指定语言与分区的 tar 流，按文件名和哈希取样。来源内容变化、服务端不支持字节范围或校验失败时，先核对发布版本。不要自动换录音、跳过故障文件或用新哈希覆盖旧哈希。
