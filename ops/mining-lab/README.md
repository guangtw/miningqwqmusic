# Mining v5 · 本地 Codex 与 RTX 3090 交接

这个目录只在离线运行。实际播放器由 [C++ 处理器](../mining-stream) 在服务器做推理，每 10 ms 估计各频带中主唱的能量占比。手机、Windows 客户端和生产服务器都不用安装 PyTorch。已经有可直接编译的权重。**日常播放和盲听不需要重新训练。**

- **[下一轮完整大模型方案与交给本地 Codex 的任务](LARGE-MODEL.md)**。包含 3090 上的时序教师、可流式学生、数据、听感、受控实验与交付路径，模型选择保持开放。
- [数据来源、许可与分组](DATA.md)
- [处理链与跨设备排查](../../docs/mining-spatial/streaming-vocals.md)
- [测试设计、结果和残余问题](../../docs/mining-spatial/acoustics-v5.md)

## 给本地 Codex 的第一条指令

> 在 WSL2 的 Linux 文件系统使用独立工作树检出 `codex/mining-acoustics-v5` 分支，读项目根目录的 AGENTS.md 和 ops/mining-lab/README.md。先记录提交号，复现基线，校验数据清单和 Python / C++ 推理，生成一个本地盲测。只有做研究候选时才用 3090。下一轮完整模型任务先读 LARGE-MODEL.md，按结果自行选择路线。候选单独放 model/，开发集优先，记录实验假设、数据版本、随机种子、失败项和每个版本的逐曲结果。不要把用户的音频、密钥、登录库、听感记录、训练缓存或构建产物推到 GitHub。不得自行覆盖发布权重或部署。交付独立候选、可复查的指标、配平试听和未通过项目。

## 1. 独立环境

推荐 Ubuntu 24.04 / WSL2、Python 3.12、g++ 12 或更新版本、FFmpeg 7.1。已验证的执行环境为 Linux x86-64、Python 3.12、PyTorch 2.8.0 CPU、FFmpeg 7.1.5。基础数据约 0.55 GB，矩阵分别约 1.15 和 1.67 GB。完整可选外测另需约 13 GB。建议预留 25 GB 以上，包括安装包和临时文件。Torch 的 CUDA 版需要更多安装空间。

在单独目录检出分支。若本机已检出该分支，使用 `git worktree add --detach`，保留用户的工作树、数据库和环境文件。私有仓库沿用本机已批准的 GitHub 认证，不在命令行写令牌。

```bash
git clone --branch codex/mining-acoustics-v5 https://github.com/guangtw/miningqwqmusic.git ~/mining-audio
cd ~/mining-audio
git rev-parse HEAD
cat AGENTS.md
git status --short
cd ops/mining-lab
python3.12 -m venv .venv
source .venv/bin/activate
python -m pip install -r requirements.txt
export OMP_NUM_THREADS=1 OPENBLAS_NUM_THREADS=1 MKL_NUM_THREADS=1
g++ --version
ffmpeg -version
mkdir -p results model
```

缺系统依赖时用 Ubuntu 软件源安装 `python3.12-venv g++ ffmpeg libsndfile1`。仅 `perception.py` 另需 `python -m pip install mosqito==1.2.1`。每次重新开终端要重新激活环境并设置线程变量。除特别标注外，下方命令都在 `ops/mining-lab` 运行。

## 2. 先验证编译与试听

```bash
python build.py --baselines --controls
python peaks.py --quick
python boundaries.py
python fetch.py --fold dev
python fetch.py --fold dev --verify-only
python fetch.py --fold dev --stems
python listen.py --programs v3 v5 --out auditions/main-v5
python listen.py --programs v4 v5 --out auditions/v4-v5
python listen.py --programs dry v5 --out auditions/dry-v5
```

`build.py` 从本地 Git 取两套只读历史源码。v3 对应 `b82302d70412eb3e7454102fea784de66e226faa`，v4 对应 `3dded56217f9b681b9b4e88de93b79c1e5d0970b`。浅克隆缺对象时先 `git fetch --unshallow origin`。只比较新处理和直通可用 `python build.py`，跳过历史版本。所有编译都在 `bin/`，不会改到播放器。`tone` 只保留联动音色、固定余量、峰值保护与相同延迟，`rule` 关闭神经网络给出的增益，仍有中心轮廓和空间处理。

每个试听目录里，`listen.html` 内嵌本地音频，直接打开可在同一时间点盲切 A/B，分别记录偏好和辨别。页面不联网。`mobile.wav` 为单文件，每段先 A 后 B，间隔 0.45 秒，换曲间隔 1.65 秒，答案只看同目录的 `mobile-key.txt`。网页每次重新打开都会重新打乱顺序。多个设备要复用同一份 WAV，避免各自重新随机。

自己的曲目可完全跳过取样下载。只读取已授权且可解码的本地文件。第一个例子比较原声和本分支，第二个比较同一母带的外部合法导出和本分支。不要把已增强录音再当原声，也不要把不同母带、自动变速或蓝牙麦克风回录混进算法对照。

```bash
python listen.py --input ~/Music/source.wav --start 36 --seconds 15 \
  --programs dry v5 --out auditions/local
python listen.py --input ~/Music/source.wav --external ~/Music/export.wav \
  --start 36 --seconds 15 --programs external v5 --out auditions/external
```

外部对照只纠正常量整采样延迟，检查两声道相关性及三个局部窗口。校验失败就换同版、同速、足够长的导出。对通过检查的每段施加相同的 25 ms 首尾淡化，并分别用一个固定增益配平。目标最高 −18 LUFS，量化后两版相差不超过 0.05 LU，估计真峰不高于 −2 dBTP。页面的偏好和 ABX 结果分开保存。单次固定 16 题、事先约定且无反复尝试时，纯猜答对至少 12 题的单侧概率约 0.0384。能够辨别不代表更喜欢。

## 3. 数据与确定性预处理

```bash
python fetch.py --fold train dev
python fetch.py --fold train dev --verify-only
python prepare.py --data corpus --seed 69023 --workers 2 --samples 2048 --out model/bins.npy
python extend.py --base model/bins.npy --data corpus --workers 2 --out model/extended.npy
sha256sum model/bins.npy model/extended.npy
```

下载工具要求源站支持 HTTP Range。断开后可重跑，已存在文件先核验再复用。不能发范围请求时，将原版 `fma_small.zip`、`fma_large.zip`、`VocalSet1-2.zip` 及所需 LDQT 原版 ZIP 放在同一目录，FLEURS 放在该目录下的 `fleurs/<语言>/audio/train.tar.gz` 或 `test.tar.gz`，传入 `--archives /path/to/originals`。不要解包重压。损坏文件会报路径，先单独隔离再下载。开发和训练只用清单里的文件，不需要取得整个 FMA 大库。

| 训练矩阵 | 规格 | 本次 CPU 环境的 SHA-256 |
| --- | --- | --- |
| `bins.npy` | 2,166 组 × 2,048 点 × 65 列，float32 | `cccaf49f75a474ba5cfa0694a493d6f6af130adc63d7a4500804e587fc3cdb5c` |
| `extended.npy` | 3,138 组 × 2,048 点 × 65 列，float32 | `d95fdfdaf09fb708b9709efce6bae7aa2f8219a4892d1425ce002f3247b8bdde` |

每组约四秒。`features.py` 使用与实时链一致的初始零历史、40 ms Hann、10 ms 帧移、2048 点 FFT 和 320 组频带。标签为单独主唱中声功率除以主唱与背景中声功率之和加 `1e-6`。按混合中声幅度加权，低端及高端降权，跳过极弱点。前 64 列是输入，最后一列是比例标签。`augment.py` 模拟不同声宽、声线、调色、饱和和录音限制。`extend.py` 用独立种子 741138 追加 972 组，专门覆盖近单声道、加倍声线、较弱的早期反射、长尾及底噪。播放链不会给歌曲合成这些反射。

当校验值不一致，先核对清单和版本，再看音频解码库、CPU 浮点指令、BLAS 和依赖。跨机器出现末位差异要记录，不得用重新生成的哈希冒充同一次运行。

## 4. 复现两个模型

已测的两次训练都是从头初始化。`fit.py` 对比例标签用 BCEWithLogitsLoss，优化器 AdamW，初始学习率 0.003，权重衰减 0.002，按轮次余弦退火至 0.0001。批大小 8192，初始化和打乱种子 13475。用独立开发片段的 262,144 个固定采样点选择最低 MSE 的轮次，包含初始化的第 0 轮。标签权重在有放回采样时使用，训练损失不再乘一次。安装二选一。

**CPU 基准复现**

```bash
python -m pip install torch==2.8.0 --index-url https://download.pytorch.org/whl/cpu
set -eo pipefail
python fit.py --device cpu --threads 2 --bins model/bins.npy \
  --width 32 --epochs 21 --out model/base32.h | tee results/fit32.log
python fit.py --device cpu --threads 2 --bins model/extended.npy \
  --width 64 --epochs 23 --out model/sim64.h | tee results/fit64.log
sha256sum model/base32.h model/sim64.h
```

| 输入 → 隐藏层 → 输出 | 参数 | 最佳轮次 | 开发采样 MSE | 权重文件 SHA-256 |
| --- | ---: | ---: | ---: | --- |
| 64 → 32 → 16 → 1 | 2,625 | 18 | 0.065670 | `82f88bd45cf608145a131ecb0d2d758c7fe96027b34c9b990323e4261cb9e0d9` |
| 64 → 64 → 32 → 1 | 6,273 | 21 | 0.063889 | `3756dbf20b3e7a47ef72f82242937123a6da0c8354d0ce297a489f1efe7f073b` |

**3090 研究候选，可选**

在独立 CUDA 环境执行，Windows 主机使用支持 WSL2 的 NVIDIA 驱动，先在 WSL2 运行 `nvidia-smi`。当前云端没有验证 3090 的吞吐或 CUDA 结果。以下按 [PyTorch 2.8 官方 cu128 轮子](https://pytorch.org/get-started/previous-versions/) 配置。WSL2 使用宿主驱动，勿在子系统覆盖显卡驱动。

```bash
nvidia-smi
python -m pip install torch==2.8.0 --index-url https://download.pytorch.org/whl/cu128
python -c 'import torch as t; assert t.cuda.is_available(); print(t.__version__, t.version.cuda, t.cuda.get_device_name(0))'
export CUBLAS_WORKSPACE_CONFIG=:4096:8
set -eo pipefail
python fit.py --device cuda --bins model/extended.npy --width 64 --epochs 23 \
  --out model/rtx3090.h | tee results/fit-3090.log
python build.py --header model/rtx3090.h --baselines --controls
```

训练强制确定性算子并关闭 TF32。CPU 和 CUDA 的排列、矩阵计算和随机数序列可能不同。不要要求 GPU 文件哈希与 CPU 相等。比较开发集、固定输入上的推理、候选工作进程及盲测。小网络容易受调度开销限制，3090 的价值主要在对照多个种子和更大训练集。若显存不足，先检查是否有其他进程占用，降低 `--batch` 需登记为新实验。特征计算与 ZIP 校验仍在 CPU 上。CUDA 不可用会明确失败，可另开 CPU 环境继续。

`fit.py` 给每个 header 写一份 `*.run.json`，包括运行环境、训练超参数、清单和代码指纹、矩阵和权重哈希、每轮开发集指标。`--omit harmonics`、`--omit texture` 和 `--omit extended` 只用于消融，分别把 48–53、54–63、48–63 列和对应推理权重置零。默认不消融。`--init` 用于同尺寸微调，不是恢复优化器和学习率状态。每个实验另取输出名。训练目录和本地结果已排除在版本库之外。

可用 [paired.py](paired.py) 单独测试容量、数据和训练目标。先运行 `python paired.py train`，再运行 `python paired.py score --source dev`。完整多种子命令和注意事项见 [LARGE-MODEL.md](LARGE-MODEL.md)。这里的独立打乱顺序与原始复现采用的随机序列不同。不要要求两者哈希相同。

## 5. 先开发，后锁定

以下用 6,273 参数的较宽小网络作候选。可用上面的 3090 结果替换 `--header` 参数。`build.py` 只接受解析出的数字张量，验证特征数和维度，再在独立目录生成候选、编译探针。它检查从频带功率到 C++ 与 NumPy 掩码的偏差，容差 `atol=3e-5`、`rtol=2e-5`。并非要求 Python 和 C++ 整条音频逐位相同。

```bash
python build.py --baselines --controls --header model/sim64.h
mkdir -p results/dev
python evaluate_mask.py bin/v4/VoiceWeights.h bin/v5/VoiceWeights.h bin/candidate/VoiceWeights.h \
  --fold dev --out results/dev/mask.csv
python stems.py v4 v5 candidate --fold dev --out results/dev/stems
python bench.py v4 v5 candidate --fold dev --jobs 2 --out results/dev/music.csv
python report.py results/dev/music.csv --candidate candidate --out results/dev/paired
python vocals.py v4 v5 candidate --fold dev --out results/dev/voice.csv
python scene.py v4 v5 candidate --out results/dev/pan.csv
python motion.py v3 v4 v5 candidate --fetch --out results/dev/motion.csv
python peaks.py --data corpus --program candidate --out results/dev/peaks.csv
python listen.py --programs v5 candidate --out auditions/candidate
```

固定选择规则、源清单、代码和权重，记录失败案例后才使用保留集。已有的曲目一旦用来改参数，下次就只能当回归集。候选若出现人声忽前忽后、伴奏偏移、齿声刺激、力度变软，优先复现，不能拿一个更低的开发集误差抵消。建议新一轮用独立多艺人、带混响和和声的中文流行分轨，分别检查低男声、女声、合唱和真假声转换。先只改一项，至少三个种子，按艺人分组报告变化和最差反例。

## 6. 复查保留集与外测

```bash
python fetch.py --fold eval
python fetch.py --fold eval --verify-only
python fetch.py --stems --fold eval
mkdir -p results/eval
python bench.py v3 v4 v5 tone rule --fold eval --out results/eval/music.csv
python report.py results/eval/music.csv --out results/eval/summary
python vocals.py v3 v4 v5 tone rule --fold eval --out results/eval/voice.csv
python evaluate_mask.py bin/v4/VoiceWeights.h bin/v5/VoiceWeights.h --fold eval --out results/eval/masks.csv
python stems.py v4 v5 rule tone --fold eval --out results/eval/stems
python stems.py v4 v5 rule tone --fold eval --align-ends --out results/eval/stems-alternate
python drums.py v4 v5 --fetch --out results/eval/drums.csv
python speech_check.py dry v4 v5 --fetch --out results/eval/speech.csv
python peaks.py --data corpus --out results/eval/peaks.csv
python codecs_check.py --out results/eval/codecs.csv
python perception.py dry v3 v4 v5 candidate --out results/eval/perception.csv
```

对同一曲目的不同版本做配对比较。`report.py` 强制完整的一组 96 首，把同一艺人全部曲目聚在一起重采样 10,000 次，生成配对中位数变化的百分位区间、按曲风中位数和取值范围。重新独立运行有时间竞争和浮点差异。使用同一张表的版本集合，勿把分次启动时的运行时间拼成速度比赛。

```bash
mkdir -p results/transfer
for test in solo activity; do
  python voice_transfer.py "$test" bin/v4/VoiceWeights.h bin/v5/VoiceWeights.h \
    bin/candidate/VoiceWeights.h --fetch --out "results/transfer/$test.csv"
done
python album.py masters v4 v5 candidate --fetch --out results/album
python album.py stems v4 v5 candidate --fetch --out results/album
python album.py seek v5 --out results/album
python margins.py --out results/dev/margins.csv
python margins.py --album --out results/album/margins.csv
```

增强转码复查可加 `--codecs 256 128 sbc fdk256 fdk128`，仅装有 `fdkaac` 时使用最后两项。这里用软件 AAC-LC 编码器、SBC 与 FFmpeg 解码，测试开头会检查时延。不同工具版本延迟不同，预检失败需核对编码器，不能忽略错位。不要据此推断手机蓝牙实际协商的编码或码率。

## 7. 接入前的检查

只在独立研究分支比较候选。确有新验证结果支持接入时，保留原始模型、证据及回退指针，再更新 `ops/mining-stream/VoiceWeights.h`。变动特征时同步更新 `features.py`、`VoiceMask.h` 和探针对照。改变声音需更新 `src/lib/mining-profile.ts` 的调音版本及测试，核查 `ops/scripts/deploy-echo.cjs` 的源文件清单。只改离线实验脚本不需要使用户缓存失效。

从仓库根目录执行，使用 Node 24 和项目锁文件安装的依赖。盲听以同一份母带和音量为准。

```bash
node ops/mining-stream/build.mjs
node docs/mining-spatial/in-ear-check.mjs
node docs/mining-spatial/focus-check.mjs
ops/mining-lab/.venv/bin/python docs/mining-spatial/image-check.py
node docs/mining-spatial/transport-check.mjs
npm run test:run
node_modules/.bin/tsc --noEmit
npm run build
node desktop/harmonyos/offline/build.cjs
```

遵循根目录 `AGENTS.md` 和 [发布流程](../../docs/release-workflow.md)。开发和 GitHub 推送与生产发布分开。在 Linux 云工作区不执行部署。Windows 正式发布需要相邻账户库和原发布环境，不能用本地训练工具替代发布流程。
